import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { Readable } from "node:stream";
import { resolvePaperclipInstanceId } from "../../home-paths.js";
import { logger } from "../../middleware/logger.js";

export const FOUNDRY_AGENT_TOKEN_SCOPE = "https://ai.azure.com/.default";
export const FOUNDRY_INFERENCE_TOKEN_SCOPE =
  "https://cognitiveservices.azure.com/.default";
export const FOUNDRY_STORAGE_TOKEN_SCOPE =
  "https://storage.azure.com/.default";

export const DEFAULT_ENTRA_REFRESH_WINDOW_MS = 5 * 60 * 1000;
export const DEFAULT_ENTRA_HARD_EXPIRY_BUFFER_MS = 30 * 1000;
export const DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS = 15 * 60 * 1000;
export const DEFAULT_ENTRA_PROXY_REQUEST_MIN_REMAINING_MS = 2 * 60 * 1000;
const DEFAULT_ENTRA_TOKEN_TIMEOUT_MS = 15_000;
const MAX_ENTRA_ERROR_BODY_BYTES = 4 * 1024;
const MAX_CACHE_ENTRIES = 1024;

const ENTRA_TENANT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENTRA_SCOPE_PATTERN = /^https:\/\/[a-z0-9.-]+\/[^\s]{1,200}$/i;

export interface EntraTokenRequest {
  companyId: string;
  connectionId: string;
  secretRevisionOrHash?: string;
  tenantId: string;
  clientId: string;
  clientSecret: string;
  scope?: string;
}

export interface CachedEntraToken {
  accessToken: string;
  expiresAtMs: number;
  acquiredAtMs: number;
  ttlMs: number;
}

export interface GetEntraTokenOptions {
  /** Minimum remaining lifetime (ms) before synchronous refresh (capped at half TTL). */
  minRemainingMs?: number;
}

export interface EntraTokenCacheOptions {
  fetch?: typeof fetch;
  now?: () => number;
  refreshWindowMs?: number;
  hardExpiryBufferMs?: number;
  timeoutMs?: number;
  /** Test-only override for Entra authority origin (never set from user input). */
  entraAuthorityOriginForTest?: string;
}

export class EntraTokenError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, options: { status?: number; code: string }) {
    super(message);
    this.name = "EntraTokenError";
    this.status = options.status;
    this.code = options.code;
  }
}

export function hashSecretForTokenCache(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("hex").slice(0, 16);
}

async function readBoundedText(
  response: Response,
  limit = MAX_ENTRA_ERROR_BODY_BYTES,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
}

function sanitizeEntraError(
  status: number,
  rawBody: string,
  secretsToMask: readonly string[],
): string {
  let code = "";
  let description = "";
  try {
    const parsed = JSON.parse(rawBody) as {
      error?: unknown;
      error_description?: unknown;
    };
    if (typeof parsed.error === "string") code = parsed.error.trim();
    if (typeof parsed.error_description === "string") {
      description = parsed.error_description.split(/\r?\n/)[0]?.trim() ?? "";
    }
  } catch {
    // Non-JSON upstream error body; omit raw HTML/text.
  }
  let message = code
    ? `Microsoft Entra token exchange failed (${status}, ${code})${description ? `: ${description.slice(0, 200)}` : ""}.`
    : `Microsoft Entra token exchange failed with HTTP ${status}.`;
  for (const secret of secretsToMask) {
    if (secret && secret.length >= 4 && message.includes(secret)) {
      message = message.replaceAll(secret, "[REDACTED]");
    }
  }
  return message;
}

/**
 * Sleep-aware in-memory Entra ID client-credentials token cache.
 *
 * Zero `setInterval` loops: warm tokens are returned synchronously (0ms) and
 * tokens inside the proactive refresh window (default 5 min before expiry)
 * trigger a single deduplicated fire-and-forget async refresh while returning
 * the still-valid token immediately.
 */
export class EntraTokenCache {
  private readonly cache = new Map<string, CachedEntraToken>();
  private readonly inFlight = new Map<string, Promise<CachedEntraToken>>();
  private readonly customFetch?: typeof fetch;
  private readonly now: () => number;
  private readonly refreshWindowMs: number;
  private readonly hardExpiryBufferMs: number;
  private readonly timeoutMs: number;
  private readonly authorityOrigin: string;

  constructor(options: EntraTokenCacheOptions = {}) {
    this.customFetch = options.fetch;
    this.now = options.now ?? Date.now;
    this.refreshWindowMs =
      options.refreshWindowMs ?? DEFAULT_ENTRA_REFRESH_WINDOW_MS;
    this.hardExpiryBufferMs =
      options.hardExpiryBufferMs ?? DEFAULT_ENTRA_HARD_EXPIRY_BUFFER_MS;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ENTRA_TOKEN_TIMEOUT_MS;
    this.authorityOrigin = (
      options.entraAuthorityOriginForTest ?? "https://login.microsoftonline.com"
    ).replace(/\/+$/, "");
  }

  private buildCacheKey(req: EntraTokenRequest, scope: string): string {
    const secretHash = hashSecretForTokenCache(req.clientSecret);
    const revision = req.secretRevisionOrHash?.trim();
    return revision
      ? `${req.companyId}:${req.connectionId}:${revision}:${secretHash}:${scope}`
      : `${req.companyId}:${req.connectionId}:${secretHash}:${scope}`;
  }

  async getTokenEntry(
    req: EntraTokenRequest,
    options?: GetEntraTokenOptions,
  ): Promise<CachedEntraToken> {
    const scope = req.scope?.trim() || FOUNDRY_AGENT_TOKEN_SCOPE;
    if (!ENTRA_TENANT_PATTERN.test(req.tenantId.trim())) {
      throw new EntraTokenError("Tenant ID must be a valid Entra tenant UUID.", {
        code: "invalid_tenant_id",
      });
    }
    if (!ENTRA_SCOPE_PATTERN.test(scope)) {
      throw new EntraTokenError("Invalid Entra token scope.", {
        code: "invalid_scope",
      });
    }
    if (!req.clientId.trim() || !req.clientSecret.trim()) {
      throw new EntraTokenError(
        "Entra Service Principal credentials are incomplete.",
        { code: "missing_credentials" },
      );
    }

    const key = this.buildCacheKey(req, scope);
    const nowMs = this.now();
    const cached = this.cache.get(key);

    if (cached) {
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
          this.triggerBackgroundRefresh(key, req, scope);
        }
        return cached;
      }
    }

    return await this.fetchDeduplicated(key, req, scope);
  }

  async getAccessToken(
    req: EntraTokenRequest,
    options?: GetEntraTokenOptions,
  ): Promise<string> {
    const entry = await this.getTokenEntry(req, options);
    return entry.accessToken;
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
    req: EntraTokenRequest,
    scope: string,
  ): void {
    if (this.inFlight.has(key)) return;
    void this.fetchDeduplicated(key, req, scope).catch((err: unknown) => {
      logger.warn(
        {
          companyId: req.companyId,
          connectionId: req.connectionId,
          scope,
          err: err instanceof Error ? err.message : String(err),
        },
        "Proactive background Microsoft Entra token refresh failed; keeping valid cached token until expiry",
      );
    });
  }

  private fetchDeduplicated(
    key: string,
    req: EntraTokenRequest,
    scope: string,
  ): Promise<CachedEntraToken> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = this.exchangeClientCredentials(req, scope)
      .then((token) => {
        if (this.cache.size >= MAX_CACHE_ENTRIES && !this.cache.has(key)) {
          const oldestKey = this.cache.keys().next().value;
          if (oldestKey !== undefined) this.cache.delete(oldestKey);
        }
        this.cache.set(key, token);
        return token;
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) {
          this.inFlight.delete(key);
        }
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  private async exchangeClientCredentials(
    req: EntraTokenRequest,
    scope: string,
  ): Promise<CachedEntraToken> {
    const tokenUrl = `${this.authorityOrigin}/${encodeURIComponent(req.tenantId.trim())}/oauth2/v2.0/token`;
    const body = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: req.clientId.trim(),
      client_secret: req.clientSecret,
      scope,
    });

    let response: Response;
    try {
      const fetchFn = this.customFetch ?? globalThis.fetch;
      response = await fetchFn(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: body.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new EntraTokenError(
        timedOut
          ? "Timed out contacting Microsoft Entra ID for token exchange."
          : "Could not reach Microsoft Entra ID for token exchange.",
        { code: timedOut ? "entra_timeout" : "entra_network_error" },
      );
    }

    if (!response.ok) {
      const rawError = await readBoundedText(response);
      throw new EntraTokenError(
        sanitizeEntraError(response.status, rawError, [req.clientSecret]),
        {
          status: response.status,
          code:
            response.status === 400 ||
            response.status === 401 ||
            response.status === 403
              ? "entra_auth_rejected"
              : "entra_exchange_failed",
        },
      );
    }

    let payload: { access_token?: unknown; expires_in?: unknown };
    try {
      payload = (await response.json()) as {
        access_token?: unknown;
        expires_in?: unknown;
      };
    } catch {
      throw new EntraTokenError(
        "Microsoft Entra ID returned a malformed token response.",
        { status: response.status, code: "entra_invalid_response" },
      );
    }

    const accessToken =
      typeof payload.access_token === "string" ? payload.access_token.trim() : "";
    if (!accessToken) {
      throw new EntraTokenError(
        "Microsoft Entra ID response did not contain an access_token.",
        { status: response.status, code: "entra_missing_access_token" },
      );
    }

    const rawExpiresIn =
      typeof payload.expires_in === "number"
        ? payload.expires_in
        : typeof payload.expires_in === "string"
          ? Number(payload.expires_in)
          : 3600;
    const expiresInSec =
      Number.isFinite(rawExpiresIn) && rawExpiresIn > 0
        ? Math.min(rawExpiresIn, 86_400)
        : 3600;
    const acquiredAtMs = this.now();
    const ttlMs = expiresInSec * 1000;

    return {
      accessToken,
      acquiredAtMs,
      expiresAtMs: acquiredAtMs + ttlMs,
      ttlMs,
    };
  }
}

export const defaultEntraTokenCache = new EntraTokenCache();

const STRIPPED_PROXY_REQ_HEADERS = new Set([
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "authorization",
  "api-key",
  "x-api-key",
  "cookie",
]);

const STRIPPED_PROXY_RES_HEADERS = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-encoding",
  "content-length",
]);

interface FoundryInferenceProxySession {
  proxyId: string;
  proxyToken: string;
  pathPrefix: "/openai/v1" | "/anthropic";
  upstreamBaseUrl: string;
  upstreamOrigin: string;
  tokenCache: EntraTokenCache;
  tokenRequest: EntraTokenRequest;
  upstreamFetch: typeof fetch;
  revoked: boolean;
}

export interface RemoteFoundryProxyBinding {
  grantId: string;
  secretId: string | null;
  secretEpoch: number | null;
  runId?: string | null;
  probeLeaseId?: string | null;
  targetLeaseId?: string | null;
  ttlSeconds?: number;
}

export interface FoundryInferenceProxyTokenClaims {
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

export interface StartedFoundryEntraInferenceProxy {
  baseUrl: string;
  apiKey: string;
  release: () => Promise<void>;
}

export interface StartFoundryEntraInferenceProxyInput {
  tokenCache: EntraTokenCache;
  tokenRequest: EntraTokenRequest;
  upstreamBaseUrl: string;
  pathPrefix: "/openai/v1" | "/anthropic";
  isRemoteTarget?: boolean;
  publicServerBaseUrl?: string | null;
  remoteBinding?: RemoteFoundryProxyBinding;
  upstreamFetch?: typeof fetch;
}

const PROXY_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FOUNDRY_PROXY_SIGNING_DOMAIN = "paperclip.foundry-inference-proxy.v1";
const FOUNDRY_PROXY_TOKEN_PREFIX = "pcfoundry_v1";
const DEFAULT_REMOTE_PROXY_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_REMOTE_PROBE_PROXY_TTL_SECONDS = 5 * 60;
const MAX_LOCAL_REVOKED_PROXIES = 4096;
const EPHEMERAL_PROXY_TEST_SECRET = randomBytes(32).toString("hex");
const REVOKED_FOUNDRY_PROXY_IDS = new Set<string>();

function resolveFoundryProxyMasterSecret(): string | null {
  const configured = process.env.PAPERCLIP_AGENT_JWT_SECRET?.trim() || process.env.BETTER_AUTH_SECRET?.trim();
  if (configured) return configured;
  return process.env.NODE_ENV === "test" || process.env.VITEST ? EPHEMERAL_PROXY_TEST_SECRET : null;
}

function deriveFoundryProxySigningKey(masterSecret: string, companyId: string, instanceId: string): Buffer {
  return createHmac("sha256", masterSecret).update(`${FOUNDRY_PROXY_SIGNING_DOMAIN}:${instanceId}:${companyId}`).digest();
}

function signFoundryProxyClaims(
  claims: FoundryInferenceProxyTokenClaims,
): string {
  const masterSecret = resolveFoundryProxyMasterSecret();
  if (!masterSecret) {
    throw new Error(
      "Remote Foundry Entra inference proxy requires PAPERCLIP_AGENT_JWT_SECRET or BETTER_AUTH_SECRET",
    );
  }
  const payloadB64 = Buffer.from(JSON.stringify(claims), "utf8").toString(
    "base64url",
  );
  const signingKey = deriveFoundryProxySigningKey(
    masterSecret,
    claims.companyId,
    resolvePaperclipInstanceId(),
  );
  const sigB64 = createHmac("sha256", signingKey)
    .update(payloadB64, "utf8")
    .digest("base64url");
  return `${FOUNDRY_PROXY_TOKEN_PREFIX}.${payloadB64}.${sigB64}`;
}

export function verifyFoundryProxyClaims(
  expectedProxyId: string | undefined,
  rawToken: string | null,
  nowMs: number,
): FoundryInferenceProxyTokenClaims | null {
  if (
    !expectedProxyId ||
    !PROXY_UUID_RE.test(expectedProxyId) ||
    !rawToken ||
    REVOKED_FOUNDRY_PROXY_IDS.has(expectedProxyId)
  ) {
    return null;
  }
  const masterSecret = resolveFoundryProxyMasterSecret();
  if (!masterSecret) return null;
  const parts = rawToken.split(".");
  if (parts.length !== 3 || parts[0] !== FOUNDRY_PROXY_TOKEN_PREFIX) {
    return null;
  }
  const [, payloadB64, sigB64] = parts as [string, string, string];
  if (!payloadB64 || !sigB64) return null;

  let parsed: Partial<FoundryInferenceProxyTokenClaims>;
  try {
    parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Partial<FoundryInferenceProxyTokenClaims>;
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

  const signingKey = deriveFoundryProxySigningKey(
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
  return parsed as FoundryInferenceProxyTokenClaims;
}

function revokeFoundryProxyIdLocally(proxyId: string): void {
  if (REVOKED_FOUNDRY_PROXY_IDS.has(proxyId)) return;
  if (REVOKED_FOUNDRY_PROXY_IDS.size >= MAX_LOCAL_REVOKED_PROXIES) {
    const oldest = REVOKED_FOUNDRY_PROXY_IDS.values().next().value;
    if (oldest !== undefined) REVOKED_FOUNDRY_PROXY_IDS.delete(oldest);
  }
  REVOKED_FOUNDRY_PROXY_IDS.add(proxyId);
}

export function clearRevokedFoundryProxyIdsForTest(): void {
  REVOKED_FOUNDRY_PROXY_IDS.clear();
}

export function hasForbiddenRawPathEncoding(rawPathname: string): boolean {
  if (rawPathname.includes("\\")) return true;
  if (/[\x00-\x1f\x7f]/.test(rawPathname)) return true;
  // Block percent-encoded dots, slashes, backslashes, and NUL bytes so upstream
  // URL normalization can never escape the allowed `/openai/v1` or `/anthropic` base path.
  if (/%2e|%2f|%5c|%00/i.test(rawPathname)) return true;
  return false;
}

export function resolveValidatedUpstreamTargetUrl(
  upstreamBaseUrl: string,
  upstreamOrigin: string,
  rawFullPathname: string,
  relativeSubpath: string,
  querySuffix: string,
): URL | null {
  if (
    hasForbiddenRawPathEncoding(rawFullPathname) ||
    hasForbiddenRawPathEncoding(relativeSubpath)
  ) {
    return null;
  }
  const cleanRel = relativeSubpath.replace(/^\/+/, "");
  const encodedSegments: string[] = [];
  if (cleanRel.length > 0) {
    for (const seg of cleanRel.split("/")) {
      if (!seg || seg === "." || seg === "..") return null;
      let decoded: string;
      try {
        decoded = decodeURIComponent(seg);
      } catch {
        return null;
      }
      if (
        !decoded ||
        decoded === "." ||
        decoded === ".." ||
        decoded.includes("/") ||
        decoded.includes("\\") ||
        /[\x00-\x1f\x7f]/.test(decoded)
      ) {
        return null;
      }
      encodedSegments.push(seg);
    }
  }
  const normalizedBase = upstreamBaseUrl.replace(/\/+$/, "");
  const parsedBase = new URL(normalizedBase);
  const basePathname = parsedBase.pathname.replace(/\/+$/, "");
  let targetUrl: URL;
  try {
    targetUrl = new URL(
      `${normalizedBase}${encodedSegments.length > 0 ? `/${encodedSegments.join("/")}` : ""}${querySuffix}`,
    );
  } catch {
    return null;
  }
  if (targetUrl.origin !== upstreamOrigin) return null;
  if (
    targetUrl.pathname !== basePathname &&
    !targetUrl.pathname.startsWith(`${basePathname}/`)
  ) {
    return null;
  }
  return targetUrl;
}

function safeTokenEquals(expected: string, candidate: string): boolean {
  const left = Buffer.from(expected, "utf8");
  const right = Buffer.from(candidate, "utf8");
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function extractCallerProxyCredential(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]?.trim()) return match[1].trim();
  }
  for (const headerName of ["api-key", "x-api-key"] as const) {
    const val = req.headers[headerName];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return null;
}

export function writeJsonProxyError(
  res: ServerResponse,
  status: number,
  message: string,
  type = "api_error",
): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const payload = JSON.stringify({ error: { message, type } });
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

export async function streamAuthenticatedFoundryProxyRequest(input: {
  tokenCache: EntraTokenCache;
  tokenRequest: EntraTokenRequest;
  upstreamFetch: typeof fetch;
  targetUrl: URL;
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown; originalUrl?: string };
  res: ServerResponse;
}): Promise<void> {
  const { tokenCache, tokenRequest, upstreamFetch, targetUrl, req, res } = input;
  let entraToken: string;
  try {
    entraToken = await tokenCache.getAccessToken(tokenRequest, {
      minRemainingMs: DEFAULT_ENTRA_PROXY_REQUEST_MIN_REMAINING_MS,
    });
  } catch (error) {
    writeJsonProxyError(
      res,
      502,
      error instanceof EntraTokenError
        ? error.message
        : "Failed refreshing Microsoft Entra access token for Foundry inference.",
    );
    return;
  }

  const forwardHeaders: Record<string, string> = {
    Authorization: `Bearer ${entraToken}`,
  };
  for (const [name, rawVal] of Object.entries(req.headers)) {
    if (!rawVal || STRIPPED_PROXY_REQ_HEADERS.has(name.toLowerCase())) continue;
    forwardHeaders[name] = Array.isArray(rawVal) ? rawVal.join(", ") : rawVal;
  }

  const method = (req.method ?? "POST").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD";
  let bodyInit: BodyInit | undefined;
  let needsDuplex = false;
  if (hasBody) {
    if (Buffer.isBuffer(req.rawBody)) {
      bodyInit = new Uint8Array(req.rawBody);
    } else if (Buffer.isBuffer(req.body)) {
      bodyInit = new Uint8Array(req.body);
    } else if (typeof req.body === "string") {
      bodyInit = req.body;
    } else if (req.body !== undefined) {
      bodyInit = JSON.stringify(req.body);
    } else {
      bodyInit = Readable.toWeb(req) as unknown as BodyInit;
      needsDuplex = true;
    }
  }

  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.on("close", onClose);

  let upstreamRes: Response;
  try {
    upstreamRes = await upstreamFetch(targetUrl.toString(), {
      method,
      headers: forwardHeaders,
      ...(bodyInit !== undefined ? { body: bodyInit } : {}),
      ...(needsDuplex ? { duplex: "half" } : {}),
      redirect: "error",
      signal: abortController.signal,
    } as RequestInit);
  } catch {
    res.off("close", onClose);
    if (!abortController.signal.aborted) {
      writeJsonProxyError(res, 502, "Failed reaching Microsoft Foundry inference endpoint.");
    }
    return;
  }

  const outHeaders: Record<string, string> = { "Cache-Control": "no-store" };
  upstreamRes.headers.forEach((val, key) => {
    if (!STRIPPED_PROXY_RES_HEADERS.has(key.toLowerCase())) {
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

async function forwardLocalFoundryProxySession(
  session: FoundryInferenceProxySession,
  req: IncomingMessage & { rawBody?: Buffer; body?: unknown; originalUrl?: string },
  res: ServerResponse,
  rawFullPathname: string,
  relativeSubpath: string,
  querySuffix: string,
): Promise<void> {
  const supplied = extractCallerProxyCredential(req);
  if (session.revoked || !supplied || !safeTokenEquals(session.proxyToken, supplied)) {
    writeJsonProxyError(
      res,
      401,
      "Unauthorized or expired Paperclip Foundry inference proxy credential.",
      "authentication_error",
    );
    return;
  }
  const targetUrl = resolveValidatedUpstreamTargetUrl(
    session.upstreamBaseUrl,
    session.upstreamOrigin,
    rawFullPathname,
    relativeSubpath,
    querySuffix,
  );
  if (!targetUrl) {
    writeJsonProxyError(res, 400, "Invalid Foundry inference request path.");
    return;
  }
  await streamAuthenticatedFoundryProxyRequest({
    tokenCache: session.tokenCache,
    tokenRequest: session.tokenRequest,
    upstreamFetch: session.upstreamFetch,
    targetUrl,
    req,
    res,
  });
}

export async function startFoundryEntraInferenceProxy(
  input: StartFoundryEntraInferenceProxyInput,
): Promise<StartedFoundryEntraInferenceProxy> {
  const normalizedPublicBase =
    input.publicServerBaseUrl?.trim().replace(/\/+$/, "") || null;
  if (input.isRemoteTarget && !normalizedPublicBase) {
    throw new Error(
      "Remote execution with Microsoft Foundry Entra Service Principal requires PAPERCLIP_PUBLIC_URL or PAPERCLIP_API_URL so Paperclip can renew short-lived Entra tokens during runs.",
    );
  }

  // Pre-warm with >= 15m remaining lifetime so invalid credentials fail fast at
  // launch and warm cache hits take 0ms.
  await input.tokenCache.getTokenEntry(input.tokenRequest, {
    minRemainingMs: DEFAULT_ENTRA_LAUNCH_MIN_REMAINING_MS,
  });

  const parsedUpstream = new URL(input.upstreamBaseUrl);
  const proxyId = randomUUID();

  if (input.isRemoteTarget && normalizedPublicBase) {
    if (!input.remoteBinding) {
      throw new Error(
        "Remote Foundry Entra inference proxy requires connection grant binding metadata.",
      );
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const defaultTtl = input.remoteBinding.runId
      ? DEFAULT_REMOTE_PROXY_TTL_SECONDS
      : DEFAULT_REMOTE_PROBE_PROXY_TTL_SECONDS;
    const ttlSec = input.remoteBinding.ttlSeconds ?? defaultTtl;
    const signedToken = signFoundryProxyClaims({
      v: 1,
      proxyId,
      companyId: input.tokenRequest.companyId,
      connectionId: input.tokenRequest.connectionId,
      grantId: input.remoteBinding.grantId,
      secretId: input.remoteBinding.secretId,
      secretEpoch: input.remoteBinding.secretEpoch,
      pathPrefix: input.pathPrefix,
      ...(input.remoteBinding.runId ? { runId: input.remoteBinding.runId } : {}),
      ...(input.remoteBinding.probeLeaseId
        ? { probeLeaseId: input.remoteBinding.probeLeaseId }
        : {}),
      ...(input.remoteBinding.targetLeaseId
        ? { targetLeaseId: input.remoteBinding.targetLeaseId }
        : {}),
      exp: nowSec + ttlSec,
    });
    return {
      baseUrl: `${normalizedPublicBase}/api/mcp/foundry-inference/${proxyId}${input.pathPrefix}`,
      apiKey: signedToken,
      release: async () => {
        revokeFoundryProxyIdLocally(proxyId);
      },
    };
  }

  const proxyToken = `pcfoundry_${randomBytes(32).toString("base64url")}`;
  const session: FoundryInferenceProxySession = {
    proxyId,
    proxyToken,
    pathPrefix: input.pathPrefix,
    upstreamBaseUrl: input.upstreamBaseUrl.replace(/\/+$/, ""),
    upstreamOrigin: parsedUpstream.origin,
    tokenCache: input.tokenCache,
    tokenRequest: input.tokenRequest,
    upstreamFetch: input.upstreamFetch ?? globalThis.fetch,
    revoked: false,
  };

  const sockets = new Set<Socket>();
  const server = createServer((req, res) => {
    const rawUrl = req.url ?? "/";
    const qIndex = rawUrl.indexOf("?");
    const pathname = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
    const querySuffix = qIndex >= 0 ? rawUrl.slice(qIndex) : "";
    if (hasForbiddenRawPathEncoding(pathname)) {
      writeJsonProxyError(res, 400, "Invalid Foundry inference request path.");
      return;
    }
    if (
      pathname !== session.pathPrefix &&
      !pathname.startsWith(`${session.pathPrefix}/`)
    ) {
      writeJsonProxyError(res, 404, "Foundry inference proxy route not found.");
      return;
    }
    const relSubpath = pathname.slice(session.pathPrefix.length);
    void forwardLocalFoundryProxySession(
      session,
      req,
      res,
      pathname,
      relSubpath,
      querySuffix,
    );
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });

  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind local Foundry Entra inference proxy"));
        return;
      }
      resolve(addr.port);
    });
  });
  server.unref();

  let released = false;
  return {
    baseUrl: `http://127.0.0.1:${port}${input.pathPrefix}`,
    apiKey: proxyToken,
    release: async () => {
      if (released) return;
      released = true;
      session.revoked = true;
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}
