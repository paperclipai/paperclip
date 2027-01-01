import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import {
  AssumeRoleCommand,
  AssumeRoleWithWebIdentityCommand,
  STSClient,
} from "@aws-sdk/client-sts";
import type { AwsAgentCoreAuthMode } from "@paperclipai/shared";
import { resolvePaperclipInstanceId } from "../../home-paths.js";
import { logger } from "../../middleware/logger.js";
import { AWS_MCP_STS_AUDIENCE, awsSessionName } from "../connectors/aws/mcp-credentials.js";
import {
  extractCallerProxyCredential,
  hasForbiddenRawPathEncoding,
  resolveValidatedUpstreamTargetUrl,
  writeJsonProxyError,
} from "../microsoft-foundry/entra-token-cache.js";
import {
  AwsEventStreamDecoder,
  signAwsSigV4Request,
  type AwsSigV4Credentials,
} from "./sigv4.js";

export const DEFAULT_AWS_STS_REFRESH_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_AWS_STS_HARD_EXPIRY_BUFFER_MS = 30 * 1000;
export const DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS = 15 * 60 * 1000;
export const DEFAULT_AWS_STS_PROXY_REQUEST_MIN_REMAINING_MS = 2 * 60 * 1000;
const DEFAULT_AWS_STS_TIMEOUT_MS = 15_000;
const DEFAULT_AWS_SESSION_SECONDS = 3600;
const MAX_CACHE_ENTRIES = 1024;
const MAX_PROXY_JSON_BODY_BYTES = 16 * 1024 * 1024;

export interface CachedAwsStsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiresAtMs: number | null;
  acquiredAtMs: number;
  ttlMs: number | null;
}

export interface AwsStsCredentialRequest {
  companyId: string;
  connectionId: string;
  connectionName?: string;
  secretRevisionOrHash?: string;
  region: string;
  authMode: AwsAgentCoreAuthMode;
  roleArn?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  expectedIssuer?: string | null;
  allowUnsavedPreflight?: boolean;
  signConnectionToken?: (input: {
    companyId: string;
    connectionId: string;
    audience: string;
    expectedIssuer?: string | null;
    allowUnsavedPreflight?: boolean;
  }) => Promise<{ token: string }>;
}

export interface GetAwsStsCredentialsOptions {
  minRemainingMs?: number;
  forceRefresh?: boolean;
}

export interface AwsStsTransport {
  assumeRoleWithWebIdentity(input: {
    region: string;
    roleArn: string;
    sessionName: string;
    webIdentityToken: string;
    durationSeconds: number;
    signal: AbortSignal;
  }): Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiration?: Date;
  }>;
  assumeRole(input: {
    region: string;
    roleArn: string;
    sessionName: string;
    accessKeyId: string;
    secretAccessKey: string;
    durationSeconds: number;
    signal: AbortSignal;
  }): Promise<{
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
    expiration?: Date;
  }>;
}

export interface AwsStsCredentialCacheOptions {
  transport?: AwsStsTransport;
  now?: () => number;
  refreshWindowMs?: number;
  hardExpiryBufferMs?: number;
  timeoutMs?: number;
}

export class AwsStsCredentialError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, options: { status?: number; code: string }) {
    super(message);
    this.name = "AwsStsCredentialError";
    this.status = options.status;
    this.code = options.code;
  }
}

export function hashAwsCredentialForCache(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 16);
}

const defaultAwsStsTransport: AwsStsTransport = {
  async assumeRoleWithWebIdentity(input) {
    const sts = new STSClient({
      region: input.region,
      credentials: { accessKeyId: "none", secretAccessKey: "none" },
    });
    const out = await sts.send(
      new AssumeRoleWithWebIdentityCommand({
        RoleArn: input.roleArn,
        RoleSessionName: input.sessionName,
        WebIdentityToken: input.webIdentityToken,
        DurationSeconds: input.durationSeconds,
      }),
      { abortSignal: input.signal },
    );
    if (!out.Credentials?.AccessKeyId || !out.Credentials?.SecretAccessKey) {
      throw new Error("AWS STS returned empty credentials");
    }
    return {
      accessKeyId: out.Credentials.AccessKeyId,
      secretAccessKey: out.Credentials.SecretAccessKey,
      sessionToken: out.Credentials.SessionToken,
      expiration: out.Credentials.Expiration,
    };
  },
  async assumeRole(input) {
    const sts = new STSClient({
      region: input.region,
      credentials: {
        accessKeyId: input.accessKeyId,
        secretAccessKey: input.secretAccessKey,
      },
    });
    const out = await sts.send(
      new AssumeRoleCommand({
        RoleArn: input.roleArn,
        RoleSessionName: input.sessionName,
        DurationSeconds: input.durationSeconds,
      }),
      { abortSignal: input.signal },
    );
    if (!out.Credentials?.AccessKeyId || !out.Credentials?.SecretAccessKey) {
      throw new Error("AWS STS returned empty credentials");
    }
    return {
      accessKeyId: out.Credentials.AccessKeyId,
      secretAccessKey: out.Credentials.SecretAccessKey,
      sessionToken: out.Credentials.SessionToken,
      expiration: out.Credentials.Expiration,
    };
  },
};

/**
 * Sleep-aware in-memory AWS STS credential cache.
 *
 * Zero `setInterval` background loops: warm credentials return synchronously in
 * 0ms, and credentials within the 5-minute refresh window trigger a single
 * deduplicated fire-and-forget refresh while returning the valid session token.
 */
export class AwsStsCredentialCache {
  private readonly cache = new Map<string, CachedAwsStsCredentials>();
  private readonly inFlight = new Map<string, Promise<CachedAwsStsCredentials>>();
  private readonly transport: AwsStsTransport;
  private readonly now: () => number;
  private readonly refreshWindowMs: number;
  private readonly hardExpiryBufferMs: number;
  private readonly timeoutMs: number;

  constructor(options: AwsStsCredentialCacheOptions = {}) {
    this.transport = options.transport ?? defaultAwsStsTransport;
    this.now = options.now ?? Date.now;
    this.refreshWindowMs =
      options.refreshWindowMs ?? DEFAULT_AWS_STS_REFRESH_WINDOW_MS;
    this.hardExpiryBufferMs =
      options.hardExpiryBufferMs ?? DEFAULT_AWS_STS_HARD_EXPIRY_BUFFER_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AWS_STS_TIMEOUT_MS;
  }

  private buildCacheKey(req: AwsStsCredentialRequest): string {
    const material =
      req.authMode === "iam_role_oidc"
        ? `oidc:${req.roleArn ?? ""}:${req.expectedIssuer ?? ""}`
        : `key:${req.accessKeyId ?? ""}:${hashAwsCredentialForCache(req.secretAccessKey ?? "")}:${req.roleArn ?? ""}`;
    const revision = req.secretRevisionOrHash?.trim() ?? "v0";
    return `${req.companyId}:${req.connectionId}:${req.region}:${revision}:${material}`;
  }

  async getCredentials(
    req: AwsStsCredentialRequest,
    options?: GetAwsStsCredentialsOptions,
  ): Promise<CachedAwsStsCredentials> {
    if (req.authMode === "iam_access_key" && !req.roleArn) {
      const accessKeyId = req.accessKeyId?.trim() ?? "";
      const secretAccessKey = req.secretAccessKey?.trim() ?? "";
      if (!accessKeyId || !secretAccessKey) {
        throw new AwsStsCredentialError(
          "AWS IAM Access Key ID and Secret Access Key are required.",
          { status: 422, code: "aws_credentials_incomplete" },
        );
      }
      return {
        accessKeyId,
        secretAccessKey,
        expiresAtMs: null,
        acquiredAtMs: this.now(),
        ttlMs: null,
      };
    }

    const key = this.buildCacheKey(req);
    const nowMs = this.now();
    if (!options?.forceRefresh) {
      const cached = this.cache.get(key);
      if (cached && cached.expiresAtMs !== null && cached.ttlMs !== null) {
        const remainingMs = cached.expiresAtMs - nowMs;
        const requestedMinMs = options?.minRemainingMs ?? 0;
        const effectiveMinRemainingMs =
          requestedMinMs > 0
            ? Math.max(
                this.hardExpiryBufferMs,
                Math.min(requestedMinMs, Math.floor(cached.ttlMs / 2)),
              )
            : this.hardExpiryBufferMs;
        if (remainingMs > effectiveMinRemainingMs) {
          if (remainingMs <= this.refreshWindowMs) {
            this.triggerBackgroundRefresh(key, req);
          }
          return cached;
        }
      }
    } else {
      this.cache.delete(key);
    }

    return await this.fetchDeduplicated(key, req);
  }

  invalidate(companyId: string, connectionId: string): void {
    const prefix = `${companyId}:${connectionId}:`;
    for (const key of this.cache.keys()) {
      if (key.startsWith(prefix)) this.cache.delete(key);
    }
  }

  clear(): void {
    this.cache.clear();
    this.inFlight.clear();
  }

  stats(): { cachedEntries: number; inFlightRefreshes: number } {
    return {
      cachedEntries: this.cache.size,
      inFlightRefreshes: this.inFlight.size,
    };
  }

  private triggerBackgroundRefresh(
    key: string,
    req: AwsStsCredentialRequest,
  ): void {
    if (this.inFlight.has(key)) return;
    void this.fetchDeduplicated(key, req).catch((err: unknown) => {
      logger.warn(
        {
          companyId: req.companyId,
          connectionId: req.connectionId,
          err: err instanceof Error ? err.message : String(err),
        },
        "Proactive background AWS STS credential refresh failed; keeping valid cached session until expiry",
      );
    });
  }

  private fetchDeduplicated(
    key: string,
    req: AwsStsCredentialRequest,
  ): Promise<CachedAwsStsCredentials> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = this.exchangeStsCredentials(req)
      .then((creds) => {
        if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(key)) {
          const oldest = this.cache.keys().next().value;
          if (oldest !== undefined) this.cache.delete(oldest);
        }
        this.cache.set(key, creds);
        return creds;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  private async exchangeStsCredentials(
    req: AwsStsCredentialRequest,
  ): Promise<CachedAwsStsCredentials> {
    const roleArn = req.roleArn?.trim() ?? "";
    if (!roleArn) {
      throw new AwsStsCredentialError(
        "AWS IAM Role ARN is required for STS role assumption.",
        { status: 422, code: "aws_role_arn_missing" },
      );
    }
    const sessionName = awsSessionName(req.connectionName ?? "aws-agentcore");

    if (req.authMode === "iam_role_oidc") {
      if (!req.signConnectionToken) {
        throw new AwsStsCredentialError(
          "Paperclip Workload Identity OIDC signer is unavailable on this instance.",
          { status: 422, code: "aws_identity_unavailable" },
        );
      }
      let webIdentityToken: string;
      try {
        const signed = await req.signConnectionToken({
          companyId: req.companyId,
          connectionId: req.connectionId,
          audience: AWS_MCP_STS_AUDIENCE,
          expectedIssuer: req.expectedIssuer,
          allowUnsavedPreflight: req.allowUnsavedPreflight,
        });
        webIdentityToken = signed.token;
      } catch (err) {
        const details = (err as { details?: { code?: unknown } } | null)?.details;
        if (details?.code === "workload_identity_unavailable") {
          throw new AwsStsCredentialError(
            "Workload Identity OIDC requires this Paperclip instance to have a public HTTPS URL (PAPERCLIP_PUBLIC_URL). Use an HTTPS tunnel or IAM Access Key instead.",
            { status: 422, code: "aws_identity_unavailable" },
          );
        }
        if (details?.code === "workload_identity_issuer_changed") {
          throw new AwsStsCredentialError(
            "This Paperclip instance's public HTTPS URL changed since AWS was connected. Register the new OIDC issuer URL in AWS IAM and reconnect.",
            { status: 409, code: "aws_issuer_changed" },
          );
        }
        throw new AwsStsCredentialError(
          err instanceof Error
            ? err.message
            : "Could not sign Workload Identity OIDC token for AWS STS.",
          { status: 422, code: "aws_identity_sign_failed" },
        );
      }

      try {
        const minted = await this.transport.assumeRoleWithWebIdentity({
          region: req.region,
          roleArn,
          sessionName,
          webIdentityToken,
          durationSeconds: DEFAULT_AWS_SESSION_SECONDS,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        const acquiredAtMs = this.now();
        const expiresAtMs = minted.expiration
          ? minted.expiration.getTime()
          : acquiredAtMs + DEFAULT_AWS_SESSION_SECONDS * 1000;
        const ttlMs = Math.max(60_000, expiresAtMs - acquiredAtMs);
        return {
          accessKeyId: minted.accessKeyId,
          secretAccessKey: minted.secretAccessKey,
          sessionToken: minted.sessionToken,
          acquiredAtMs,
          expiresAtMs,
          ttlMs,
        };
      } catch (error) {
        throw classifyAwsStsError("role_oidc", error);
      }
    }

    const accessKeyId = req.accessKeyId?.trim() ?? "";
    const secretAccessKey = req.secretAccessKey?.trim() ?? "";
    if (!accessKeyId || !secretAccessKey) {
      throw new AwsStsCredentialError(
        "AWS IAM Access Key ID and Secret Access Key are required.",
        { status: 422, code: "aws_credentials_incomplete" },
      );
    }

    try {
      const minted = await this.transport.assumeRole({
        region: req.region,
        roleArn,
        sessionName,
        accessKeyId,
        secretAccessKey,
        durationSeconds: DEFAULT_AWS_SESSION_SECONDS,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const acquiredAtMs = this.now();
      const expiresAtMs = minted.expiration
        ? minted.expiration.getTime()
        : acquiredAtMs + DEFAULT_AWS_SESSION_SECONDS * 1000;
      const ttlMs = Math.max(60_000, expiresAtMs - acquiredAtMs);
      return {
        accessKeyId: minted.accessKeyId,
        secretAccessKey: minted.secretAccessKey,
        sessionToken: minted.sessionToken,
        acquiredAtMs,
        expiresAtMs,
        ttlMs,
      };
    } catch (error) {
      throw classifyAwsStsError("assume_role", error, [secretAccessKey]);
    }
  }
}

function classifyAwsStsError(
  mode: "role_oidc" | "assume_role",
  error: unknown,
  secretsToMask: readonly string[] = [],
): AwsStsCredentialError {
  if (error instanceof AwsStsCredentialError) return error;
  const errObj =
    error && typeof error === "object" ? (error as Record<string, unknown>) : {};
  const name = typeof errObj.name === "string" ? errObj.name : "";
  const status =
    typeof (errObj.$metadata as { httpStatusCode?: unknown } | undefined)
      ?.httpStatusCode === "number"
      ? ((errObj.$metadata as { httpStatusCode: number }).httpStatusCode)
      : undefined;
  if (name === "TimeoutError" || name === "AbortError") {
    return new AwsStsCredentialError("Timed out contacting AWS STS.", {
      status: 504,
      code: "aws_sts_timeout",
    });
  }
  let detail =
    error instanceof Error && error.message
      ? error.message.split(/\r?\n/)[0]?.trim().slice(0, 200) ?? ""
      : "";
  for (const secret of secretsToMask) {
    if (secret && secret.length >= 4 && detail.includes(secret)) {
      detail = detail.replaceAll(secret, "[REDACTED]");
    }
  }
  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    name === "AccessDenied" ||
    name === "InvalidIdentityTokenException" ||
    name === "ExpiredTokenException" ||
    name === "InvalidClientTokenId" ||
    name === "SignatureDoesNotMatch"
  ) {
    return new AwsStsCredentialError(
      mode === "role_oidc"
        ? `AWS STS rejected OIDC role assumption (${name || status || "AccessDenied"}). Verify the IAM OIDC provider and role trust policy match this connection.`
        : `AWS STS rejected AssumeRole (${name || status || "AccessDenied"}). Verify the IAM access key and role trust policy.`,
      { status: status ?? 403, code: "aws_sts_auth_rejected" },
    );
  }
  return new AwsStsCredentialError(
    `AWS STS token exchange failed${name ? ` (${name})` : ""}${detail ? `: ${detail}` : "."}`,
    { status: status ?? 502, code: "aws_sts_exchange_failed" },
  );
}

export const defaultAwsStsCredentialCache = new AwsStsCredentialCache();

export interface RemoteAwsBedrockProxyBinding {
  grantId: string;
  secretId: string | null;
  secretEpoch: number | null;
  runId?: string | null;
  probeLeaseId?: string | null;
  targetLeaseId?: string | null;
  ttlSeconds?: number;
}

export interface AwsBedrockProxyTokenClaims {
  v: 1;
  proxyId: string;
  companyId: string;
  connectionId: string;
  grantId: string;
  secretId: string | null;
  secretEpoch: number | null;
  pathPrefix: "/openai/v1" | "/anthropic";
  runId?: string;
  probeLeaseId?: string;
  targetLeaseId?: string;
  exp: number;
}

export interface StartedAwsBedrockInferenceProxy {
  baseUrl: string;
  apiKey: string;
  release: () => Promise<void>;
}

export interface StartAwsBedrockInferenceProxyInput {
  credentialCache: AwsStsCredentialCache;
  credentialRequest: AwsStsCredentialRequest;
  region: string;
  bedrockRuntimeOrigin: string;
  pathPrefix: "/openai/v1" | "/anthropic";
  discoveredModels?: ReadonlyArray<{ id: string; label?: string }>;
  isRemoteTarget?: boolean;
  publicServerBaseUrl?: string | null;
  remoteBinding?: RemoteAwsBedrockProxyBinding;
  upstreamFetch?: typeof fetch;
  /**
   * Optional per-request live access verifier for local loopback proxy sessions,
   * ensuring mid-run grant revocations, connection disables, membership/install
   * removals, or secret epoch rotations stop inference immediately.
   */
  verifyAccess?: () => Promise<AwsStsCredentialRequest | void>;
}

interface LocalAwsProxySession {
  proxyId: string;
  proxyToken: string;
  pathPrefix: "/openai/v1" | "/anthropic";
  region: string;
  bedrockRuntimeOrigin: string;
  credentialCache: AwsStsCredentialCache;
  credentialRequest: AwsStsCredentialRequest;
  discoveredModels: ReadonlyArray<{ id: string; label?: string }>;
  upstreamFetch: typeof fetch;
  verifyAccess?: () => Promise<AwsStsCredentialRequest | void>;
  revoked: boolean;
}

const PROXY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AWS_PROXY_SIGNING_DOMAIN = "paperclip.aws-bedrock-inference-proxy.v1";
const AWS_PROXY_TOKEN_PREFIX = "pcaws_v1";
const DEFAULT_REMOTE_PROXY_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_REMOTE_PROBE_PROXY_TTL_SECONDS = 5 * 60;
const MAX_LOCAL_REVOKED_PROXIES = 4096;
const EPHEMERAL_PROXY_TEST_SECRET = randomBytes(32).toString("hex");
const REVOKED_AWS_PROXY_IDS = new Set<string>();

function resolveAwsProxyMasterSecret(): string | null {
  const configured =
    process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() ||
    process.env.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  return process.env.NODE_ENV === "test" || process.env.VITEST
    ? EPHEMERAL_PROXY_TEST_SECRET
    : null;
}

function deriveAwsProxySigningKey(
  masterSecret: string,
  companyId: string,
  instanceId: string,
): Buffer {
  return createHmac("sha256", masterSecret)
    .update(`${AWS_PROXY_SIGNING_DOMAIN}:${instanceId}:${companyId}`)
    .digest();
}

function safeTokenEquals(expected: string, candidate: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(candidate, "utf8");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function signAwsBedrockProxyClaims(
  claims: AwsBedrockProxyTokenClaims,
): string {
  const masterSecret = resolveAwsProxyMasterSecret();
  if (!masterSecret) {
    throw new Error(
      "Remote AWS Bedrock inference proxy requires PAPERCLIP_AGENT_JWT_SECRET or BETTER_AUTH_SECRET",
    );
  }
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signingKey = deriveAwsProxySigningKey(
    masterSecret,
    claims.companyId,
    resolvePaperclipInstanceId(),
  );
  const sigB64 = createHmac("sha256", signingKey)
    .update(payloadB64, "utf8")
    .digest("base64url");
  return `${AWS_PROXY_TOKEN_PREFIX}.${payloadB64}.${sigB64}`;
}

export function verifyAwsBedrockProxyClaims(
  expectedProxyId: string | undefined,
  rawToken: string | null,
  nowMs: number,
): AwsBedrockProxyTokenClaims | null {
  if (
    !expectedProxyId ||
    !PROXY_UUID_RE.test(expectedProxyId) ||
    !rawToken ||
    REVOKED_AWS_PROXY_IDS.has(expectedProxyId)
  ) {
    return null;
  }
  const masterSecret = resolveAwsProxyMasterSecret();
  if (!masterSecret) return null;
  const parts = rawToken.split(".");
  if (parts.length !== 3 || parts[0] !== AWS_PROXY_TOKEN_PREFIX) {
    return null;
  }
  const [, payloadB64, sigB64] = parts as [string, string, string];
  if (!payloadB64 || !sigB64) return null;

  let parsed: Partial<AwsBedrockProxyTokenClaims>;
  try {
    const parsedRaw: unknown = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    );
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      return null;
    }
    parsed = parsedRaw as Partial<AwsBedrockProxyTokenClaims>;
  } catch {
    return null;
  }

  if (
    parsed.v !== 1 ||
    parsed.proxyId !== expectedProxyId ||
    typeof parsed.companyId !== "string" ||
    !PROXY_UUID_RE.test(parsed.companyId) ||
    typeof parsed.connectionId !== "string" ||
    !PROXY_UUID_RE.test(parsed.connectionId) ||
    typeof parsed.grantId !== "string" ||
    !PROXY_UUID_RE.test(parsed.grantId) ||
    (parsed.secretId !== null &&
      (typeof parsed.secretId !== "string" ||
        !PROXY_UUID_RE.test(parsed.secretId))) ||
    (parsed.secretEpoch !== null &&
      (typeof parsed.secretEpoch !== "number" ||
        !Number.isInteger(parsed.secretEpoch))) ||
    (parsed.pathPrefix !== "/openai/v1" && parsed.pathPrefix !== "/anthropic") ||
    (parsed.runId !== undefined &&
      (typeof parsed.runId !== "string" || !PROXY_UUID_RE.test(parsed.runId))) ||
    (parsed.probeLeaseId !== undefined &&
      (typeof parsed.probeLeaseId !== "string" ||
        !PROXY_UUID_RE.test(parsed.probeLeaseId))) ||
    (parsed.targetLeaseId !== undefined &&
      (typeof parsed.targetLeaseId !== "string" ||
        !PROXY_UUID_RE.test(parsed.targetLeaseId))) ||
    (!parsed.runId && !parsed.probeLeaseId) ||
    typeof parsed.exp !== "number" ||
    !Number.isFinite(parsed.exp) ||
    parsed.exp <= Math.floor(nowMs / 1000)
  ) {
    return null;
  }

  const signingKey = deriveAwsProxySigningKey(
    masterSecret,
    parsed.companyId,
    resolvePaperclipInstanceId(),
  );
  const expectedSig = createHmac("sha256", signingKey)
    .update(payloadB64, "utf8")
    .digest("base64url");
  if (!safeTokenEquals(expectedSig, sigB64)) {
    return null;
  }
  return parsed as AwsBedrockProxyTokenClaims;
}

function revokeAwsProxyIdLocally(proxyId: string): void {
  if (REVOKED_AWS_PROXY_IDS.has(proxyId)) return;
  if (REVOKED_AWS_PROXY_IDS.size >= MAX_LOCAL_REVOKED_PROXIES) {
    const oldest = REVOKED_AWS_PROXY_IDS.values().next().value;
    if (oldest !== undefined) REVOKED_AWS_PROXY_IDS.delete(oldest);
  }
  REVOKED_AWS_PROXY_IDS.add(proxyId);
}

export function clearRevokedAwsProxyIdsForTest(): void {
  REVOKED_AWS_PROXY_IDS.clear();
}

const STRIPPED_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

async function readIncomingBodyBuffer(
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown },
): Promise<Buffer> {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === "string") return Buffer.from(req.body, "utf8");
  if (req.body !== undefined) {
    return Buffer.from(JSON.stringify(req.body), "utf8");
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of Readable.from(req)) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_PROXY_JSON_BODY_BYTES) {
      throw new Error("Request body exceeds 16 MiB proxy limit");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function stripProviderModelPrefix(modelId: string): string {
  const trimmed = modelId.trim();
  return trimmed.startsWith("paperclip/")
    ? trimmed.slice("paperclip/".length)
    : trimmed;
}

function isBedrockNativeOpenAiModel(modelId: string): boolean {
  const clean = stripProviderModelPrefix(modelId).toLowerCase();
  return (
    clean.startsWith("openai.") ||
    clean.includes(".openai.") ||
    clean.startsWith("gpt-")
  );
}

function normalizeNativeBedrockOpenAiBody(
  rawBody: Buffer,
): { body: Buffer; modelId: string } {
  try {
    const parsedRaw: unknown = JSON.parse(rawBody.toString("utf8"));
    if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
      return { body: rawBody, modelId: "" };
    }
    const parsed = parsedRaw as Record<string, unknown>;
    const rawModel = typeof parsed.model === "string" ? parsed.model : "";
    const modelId = stripProviderModelPrefix(rawModel);
    if (modelId && modelId !== rawModel) {
      parsed.model = modelId;
    }
    // Bedrock OpenAI `gpt-6-luna` enforces `max_output_tokens >= 16` / `max_tokens >= 16`;
    // clamp tiny probe values (such as 1 or 8) so connection/runtime probes succeed.
    if (
      typeof parsed.max_output_tokens === "number" &&
      parsed.max_output_tokens > 0 &&
      parsed.max_output_tokens < 16
    ) {
      parsed.max_output_tokens = 16;
    }
    if (
      typeof parsed.max_tokens === "number" &&
      parsed.max_tokens > 0 &&
      parsed.max_tokens < 16
    ) {
      parsed.max_tokens = 16;
    }
    if (
      typeof parsed.max_completion_tokens === "number" &&
      parsed.max_completion_tokens > 0 &&
      parsed.max_completion_tokens < 16
    ) {
      parsed.max_completion_tokens = 16;
    }
    return { body: Buffer.from(JSON.stringify(parsed), "utf8"), modelId };
  } catch {
    return { body: rawBody, modelId: "" };
  }
}

export async function streamAuthenticatedAwsBedrockProxyRequest(input: {
  credentialCache: AwsStsCredentialCache;
  credentialRequest: AwsStsCredentialRequest;
  region: string;
  bedrockRuntimeOrigin: string;
  pathPrefix: "/openai/v1" | "/anthropic";
  relativeSubpath: string;
  querySuffix: string;
  discoveredModels?: ReadonlyArray<{ id: string; label?: string }>;
  upstreamFetch: typeof fetch;
  req: IncomingMessage & {
    rawBody?: Buffer;
    body?: unknown;
    originalUrl?: string;
  };
  res: ServerResponse;
}): Promise<void> {
  const {
    credentialCache,
    credentialRequest,
    region,
    bedrockRuntimeOrigin,
    pathPrefix,
    relativeSubpath,
    querySuffix,
    upstreamFetch,
    req,
    res,
  } = input;

  let awsCreds: AwsSigV4Credentials;
  try {
    const cached = await credentialCache.getCredentials(credentialRequest, {
      minRemainingMs: DEFAULT_AWS_STS_PROXY_REQUEST_MIN_REMAINING_MS,
    });
    awsCreds = {
      accessKeyId: cached.accessKeyId,
      secretAccessKey: cached.secretAccessKey,
      sessionToken: cached.sessionToken,
    };
  } catch (error) {
    writeJsonProxyError(
      res,
      502,
      error instanceof AwsStsCredentialError
        ? error.message
        : "Failed refreshing AWS STS credentials for Amazon Bedrock inference.",
    );
    return;
  }

  const method = (req.method ?? "POST").toUpperCase();
  const cleanRel = `/${relativeSubpath.replace(/^\/+/, "")}`;

  // Fast OpenAI `/models` synthetic catalog response for Codex/OpenCode model probes.
  if (pathPrefix === "/openai/v1" && method === "GET" && cleanRel === "/models") {
    const items = (input.discoveredModels ?? []).map((m) => ({
      id: m.id,
      object: "model",
      created: 1_735_689_600,
      owned_by: "amazon-bedrock",
    }));
    const payload = JSON.stringify({ object: "list", data: items });
    res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(payload),
    });
    res.end(payload);
    return;
  }

  let rawBody: Buffer = Buffer.alloc(0);
  if (method !== "GET" && method !== "HEAD") {
    try {
      rawBody = await readIncomingBodyBuffer(req);
    } catch (error) {
      writeJsonProxyError(
        res,
        413,
        error instanceof Error ? error.message : "Request body too large.",
      );
      return;
    }
  }

  // Anthropic Messages (`/anthropic/v1/messages`) -> Bedrock `invoke` / `invoke-with-response-stream`.
  if (pathPrefix === "/anthropic") {
    await forwardAnthropicMessagesToBedrock({
      awsCreds,
      region,
      bedrockRuntimeOrigin,
      cleanRel,
      rawBody,
      upstreamFetch,
      res,
    });
    return;
  }

  // OpenAI `/openai/v1/*` -> Native Bedrock `/openai/v1/*` for OpenAI models (e.g. `us.openai.gpt-6-luna`),
  // or Bedrock `Converse` / `ConverseStream` bridge for non-OpenAI Bedrock models (Claude, Nova, etc.).
  const normalized = normalizeNativeBedrockOpenAiBody(rawBody);
  if (
    normalized.modelId &&
    !isBedrockNativeOpenAiModel(normalized.modelId) &&
    (cleanRel === "/chat/completions" || cleanRel === "/responses")
  ) {
    await forwardOpenAiToBedrockConverse({
      awsCreds,
      region,
      bedrockRuntimeOrigin,
      endpointKind: cleanRel === "/responses" ? "responses" : "chat",
      modelId: normalized.modelId,
      rawBody: normalized.body,
      upstreamFetch,
      res,
    });
    return;
  }

  const upstreamBaseUrl = `${bedrockRuntimeOrigin.replace(/\/+$/, "")}/openai/v1`;
  const parsedOrigin = new URL(upstreamBaseUrl).origin;
  const targetUrl = resolveValidatedUpstreamTargetUrl(
    upstreamBaseUrl,
    parsedOrigin,
    cleanRel,
    relativeSubpath,
    querySuffix,
  );
  if (!targetUrl) {
    writeJsonProxyError(res, 400, "Invalid Bedrock OpenAI inference request path.");
    return;
  }

  const baseHeaders: Record<string, string> = {
    "Content-Type":
      typeof req.headers["content-type"] === "string"
        ? req.headers["content-type"]
        : "application/json",
    Accept:
      typeof req.headers.accept === "string" ? req.headers.accept : "*/*",
  };
  const signedHeaders = signAwsSigV4Request({
    method,
    url: targetUrl,
    region,
    service: "bedrock",
    credentials: awsCreds,
    headers: baseHeaders,
    body: normalized.body,
  });

  await pipeSignedFetchResponse({
    targetUrl,
    method,
    headers: signedHeaders,
    body: method !== "GET" && method !== "HEAD" ? normalized.body : undefined,
    upstreamFetch,
    res,
  });
}

async function pipeSignedFetchResponse(input: {
  targetUrl: URL;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  upstreamFetch: typeof fetch;
  res: ServerResponse;
}): Promise<void> {
  const { targetUrl, method, headers, body, upstreamFetch, res } = input;
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on("close", onClose);

  let upstreamRes: Response;
  try {
    upstreamRes = await upstreamFetch(targetUrl.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body: new Uint8Array(body) } : {}),
      redirect: "error",
      signal: abortController.signal,
    });
  } catch {
    res.off("close", onClose);
    if (!abortController.signal.aborted) {
      writeJsonProxyError(res, 502, "Failed reaching Amazon Bedrock runtime endpoint.");
    }
    return;
  }

  const outHeaders: Record<string, string> = { "Cache-Control": "no-store" };
  upstreamRes.headers.forEach((val, key) => {
    if (!STRIPPED_RES_HEADERS.has(key.toLowerCase())) {
      outHeaders[key] = val;
    }
  });
  res.writeHead(upstreamRes.status, outHeaders);
  const reader = upstreamRes.body?.getReader();
  if (!reader) {
    res.off("close", onClose);
    res.end();
    return;
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || res.destroyed) break;
      if (value && value.byteLength > 0) {
        if (!res.write(Buffer.from(value))) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
    }
  } catch {
    // Client or upstream stream closed mid-transfer.
  } finally {
    res.off("close", onClose);
    await reader.cancel().catch(() => {});
    if (!res.writableEnded) res.end();
  }
}

async function forwardAnthropicMessagesToBedrock(input: {
  awsCreds: AwsSigV4Credentials;
  region: string;
  bedrockRuntimeOrigin: string;
  cleanRel: string;
  rawBody: Buffer;
  upstreamFetch: typeof fetch;
  res: ServerResponse;
}): Promise<void> {
  if (input.cleanRel !== "/v1/messages" && input.cleanRel !== "/messages") {
    writeJsonProxyError(input.res, 404, "Unsupported Bedrock Anthropic route.");
    return;
  }
  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(input.rawBody.toString("utf8"));
  } catch {
    writeJsonProxyError(input.res, 400, "Invalid Anthropic Messages JSON payload.");
    return;
  }
  if (!parsedRaw || typeof parsedRaw !== "object" || Array.isArray(parsedRaw)) {
    writeJsonProxyError(
      input.res,
      400,
      "Anthropic Messages JSON payload must be an object.",
    );
    return;
  }
  const parsed = parsedRaw as Record<string, unknown>;
  const modelId = stripProviderModelPrefix(
    typeof parsed.model === "string" ? parsed.model : "",
  );
  if (!modelId) {
    writeJsonProxyError(input.res, 400, "Anthropic Messages request requires a model.");
    return;
  }
  const stream = parsed.stream === true;
  const bedrockBodyObj: Record<string, unknown> = {
    ...parsed,
    anthropic_version: "bedrock-2023-05-31",
  };
  delete bedrockBodyObj.model;
  delete bedrockBodyObj.stream;
  const bodyBuf = Buffer.from(JSON.stringify(bedrockBodyObj), "utf8");

  const suffix = stream ? "invoke-with-response-stream" : "invoke";
  const targetUrl = new URL(
    `${input.bedrockRuntimeOrigin.replace(/\/+$/, "")}/model/${encodeURIComponent(modelId)}/${suffix}`,
  );
  const signedHeaders = signAwsSigV4Request({
    method: "POST",
    url: targetUrl,
    region: input.region,
    service: "bedrock",
    credentials: input.awsCreds,
    headers: {
      "Content-Type": "application/json",
      Accept: stream ? "application/vnd.amazon.eventstream" : "application/json",
    },
    body: bodyBuf,
  });

  if (!stream) {
    await pipeSignedFetchResponse({
      targetUrl,
      method: "POST",
      headers: signedHeaders,
      body: bodyBuf,
      upstreamFetch: input.upstreamFetch,
      res: input.res,
    });
    return;
  }

  const abortController = new AbortController();
  const onClose = () => {
    if (!input.res.writableEnded) abortController.abort();
  };
  input.res.on("close", onClose);

  let upstreamRes: Response;
  try {
    upstreamRes = await input.upstreamFetch(targetUrl.toString(), {
      method: "POST",
      headers: signedHeaders,
      body: new Uint8Array(bodyBuf),
      redirect: "error",
      signal: abortController.signal,
    });
  } catch {
    input.res.off("close", onClose);
    if (!abortController.signal.aborted) {
      writeJsonProxyError(input.res, 502, "Failed reaching Amazon Bedrock streaming endpoint.");
    }
    return;
  }

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text().catch(() => "");
    input.res.off("close", onClose);
    writeJsonProxyError(
      input.res,
      upstreamRes.status,
      errText.slice(0, 400) || `Amazon Bedrock returned HTTP ${upstreamRes.status}.`,
    );
    return;
  }

  const reader = upstreamRes.body?.getReader();
  if (!reader) {
    input.res.off("close", onClose);
    writeJsonProxyError(
      input.res,
      502,
      "Amazon Bedrock returned an empty Anthropic stream body.",
    );
    return;
  }

  input.res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-store",
  });

  const decoder = new AwsEventStreamDecoder();
  let sawMessageStop = false;
  let sawErrorEvent = false;
  const emitAnthropicErrorOnce = (type: string, message: string) => {
    if (sawErrorEvent || input.res.destroyed) return;
    sawErrorEvent = true;
    input.res.write(
      `event: error\ndata: ${JSON.stringify({
        type: "error",
        error: { type, message },
      })}\n\n`,
    );
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done || input.res.destroyed) break;
      if (!value || value.byteLength === 0) continue;
      for (const frame of decoder.push(value)) {
        if (frame.headers[":message-type"] === "exception") {
          const errPayload = frame.payload.toString("utf8");
          emitAnthropicErrorOnce(
            frame.headers[":exception-type"] ?? "api_error",
            errPayload || "Amazon Bedrock Anthropic stream exception.",
          );
          break;
        }
        if (frame.headers[":event-type"] === "chunk") {
          const wrapper = JSON.parse(frame.payload.toString("utf8")) as {
            bytes?: string;
          };
          if (typeof wrapper.bytes === "string") {
            const innerJson = Buffer.from(wrapper.bytes, "base64").toString(
              "utf8",
            );
            const inner = JSON.parse(innerJson) as { type?: string };
            const eventName =
              typeof inner.type === "string" ? inner.type : "message";
            if (eventName === "message_stop") {
              sawMessageStop = true;
            } else if (eventName === "error") {
              sawErrorEvent = true;
            }
            input.res.write(`event: ${eventName}\ndata: ${innerJson}\n\n`);
          }
        }
      }
      if (sawErrorEvent) break;
    }
    if (
      !input.res.destroyed &&
      !sawErrorEvent &&
      (!sawMessageStop || decoder.hasBufferedBytes())
    ) {
      emitAnthropicErrorOnce(
        "api_error",
        "Amazon Bedrock Anthropic stream ended before terminal message_stop event.",
      );
    }
  } catch (err) {
    emitAnthropicErrorOnce(
      "api_error",
      err instanceof Error && err.message
        ? err.message
        : "Amazon Bedrock Anthropic stream terminated unexpectedly.",
    );
  } finally {
    input.res.off("close", onClose);
    await reader.cancel().catch(() => {});
    if (!input.res.writableEnded) input.res.end();
  }
}

type BedrockImageFormat = "png" | "jpeg" | "gif" | "webp";

type BedrockConverseImageBlock = {
  image: {
    format: BedrockImageFormat;
    source: { bytes: string };
  };
};

type BedrockConverseContentBlock =
  | { text: string }
  | BedrockConverseImageBlock
  | {
      toolUse: {
        toolUseId: string;
        name: string;
        input: Record<string, unknown>;
      };
    }
  | {
      toolResult: {
        toolUseId: string;
        content: Array<{ text: string } | BedrockConverseImageBlock>;
      };
    };

const DATA_IMAGE_URL_RE =
  /^data:image\/(png|jpe?g|gif|webp);base64,([A-Za-z0-9+/=\s]+)$/i;

function parseDataUrlImageBlock(
  rawUrl: unknown,
):
  | { ok: true; block: BedrockConverseImageBlock }
  | { ok: false; error: string } {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return {
      ok: false,
      error: "Image content block is missing a valid image URL.",
    };
  }
  const match = DATA_IMAGE_URL_RE.exec(rawUrl.trim());
  if (!match) {
    return {
      ok: false,
      error:
        "Amazon Bedrock Converse requires inline base64 data:image/(png|jpeg|gif|webp) URLs for image attachments.",
    };
  }
  const rawFmt = match[1]!.toLowerCase();
  const format: BedrockImageFormat =
    rawFmt === "jpg" ? "jpeg" : (rawFmt as BedrockImageFormat);
  const cleanBytes = match[2]!.replace(/\s+/g, "");
  if (!cleanBytes) {
    return {
      ok: false,
      error: "Image data URL contains empty base64 bytes.",
    };
  }
  return {
    ok: true,
    block: {
      image: {
        format,
        source: { bytes: cleanBytes },
      },
    },
  };
}

function translateContentFieldToBedrockBlocks(
  content: unknown,
  options: { allowImages: boolean },
):
  | { ok: true; blocks: Array<{ text: string } | BedrockConverseImageBlock> }
  | { ok: false; error: string } {
  if (content === undefined || content === null) {
    return { ok: true, blocks: [] };
  }
  if (typeof content === "string") {
    return { ok: true, blocks: content ? [{ text: content }] : [] };
  }
  if (!Array.isArray(content)) {
    return {
      ok: false,
      error: "Message content must be a string or an array of content blocks.",
    };
  }
  const blocks: Array<{ text: string } | BedrockConverseImageBlock> = [];
  for (const item of content) {
    if (typeof item === "string") {
      if (item) blocks.push({ text: item });
      continue;
    }
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return {
        ok: false,
        error: "Invalid message content block.",
      };
    }
    const rec = item as Record<string, unknown>;
    const itemType = typeof rec.type === "string" ? rec.type.trim() : "";
    if (
      itemType === "text" ||
      itemType === "input_text" ||
      itemType === "output_text" ||
      (!itemType && typeof rec.text === "string")
    ) {
      if (typeof rec.text === "string" && rec.text.length > 0) {
        blocks.push({ text: rec.text });
      }
      continue;
    }
    if (itemType === "refusal" && typeof rec.refusal === "string") {
      if (rec.refusal.length > 0) {
        blocks.push({ text: rec.refusal });
      }
      continue;
    }
    if (itemType === "image_url" || itemType === "input_image") {
      if (!options.allowImages) {
        return {
          ok: false,
          error:
            "System or developer instructions cannot contain image blocks on Amazon Bedrock Converse.",
        };
      }
      const rawUrl =
        typeof rec.image_url === "string"
          ? rec.image_url
          : rec.image_url &&
              typeof rec.image_url === "object" &&
              !Array.isArray(rec.image_url)
            ? (rec.image_url as Record<string, unknown>).url
            : rec.url;
      const parsedImg = parseDataUrlImageBlock(rawUrl);
      if (!parsedImg.ok) return parsedImg;
      blocks.push(parsedImg.block);
      continue;
    }
    return {
      ok: false,
      error: `Content block type "${itemType || "unknown"}" is not supported by Amazon Bedrock Converse proxy.`,
    };
  }
  return { ok: true, blocks };
}

function parseToolArgumentsObject(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
      return { value: parsed };
    } catch {
      return { raw };
    }
  }
  return {};
}

function translateToolResultOutputBlocks(
  output: unknown,
):
  | { ok: true; content: Array<{ text: string } | BedrockConverseImageBlock> }
  | { ok: false; error: string } {
  if (typeof output === "string") {
    return { ok: true, content: [{ text: output }] };
  }
  if (Array.isArray(output)) {
    const translated = translateContentFieldToBedrockBlocks(output, {
      allowImages: true,
    });
    if (!translated.ok) return translated;
    return {
      ok: true,
      content: translated.blocks.length > 0 ? translated.blocks : [{ text: "" }],
    };
  }
  if (output === undefined || output === null) {
    return { ok: true, content: [{ text: "" }] };
  }
  try {
    return { ok: true, content: [{ text: JSON.stringify(output) }] };
  } catch {
    return { ok: true, content: [{ text: String(output) }] };
  }
}

function translateOpenAiToolConfigToBedrock(
  rawTools: unknown,
  rawToolChoice: unknown,
  hasHistoricalToolBlocks: boolean,
):
  | { ok: true; toolConfig?: Record<string, unknown> }
  | { ok: false; error: string } {
  if (!Array.isArray(rawTools) || rawTools.length === 0) {
    return { ok: true };
  }
  const bedrockTools: Array<Record<string, unknown>> = [];
  for (const rawTool of rawTools) {
    if (!rawTool || typeof rawTool !== "object") continue;
    const rec = rawTool as Record<string, unknown>;
    const toolType = typeof rec.type === "string" ? rec.type : "function";
    if (toolType !== "function") {
      return {
        ok: false,
        error: `Tool type "${toolType}" is not supported by Amazon Bedrock Converse proxy.`,
      };
    }
    const fnObj =
      rec.function && typeof rec.function === "object"
        ? (rec.function as Record<string, unknown>)
        : rec;
    const name = typeof fnObj.name === "string" ? fnObj.name.trim() : "";
    if (!name) {
      return {
        ok: false,
        error: "Function tool definition is missing a valid name.",
      };
    }
    const description =
      typeof fnObj.description === "string" && fnObj.description.trim()
        ? fnObj.description.trim()
        : undefined;
    const paramsSchema =
      fnObj.parameters &&
      typeof fnObj.parameters === "object" &&
      !Array.isArray(fnObj.parameters)
        ? (fnObj.parameters as Record<string, unknown>)
        : { type: "object", properties: {} };
    bedrockTools.push({
      toolSpec: {
        name,
        ...(description ? { description } : {}),
        inputSchema: { json: paramsSchema },
      },
    });
  }

  if (bedrockTools.length === 0) {
    return { ok: true };
  }
  if (rawToolChoice === "none" && !hasHistoricalToolBlocks) {
    return { ok: true };
  }

  let toolChoice: Record<string, unknown> | undefined;
  if (rawToolChoice === "required") {
    toolChoice = { any: {} };
  } else if (rawToolChoice === "auto") {
    toolChoice = { auto: {} };
  } else if (rawToolChoice && typeof rawToolChoice === "object") {
    const choiceRec = rawToolChoice as Record<string, unknown>;
    if (choiceRec.type === "none" && !hasHistoricalToolBlocks) {
      return { ok: true };
    }
    if (choiceRec.type === "required" || choiceRec.type === "any") {
      toolChoice = { any: {} };
    } else if (choiceRec.type === "auto") {
      toolChoice = { auto: {} };
    } else if (choiceRec.type === "function") {
      const fnName =
        typeof choiceRec.name === "string"
          ? choiceRec.name.trim()
          : choiceRec.function &&
              typeof choiceRec.function === "object" &&
              typeof (choiceRec.function as Record<string, unknown>).name ===
                "string"
            ? (
                (choiceRec.function as Record<string, unknown>).name as string
              ).trim()
            : "";
      if (fnName) {
        toolChoice = { tool: { name: fnName } };
      }
    }
  }

  return {
    ok: true,
    toolConfig: {
      tools: bedrockTools,
      ...(toolChoice ? { toolChoice } : {}),
    },
  };
}

function mapBedrockStopReasonToChatFinishReason(
  stopReason: string | undefined,
  hasToolCalls: boolean,
): "tool_calls" | "length" | "stop" {
  if (stopReason === "tool_use" || hasToolCalls) return "tool_calls";
  if (stopReason === "max_tokens") return "length";
  return "stop";
}

async function forwardOpenAiToBedrockConverse(input: {
  awsCreds: AwsSigV4Credentials;
  region: string;
  bedrockRuntimeOrigin: string;
  endpointKind: "chat" | "responses";
  modelId: string;
  rawBody: Buffer;
  upstreamFetch: typeof fetch;
  res: ServerResponse;
}): Promise<void> {
  let parsedReqRaw: unknown;
  try {
    parsedReqRaw = JSON.parse(input.rawBody.toString("utf8"));
  } catch {
    writeJsonProxyError(input.res, 400, "Invalid JSON request body.");
    return;
  }
  if (
    !parsedReqRaw ||
    typeof parsedReqRaw !== "object" ||
    Array.isArray(parsedReqRaw)
  ) {
    writeJsonProxyError(input.res, 400, "JSON request body must be an object.");
    return;
  }
  const reqJson = parsedReqRaw as Record<string, unknown>;

  const systemBlocks: Array<{ text: string }> = [];
  const messages: Array<{
    role: "user" | "assistant";
    content: BedrockConverseContentBlock[];
  }> = [];
  let hasHistoricalToolBlocks = false;

  const pushBlocks = (
    role: "user" | "assistant",
    blocks: BedrockConverseContentBlock[],
  ) => {
    if (blocks.length === 0) return;
    const prev = messages[messages.length - 1];
    if (prev && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      messages.push({ role, content: [...blocks] });
    }
  };

  if (typeof reqJson.instructions === "string" && reqJson.instructions.trim()) {
    systemBlocks.push({ text: reqJson.instructions.trim() });
  }

  const rawMessages = Array.isArray(reqJson.messages)
    ? reqJson.messages
    : Array.isArray(reqJson.input)
      ? reqJson.input
      : typeof reqJson.input === "string"
        ? [{ role: "user", content: reqJson.input }]
        : [];

  for (const rawMsg of rawMessages) {
    if (!rawMsg || typeof rawMsg !== "object") continue;
    const rec = rawMsg as Record<string, unknown>;
    const itemType = typeof rec.type === "string" ? rec.type : "";

    if (itemType === "function_call") {
      const callId =
        (typeof rec.call_id === "string" && rec.call_id.trim()) ||
        (typeof rec.id === "string" && rec.id.trim()) ||
        `call_${randomUUID().slice(0, 12)}`;
      const name = typeof rec.name === "string" ? rec.name.trim() : "";
      if (!name) continue;
      hasHistoricalToolBlocks = true;
      pushBlocks("assistant", [
        {
          toolUse: {
            toolUseId: callId,
            name,
            input: parseToolArgumentsObject(rec.arguments),
          },
        },
      ]);
      continue;
    }

    if (itemType === "function_call_output") {
      const callId =
        (typeof rec.call_id === "string" && rec.call_id.trim()) || "";
      if (!callId) continue;
      const toolOut = translateToolResultOutputBlocks(rec.output);
      if (!toolOut.ok) {
        writeJsonProxyError(input.res, 400, toolOut.error);
        return;
      }
      hasHistoricalToolBlocks = true;
      pushBlocks("user", [
        {
          toolResult: {
            toolUseId: callId,
            content: toolOut.content,
          },
        },
      ]);
      continue;
    }

    const role = typeof rec.role === "string" ? rec.role : "user";
    if (role === "system" || role === "developer") {
      const sysTranslated = translateContentFieldToBedrockBlocks(rec.content, {
        allowImages: false,
      });
      if (!sysTranslated.ok) {
        writeJsonProxyError(input.res, 400, sysTranslated.error);
        return;
      }
      for (const b of sysTranslated.blocks) {
        if ("text" in b && b.text) {
          systemBlocks.push({ text: b.text });
        }
      }
      continue;
    }

    if (role === "tool") {
      const toolCallId =
        typeof rec.tool_call_id === "string" ? rec.tool_call_id.trim() : "";
      if (!toolCallId) continue;
      const toolOut = translateToolResultOutputBlocks(rec.content);
      if (!toolOut.ok) {
        writeJsonProxyError(input.res, 400, toolOut.error);
        return;
      }
      hasHistoricalToolBlocks = true;
      pushBlocks("user", [
        {
          toolResult: {
            toolUseId: toolCallId,
            content: toolOut.content,
          },
        },
      ]);
      continue;
    }

    if (role === "assistant") {
      const asstTranslated = translateContentFieldToBedrockBlocks(rec.content, {
        allowImages: true,
      });
      if (!asstTranslated.ok) {
        writeJsonProxyError(input.res, 400, asstTranslated.error);
        return;
      }
      const blocks: BedrockConverseContentBlock[] = [...asstTranslated.blocks];
      if (Array.isArray(rec.tool_calls)) {
        for (const rawTc of rec.tool_calls) {
          if (!rawTc || typeof rawTc !== "object") continue;
          const tc = rawTc as Record<string, unknown>;
          const fn =
            tc.function && typeof tc.function === "object"
              ? (tc.function as Record<string, unknown>)
              : null;
          const name = fn && typeof fn.name === "string" ? fn.name.trim() : "";
          if (!name) continue;
          const callId =
            typeof tc.id === "string" && tc.id.trim()
              ? tc.id.trim()
              : `call_${randomUUID().slice(0, 12)}`;
          hasHistoricalToolBlocks = true;
          blocks.push({
            toolUse: {
              toolUseId: callId,
              name,
              input: parseToolArgumentsObject(fn?.arguments),
            },
          });
        }
      }
      pushBlocks("assistant", blocks);
      continue;
    }

    const userTranslated = translateContentFieldToBedrockBlocks(rec.content, {
      allowImages: true,
    });
    if (!userTranslated.ok) {
      writeJsonProxyError(input.res, 400, userTranslated.error);
      return;
    }
    if (userTranslated.blocks.length > 0) {
      pushBlocks("user", userTranslated.blocks);
    }
  }

  if (messages.length === 0) {
    messages.push({ role: "user", content: [{ text: "Hello" }] });
  }

  const translatedTools = translateOpenAiToolConfigToBedrock(
    reqJson.tools,
    reqJson.tool_choice,
    hasHistoricalToolBlocks,
  );
  if (!translatedTools.ok) {
    writeJsonProxyError(input.res, 400, translatedTools.error);
    return;
  }

  const maxTokens =
    typeof reqJson.max_output_tokens === "number"
      ? reqJson.max_output_tokens
      : typeof reqJson.max_completion_tokens === "number"
        ? reqJson.max_completion_tokens
        : typeof reqJson.max_tokens === "number"
          ? reqJson.max_tokens
          : 4096;
  const converseBodyObj: Record<string, unknown> = {
    messages,
    ...(systemBlocks.length > 0 ? { system: systemBlocks } : {}),
    ...(translatedTools.toolConfig
      ? { toolConfig: translatedTools.toolConfig }
      : {}),
    inferenceConfig: {
      maxTokens,
      ...(typeof reqJson.temperature === "number"
        ? { temperature: reqJson.temperature }
        : {}),
    },
  };

  const stream = reqJson.stream === true;
  const operationPath = stream ? "converse-stream" : "converse";
  const bodyBuf = Buffer.from(JSON.stringify(converseBodyObj), "utf8");
  const targetUrl = new URL(
    `${input.bedrockRuntimeOrigin.replace(/\/+$/, "")}/model/${encodeURIComponent(input.modelId)}/${operationPath}`,
  );
  const signedHeaders = signAwsSigV4Request({
    method: "POST",
    url: targetUrl,
    region: input.region,
    service: "bedrock",
    credentials: input.awsCreds,
    headers: {
      "Content-Type": "application/json",
      Accept: stream
        ? "application/vnd.amazon.eventstream"
        : "application/json",
    },
    body: bodyBuf,
  });

  const abortController = new AbortController();
  const onClose = () => abortController.abort();
  input.res.on("close", onClose);

  let upstreamRes: Response;
  try {
    upstreamRes = await input.upstreamFetch(targetUrl.toString(), {
      method: "POST",
      headers: signedHeaders,
      body: new Uint8Array(bodyBuf),
      redirect: "error",
      signal: abortController.signal,
    });
  } catch {
    input.res.off("close", onClose);
    if (!abortController.signal.aborted) {
      writeJsonProxyError(
        input.res,
        502,
        "Failed reaching Amazon Bedrock Converse endpoint.",
      );
    }
    return;
  }

  if (!upstreamRes.ok) {
    const errText = await upstreamRes.text().catch(() => "");
    input.res.off("close", onClose);
    writeJsonProxyError(
      input.res,
      upstreamRes.status,
      errText.slice(0, 400) || `Amazon Bedrock returned HTTP ${upstreamRes.status}.`,
    );
    return;
  }

  const responseId = `resp_${randomUUID().replace(/-/g, "")}`;
  const createdUnix = Math.floor(Date.now() / 1000);

  if (stream) {
    const reader = upstreamRes.body?.getReader();
    if (!reader) {
      input.res.off("close", onClose);
      writeJsonProxyError(
        input.res,
        502,
        "Amazon Bedrock returned an empty ConverseStream body.",
      );
      return;
    }

    input.res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
    });

    const decoder = new AwsEventStreamDecoder();
    const messageItemId = `msg_${randomUUID().replace(/-/g, "")}`;
    let replyText = "";
    let sawMessageStop = false;
    let stopReason: string | undefined;
    let streamFailure: { type: string; message: string } | null = null;
    let failureEmitted = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let totalTokens = 0;
    let sentRoleChunk = false;
    const streamedToolCalls = new Map<
      number,
      { toolCallIndex: number; id: string; name: string; argumentsText: string; outputIndex: number }
    >();
    let nextToolCallIndex = 0;

    const emitConverseStreamFailureOnce = (type: string, message: string) => {
      if (failureEmitted || input.res.destroyed) return;
      failureEmitted = true;
      if (input.endpointKind === "chat") {
        input.res.write(
          `event: error\ndata: ${JSON.stringify({
            type: "error",
            error: {
              message,
              type,
              code: "stream_interrupted",
            },
          })}\n\n`,
        );
      } else {
        input.res.write(
          `event: response.failed\ndata: ${JSON.stringify({
            type: "response.failed",
            response: {
              id: responseId,
              object: "response",
              created_at: createdUnix,
              status: "failed",
              model: input.modelId,
              error: {
                code: type,
                message,
              },
            },
          })}\n\n`,
        );
      }
    };

    if (input.endpointKind === "responses") {
      input.res.write(
        `event: response.created\ndata: ${JSON.stringify({
          type: "response.created",
          response: {
            id: responseId,
            object: "response",
            created_at: createdUnix,
            status: "in_progress",
            model: input.modelId,
            output: [],
          },
        })}\n\n`,
      );
    }

    const ensureChatRoleSent = () => {
      if (sentRoleChunk || input.endpointKind !== "chat") return;
      sentRoleChunk = true;
      input.res.write(
        `data: ${JSON.stringify({
          id: responseId,
          object: "chat.completion.chunk",
          created: createdUnix,
          model: input.modelId,
          choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }],
        })}\n\n`,
      );
    };

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done || input.res.destroyed) break;
        if (!value || value.byteLength === 0) continue;
        for (const frame of decoder.push(value)) {
          if (frame.headers[":message-type"] === "exception") {
            const errPayload = frame.payload.toString("utf8");
            streamFailure = {
              type: frame.headers[":exception-type"] ?? "api_error",
              message: errPayload || "Amazon Bedrock ConverseStream exception.",
            };
            break;
          }
          const eventType = frame.headers[":event-type"];
          if (!eventType || frame.payload.byteLength === 0) continue;
          const payload = JSON.parse(frame.payload.toString("utf8")) as Record<
            string,
            unknown
          >;

          if (eventType === "messageStart") {
            ensureChatRoleSent();
            continue;
          }

          if (eventType === "contentBlockStart") {
            const blockIdx =
              typeof payload.contentBlockIndex === "number"
                ? payload.contentBlockIndex
                : 0;
            const startObj =
              payload.start && typeof payload.start === "object"
                ? (payload.start as Record<string, unknown>)
                : null;
            const toolUseStart =
              startObj?.toolUse && typeof startObj.toolUse === "object"
                ? (startObj.toolUse as Record<string, unknown>)
                : null;
            if (toolUseStart) {
              const id =
                typeof toolUseStart.toolUseId === "string"
                  ? toolUseStart.toolUseId
                  : `call_${randomUUID().slice(0, 12)}`;
              const name =
                typeof toolUseStart.name === "string" ? toolUseStart.name : "";
              const toolCallIndex = nextToolCallIndex++;
              const outputIndex = (replyText ? 1 : 0) + toolCallIndex;
              streamedToolCalls.set(blockIdx, {
                toolCallIndex,
                id,
                name,
                argumentsText: "",
                outputIndex,
              });
              if (input.endpointKind === "chat") {
                ensureChatRoleSent();
                input.res.write(
                  `data: ${JSON.stringify({
                    id: responseId,
                    object: "chat.completion.chunk",
                    created: createdUnix,
                    model: input.modelId,
                    choices: [
                      {
                        index: 0,
                        delta: {
                          tool_calls: [
                            {
                              index: toolCallIndex,
                              id,
                              type: "function",
                              function: { name, arguments: "" },
                            },
                          ],
                        },
                        finish_reason: null,
                      },
                    ],
                  })}\n\n`,
                );
              } else {
                input.res.write(
                  `event: response.output_item.added\ndata: ${JSON.stringify({
                    type: "response.output_item.added",
                    output_index: outputIndex,
                    item: {
                      type: "function_call",
                      id: `fc_${id}`,
                      call_id: id,
                      name,
                      arguments: "",
                      status: "in_progress",
                    },
                  })}\n\n`,
                );
              }
            }
            continue;
          }

          if (eventType === "contentBlockDelta") {
            const blockIdx =
              typeof payload.contentBlockIndex === "number"
                ? payload.contentBlockIndex
                : 0;
            const deltaObj =
              payload.delta && typeof payload.delta === "object"
                ? (payload.delta as Record<string, unknown>)
                : null;
            if (deltaObj && typeof deltaObj.text === "string" && deltaObj.text) {
              replyText += deltaObj.text;
              if (input.endpointKind === "chat") {
                ensureChatRoleSent();
                input.res.write(
                  `data: ${JSON.stringify({
                    id: responseId,
                    object: "chat.completion.chunk",
                    created: createdUnix,
                    model: input.modelId,
                    choices: [
                      {
                        index: 0,
                        delta: { content: deltaObj.text },
                        finish_reason: null,
                      },
                    ],
                  })}\n\n`,
                );
              } else {
                input.res.write(
                  `event: response.output_text.delta\ndata: ${JSON.stringify({
                    type: "response.output_text.delta",
                    delta: deltaObj.text,
                    item_id: messageItemId,
                    output_index: 0,
                    content_index: 0,
                  })}\n\n`,
                );
              }
            }
            const toolDelta =
              deltaObj?.toolUse && typeof deltaObj.toolUse === "object"
                ? (deltaObj.toolUse as Record<string, unknown>)
                : null;
            if (toolDelta && typeof toolDelta.input === "string") {
              const entry = streamedToolCalls.get(blockIdx);
              if (entry) {
                entry.argumentsText += toolDelta.input;
                if (input.endpointKind === "chat") {
                  input.res.write(
                    `data: ${JSON.stringify({
                      id: responseId,
                      object: "chat.completion.chunk",
                      created: createdUnix,
                      model: input.modelId,
                      choices: [
                        {
                          index: 0,
                          delta: {
                            tool_calls: [
                              {
                                index: entry.toolCallIndex,
                                function: { arguments: toolDelta.input },
                              },
                            ],
                          },
                          finish_reason: null,
                        },
                      ],
                    })}\n\n`,
                  );
                } else {
                  input.res.write(
                    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
                      type: "response.function_call_arguments.delta",
                      item_id: `fc_${entry.id}`,
                      output_index: entry.outputIndex,
                      delta: toolDelta.input,
                    })}\n\n`,
                  );
                }
              }
            }
            continue;
          }

          if (eventType === "messageStop") {
            sawMessageStop = true;
            if (typeof payload.stopReason === "string") {
              stopReason = payload.stopReason;
            }
            continue;
          }

          if (eventType === "metadata") {
            const usageObj =
              payload.usage && typeof payload.usage === "object"
                ? (payload.usage as Record<string, unknown>)
                : null;
            if (usageObj) {
              inputTokens =
                typeof usageObj.inputTokens === "number"
                  ? usageObj.inputTokens
                  : inputTokens;
              outputTokens =
                typeof usageObj.outputTokens === "number"
                  ? usageObj.outputTokens
                  : outputTokens;
              totalTokens =
                typeof usageObj.totalTokens === "number"
                  ? usageObj.totalTokens
                  : inputTokens + outputTokens;
            }
          }
        }
        if (streamFailure) break;
      }

      if (!input.res.destroyed) {
        if (streamFailure) {
          emitConverseStreamFailureOnce(
            streamFailure.type,
            streamFailure.message,
          );
        } else if (!sawMessageStop || decoder.hasBufferedBytes()) {
          emitConverseStreamFailureOnce(
            "stream_interrupted",
            "Amazon Bedrock ConverseStream ended before terminal messageStop event.",
          );
        } else {
          const orderedTools = [...streamedToolCalls.values()].sort(
            (a, b) => a.toolCallIndex - b.toolCallIndex,
          );
          if (input.endpointKind === "chat") {
            ensureChatRoleSent();
            const finishReason = mapBedrockStopReasonToChatFinishReason(
              stopReason,
              orderedTools.length > 0,
            );
            input.res.write(
              `data: ${JSON.stringify({
                id: responseId,
                object: "chat.completion.chunk",
                created: createdUnix,
                model: input.modelId,
                choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
                usage: {
                  prompt_tokens: inputTokens,
                  completion_tokens: outputTokens,
                  total_tokens: totalTokens || inputTokens + outputTokens,
                },
              })}\n\ndata: [DONE]\n\n`,
            );
          } else {
            const outputItems: Array<Record<string, unknown>> = [];
            if (replyText || orderedTools.length === 0) {
              outputItems.push({
                type: "message",
                id: messageItemId,
                status: "completed",
                role: "assistant",
                content: [{ type: "output_text", text: replyText, annotations: [] }],
              });
            }
            for (const tc of orderedTools) {
              const finalArgs = tc.argumentsText.trim() || "{}";
              input.res.write(
                `event: response.output_item.done\ndata: ${JSON.stringify({
                  type: "response.output_item.done",
                  output_index: outputItems.length,
                  item: {
                    type: "function_call",
                    id: `fc_${tc.id}`,
                    call_id: tc.id,
                    name: tc.name,
                    arguments: finalArgs,
                    status: "completed",
                  },
                })}\n\n`,
              );
              outputItems.push({
                type: "function_call",
                id: `fc_${tc.id}`,
                call_id: tc.id,
                name: tc.name,
                arguments: finalArgs,
                status: "completed",
              });
            }
            input.res.write(
              `event: response.completed\ndata: ${JSON.stringify({
                type: "response.completed",
                response: {
                  id: responseId,
                  object: "response",
                  created_at: createdUnix,
                  status: stopReason === "max_tokens" ? "incomplete" : "completed",
                  model: input.modelId,
                  output: outputItems,
                  usage: {
                    input_tokens: inputTokens,
                    output_tokens: outputTokens,
                    total_tokens: totalTokens || inputTokens + outputTokens,
                  },
                },
              })}\n\n`,
            );
          }
        }
      }
    } catch (err) {
      emitConverseStreamFailureOnce(
        "stream_interrupted",
        err instanceof Error && err.message
          ? err.message
          : "Amazon Bedrock ConverseStream terminated unexpectedly.",
      );
    } finally {
      input.res.off("close", onClose);
      await reader.cancel().catch(() => {});
      if (!input.res.writableEnded) input.res.end();
    }
    return;
  }

  input.res.off("close", onClose);
  const converseOut = (await upstreamRes.json()) as {
    output?: {
      message?: {
        content?: Array<{
          text?: string;
          toolUse?: {
            toolUseId?: string;
            name?: string;
            input?: Record<string, unknown>;
          };
        }>;
      };
    };
    stopReason?: string;
    usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  };

  const contentBlocks = converseOut.output?.message?.content ?? [];
  const replyText = contentBlocks
    .map((c) => (typeof c.text === "string" ? c.text : ""))
    .join("");
  const toolUses = contentBlocks
    .filter((c) => c.toolUse && typeof c.toolUse.name === "string")
    .map((c) => ({
      id:
        typeof c.toolUse!.toolUseId === "string" && c.toolUse!.toolUseId
          ? c.toolUse!.toolUseId
          : `call_${randomUUID().slice(0, 12)}`,
      name: c.toolUse!.name!,
      argumentsJson: JSON.stringify(c.toolUse!.input ?? {}),
    }));

  const inputTokens = converseOut.usage?.inputTokens ?? 0;
  const outputTokens = converseOut.usage?.outputTokens ?? 0;
  const totalTokens = converseOut.usage?.totalTokens ?? inputTokens + outputTokens;

  if (input.endpointKind === "responses") {
    const outputItems: Array<Record<string, unknown>> = [];
    if (replyText || toolUses.length === 0) {
      outputItems.push({
        type: "message",
        id: `msg_${randomUUID().replace(/-/g, "")}`,
        status: "completed",
        role: "assistant",
        content: [{ type: "output_text", text: replyText, annotations: [] }],
      });
    }
    for (const tu of toolUses) {
      outputItems.push({
        type: "function_call",
        id: `fc_${tu.id}`,
        call_id: tu.id,
        name: tu.name,
        arguments: tu.argumentsJson,
        status: "completed",
      });
    }
    const responseObj = {
      id: responseId,
      object: "response",
      created_at: createdUnix,
      status: converseOut.stopReason === "max_tokens" ? "incomplete" : "completed",
      model: input.modelId,
      output: outputItems,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
        total_tokens: totalTokens,
      },
    };
    const payload = JSON.stringify(responseObj);
    input.res.writeHead(200, {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "Content-Length": Buffer.byteLength(payload),
    });
    input.res.end(payload);
    return;
  }

  const finishReason = mapBedrockStopReasonToChatFinishReason(
    converseOut.stopReason,
    toolUses.length > 0,
  );
  const assistantMessage: Record<string, unknown> = {
    role: "assistant",
    content: toolUses.length > 0 && !replyText ? null : replyText,
    ...(toolUses.length > 0
      ? {
          tool_calls: toolUses.map((tu) => ({
            id: tu.id,
            type: "function",
            function: {
              name: tu.name,
              arguments: tu.argumentsJson,
            },
          })),
        }
      : {}),
  };
  const chatPayload = JSON.stringify({
    id: responseId,
    object: "chat.completion",
    created: createdUnix,
    model: input.modelId,
    choices: [
      {
        index: 0,
        message: assistantMessage,
        finish_reason: finishReason,
      },
    ],
    usage: {
      prompt_tokens: inputTokens,
      completion_tokens: outputTokens,
      total_tokens: totalTokens,
    },
  });
  input.res.writeHead(200, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(chatPayload),
  });
  input.res.end(chatPayload);
}

/**
 * Starts a local loopback or multi-replica stateless remote AWS Bedrock SigV4
 * inference proxy for `aws-agentcore` AI connections.
 */
export async function startAwsBedrockInferenceProxy(
  input: StartAwsBedrockInferenceProxyInput,
): Promise<StartedAwsBedrockInferenceProxy> {
  await input.credentialCache.getCredentials(input.credentialRequest, {
    minRemainingMs: DEFAULT_AWS_STS_LAUNCH_MIN_REMAINING_MS,
  });

  if (input.isRemoteTarget) {
    const publicBase = input.publicServerBaseUrl?.trim().replace(/\/+$/, "");
    if (!publicBase) {
      throw new Error(
        "Remote AWS Bedrock inference proxy requires PAPERCLIP_PUBLIC_URL or PAPERCLIP_API_URL",
      );
    }
    const binding = input.remoteBinding;
    if (!binding || (!binding.runId && !binding.probeLeaseId)) {
      throw new Error(
        "Remote AWS Bedrock inference proxy requires an active runId or probeLeaseId binding",
      );
    }
    const proxyId = randomUUID();
    const ttlSeconds =
      binding.ttlSeconds ??
      (binding.runId
        ? DEFAULT_REMOTE_PROXY_TTL_SECONDS
        : DEFAULT_REMOTE_PROBE_PROXY_TTL_SECONDS);
    const claims: AwsBedrockProxyTokenClaims = {
      v: 1,
      proxyId,
      companyId: input.credentialRequest.companyId,
      connectionId: input.credentialRequest.connectionId,
      grantId: binding.grantId,
      secretId: binding.secretId,
      secretEpoch: binding.secretEpoch,
      pathPrefix: input.pathPrefix,
      ...(binding.runId ? { runId: binding.runId } : {}),
      ...(binding.probeLeaseId ? { probeLeaseId: binding.probeLeaseId } : {}),
      ...(binding.targetLeaseId ? { targetLeaseId: binding.targetLeaseId } : {}),
      exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    };
    const proxyToken = signAwsBedrockProxyClaims(claims);
    return {
      baseUrl: `${publicBase}/api/mcp/aws-bedrock-inference/${proxyId}${input.pathPrefix}`,
      apiKey: proxyToken,
      release: async () => {
        revokeAwsProxyIdLocally(proxyId);
      },
    };
  }

  const proxyId = randomUUID();
  const proxyToken = `pcaws_local_${randomBytes(24).toString("hex")}`;
  const session: LocalAwsProxySession = {
    proxyId,
    proxyToken,
    pathPrefix: input.pathPrefix,
    region: input.region,
    bedrockRuntimeOrigin: input.bedrockRuntimeOrigin,
    credentialCache: input.credentialCache,
    credentialRequest: input.credentialRequest,
    discoveredModels: input.discoveredModels ?? [],
    upstreamFetch: input.upstreamFetch ?? globalThis.fetch,
    verifyAccess: input.verifyAccess,
    revoked: false,
  };

  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    handleLocalAwsProxyRequest(session, req, res).catch(() => {
      if (!res.headersSent && !res.writableEnded) {
        writeJsonProxyError(
          res,
          500,
          "Internal AWS Bedrock inference proxy error.",
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.unref();

  const address = server.address();
  if (!address || typeof address === "string") {
    server.close();
    throw new Error("Failed binding local AWS Bedrock inference proxy port.");
  }

  let closed = false;
  return {
    baseUrl: `http://127.0.0.1:${address.port}${input.pathPrefix}`,
    apiKey: proxyToken,
    release: async () => {
      session.revoked = true;
      if (closed) return;
      closed = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

async function handleLocalAwsProxyRequest(
  session: LocalAwsProxySession,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  if (session.revoked) {
    writeJsonProxyError(res, 401, "AWS Bedrock inference proxy session closed.");
    return;
  }
  const supplied = extractCallerProxyCredential(req);
  if (!supplied || !safeTokenEquals(session.proxyToken, supplied)) {
    writeJsonProxyError(
      res,
      401,
      "Unauthorized Paperclip AWS Bedrock inference proxy credential.",
      "authentication_error",
    );
    return;
  }
  const rawUrl = req.url ?? "/";
  const qIndex = rawUrl.indexOf("?");
  const rawPathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const querySuffix = qIndex >= 0 ? rawUrl.slice(qIndex) : "";
  if (hasForbiddenRawPathEncoding(rawPathname)) {
    writeJsonProxyError(res, 400, "Invalid Bedrock inference request path.");
    return;
  }
  if (
    rawPathname !== session.pathPrefix &&
    !rawPathname.startsWith(`${session.pathPrefix}/`)
  ) {
    writeJsonProxyError(res, 404, "Bedrock inference proxy route not found.");
    return;
  }
  const relSubpath = rawPathname.slice(session.pathPrefix.length);

  let activeCredentialRequest = session.credentialRequest;
  if (session.verifyAccess) {
    try {
      const refreshedRequest = await session.verifyAccess();
      if (refreshedRequest) {
        activeCredentialRequest = refreshedRequest;
      }
    } catch {
      writeJsonProxyError(
        res,
        401,
        "AWS Bedrock & AgentCore connection access is no longer authorized.",
        "authentication_error",
      );
      return;
    }
  }

  await streamAuthenticatedAwsBedrockProxyRequest({
    credentialCache: session.credentialCache,
    credentialRequest: activeCredentialRequest,
    region: session.region,
    bedrockRuntimeOrigin: session.bedrockRuntimeOrigin,
    pathPrefix: session.pathPrefix,
    relativeSubpath: relSubpath,
    querySuffix,
    discoveredModels: session.discoveredModels,
    upstreamFetch: session.upstreamFetch,
    req,
    res,
  });
}
