import {
  awsAgentCoreConnectionConfigSchema,
  awsAgentCoreDiscoveredModelSchema,
  awsAgentCoreDiscoveredRuntimeSchema,
  buildAwsAgentCoreConsoleUrl,
  extractAwsAccountIdFromRoleArn,
  parseAwsAgentCoreRuntimeArn,
  resolveAwsAgentCoreRegionEndpoints,
  type AwsAgentCoreConnectionConfig,
  type AwsAgentCoreDiscoveredModel,
  type AwsAgentCoreDiscoveredRuntime,
  type AwsAgentCorePreflightResult,
  type AwsAgentCoreProtocol,
  type AwsAgentCoreRegionEndpoints,
} from "@paperclipai/shared";
import { signAwsSigV4Request, type AwsSigV4Credentials } from "./sigv4.js";
import {
  AwsStsCredentialCache,
  AwsStsCredentialError,
  defaultAwsStsCredentialCache,
  hashAwsCredentialForCache,
  type AwsStsCredentialRequest,
  type CachedAwsStsCredentials,
  type GetAwsStsCredentialsOptions,
} from "./sts-credential-cache.js";

const DEFAULT_AWS_CLIENT_TIMEOUT_MS = 15_000;
const MAX_DISCOVERY_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4 * 1024;
const MAX_MODELS = 200;
const MAX_RUNTIMES = 200;
const MAX_DISCOVERY_PAGES = 10;

export class AwsAgentCoreClientError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, options: { status?: number; code: string }) {
    super(message);
    this.name = "AwsAgentCoreClientError";
    this.status = options.status;
    this.code = options.code;
  }
}

export interface AwsAgentCoreClientIdentity {
  companyId?: string;
  connectionId?: string;
  connectionName?: string;
  secretRevisionOrHash?: string;
  expectedIssuer?: string | null;
  allowUnsavedPreflight?: boolean;
  signConnectionToken?: AwsStsCredentialRequest["signConnectionToken"];
}

export interface AwsAgentCoreClientOptions {
  fetch?: typeof fetch;
  credentialCache?: AwsStsCredentialCache;
  timeoutMs?: number;
  /** Test-only overrides for loopback fake AWS servers; never set from user input. */
  awsOriginsForTest?: Partial<AwsAgentCoreRegionEndpoints>;
}

async function readBoundedText(response: Response, limit: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (bytes < limit) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      bytes += value.length;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks).subarray(0, limit).toString("utf8");
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown, maxLength = 256): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, maxLength);
}

function extractXmlTag(xml: string, tagName: string): string | undefined {
  const re = new RegExp(`<${tagName}>([^<]+)</${tagName}>`, "i");
  const m = re.exec(xml);
  return m?.[1]?.trim() || undefined;
}

function detectRuntimeProtocols(rec: Record<string, unknown>): AwsAgentCoreProtocol[] {
  const protoCfg = asRecord(rec.protocolConfiguration);
  const serverProto = nonEmptyString(protoCfg?.serverProtocol, 64)?.toUpperCase();
  if (serverProto === "A2A") return ["a2a"];
  if (
    serverProto === "HTTP" ||
    serverProto === "INVOCATIONS" ||
    serverProto === "MCP"
  ) {
    return ["invocations"];
  }
  const rawProtocols = rec.protocols;
  if (Array.isArray(rawProtocols)) {
    const found = new Set<AwsAgentCoreProtocol>();
    for (const item of rawProtocols) {
      const lower = typeof item === "string" ? item.trim().toLowerCase() : "";
      if (lower.includes("a2a")) found.add("a2a");
      if (lower.includes("invocation") || lower === "http") found.add("invocations");
    }
    if (found.size > 0) return [...found];
  }
  // Keep both protocols selectable whenever AWS omits or fails to return protocol metadata.
  return ["invocations", "a2a"];
}

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const laneCount = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(
    Array.from({ length: laneCount }, async () => {
      for (;;) {
        const idx = cursor++;
        if (idx >= items.length) return;
        results[idx] = await worker(items[idx]!, idx);
      }
    }),
  );
  return results;
}

export function isLoopbackAwsAgentCoreEndpointAllowedForTest(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (env.NODE_ENV === "production") return false;
  const raw = env.PAPERCLIP_ALLOW_LOOPBACK_AGENTCORE_ENDPOINT?.trim().toLowerCase();
  return raw === "1" || raw === "true";
}

function resolveAwsOriginsForTestFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): Partial<AwsAgentCoreRegionEndpoints> {
  if (!isLoopbackAwsAgentCoreEndpointAllowedForTest(env)) return {};
  return {
    ...(env.AWS_STS_ENDPOINT_OVERRIDE?.trim()
      ? { stsOrigin: env.AWS_STS_ENDPOINT_OVERRIDE.trim().replace(/\/+$/, "") }
      : {}),
    ...(env.AWS_BEDROCK_ENDPOINT_OVERRIDE?.trim()
      ? { bedrockControlOrigin: env.AWS_BEDROCK_ENDPOINT_OVERRIDE.trim().replace(/\/+$/, "") }
      : {}),
    ...(env.AWS_BEDROCK_RUNTIME_ENDPOINT_OVERRIDE?.trim()
      ? { bedrockRuntimeOrigin: env.AWS_BEDROCK_RUNTIME_ENDPOINT_OVERRIDE.trim().replace(/\/+$/, "") }
      : {}),
    ...(env.AWS_AGENTCORE_CONTROL_ENDPOINT_OVERRIDE?.trim()
      ? { agentCoreControlOrigin: env.AWS_AGENTCORE_CONTROL_ENDPOINT_OVERRIDE.trim().replace(/\/+$/, "") }
      : {}),
    ...(env.AWS_AGENTCORE_ENDPOINT_OVERRIDE?.trim()
      ? { agentCoreRuntimeOrigin: env.AWS_AGENTCORE_ENDPOINT_OVERRIDE.trim().replace(/\/+$/, "") }
      : {}),
  };
}

export class AwsAgentCoreClient {
  readonly config: AwsAgentCoreConnectionConfig;
  readonly endpoints: AwsAgentCoreRegionEndpoints;
  private readonly secretCredential: string;
  private readonly identity: AwsAgentCoreClientIdentity;
  private readonly fetchImpl: typeof fetch;
  private readonly credentialCache: AwsStsCredentialCache;
  private readonly timeoutMs: number;

  constructor(
    config: AwsAgentCoreConnectionConfig,
    secretCredential = "",
    identity: AwsAgentCoreClientIdentity = {},
    options: AwsAgentCoreClientOptions = {},
  ) {
    const parsedConfig = awsAgentCoreConnectionConfigSchema.safeParse(config);
    if (!parsedConfig.success) {
      throw new AwsAgentCoreClientError(
        parsedConfig.error.issues[0]?.message ??
          "Invalid AWS Bedrock & AgentCore connection configuration.",
        { status: 422, code: "invalid_config" },
      );
    }

    const baseEndpoints = resolveAwsAgentCoreRegionEndpoints(
      parsedConfig.data.region,
    );
    if (!baseEndpoints) {
      throw new AwsAgentCoreClientError(
        "AWS region must look like us-east-1 or us-west-2.",
        { status: 422, code: "invalid_region" },
      );
    }

    const trimmedSecret = secretCredential.trim();
    if (parsedConfig.data.authMode === "iam_access_key" && !trimmedSecret) {
      throw new AwsAgentCoreClientError(
        "AWS Secret Access Key is required for IAM Access Key authentication.",
        { status: 422, code: "missing_credential" },
      );
    }

    this.config = parsedConfig.data;
    this.endpoints = {
      ...baseEndpoints,
      ...resolveAwsOriginsForTestFromEnv(),
      ...(options.awsOriginsForTest ?? {}),
    };
    this.secretCredential = trimmedSecret;
    this.identity = identity;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_AWS_CLIENT_TIMEOUT_MS;
    this.credentialCache =
      options.credentialCache ?? defaultAwsStsCredentialCache;
  }

  buildCredentialRequest(): AwsStsCredentialRequest {
    return {
      companyId: this.identity.companyId ?? "ephemeral",
      connectionId: this.identity.connectionId ?? "preflight",
      connectionName: this.identity.connectionName ?? "aws-agentcore",
      secretRevisionOrHash:
        this.identity.secretRevisionOrHash ??
        hashAwsCredentialForCache(
          this.secretCredential || this.config.roleArn || "oidc",
        ),
      region: this.config.region,
      authMode: this.config.authMode,
      roleArn: this.config.roleArn,
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.secretCredential,
      expectedIssuer:
        this.identity.expectedIssuer ??
        this.config.workloadIdentityIssuer ??
        null,
      allowUnsavedPreflight: this.identity.allowUnsavedPreflight,
      signConnectionToken: this.identity.signConnectionToken,
    };
  }

  async getAwsCredentials(
    options?: GetAwsStsCredentialsOptions,
  ): Promise<CachedAwsStsCredentials> {
    try {
      return await this.credentialCache.getCredentials(
        this.buildCredentialRequest(),
        options,
      );
    } catch (error) {
      if (error instanceof AwsStsCredentialError) {
        throw new AwsAgentCoreClientError(error.message, {
          status: error.status,
          code: error.code,
        });
      }
      throw error;
    }
  }

  private maskSecrets(text: string, creds?: AwsSigV4Credentials): string {
    let out = text;
    for (const secret of [
      this.secretCredential,
      creds?.secretAccessKey,
      creds?.sessionToken,
    ]) {
      if (secret && secret.length >= 4 && out.includes(secret)) {
        out = out.replaceAll(secret, "[REDACTED]");
      }
    }
    return out;
  }

  private async signedFetch(input: {
    method: string;
    url: string;
    service: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
  }): Promise<
    | { ok: true; status: number; text: string }
    | { ok: false; status: number; message: string }
  > {
    const cached = await this.getAwsCredentials();
    const creds: AwsSigV4Credentials = {
      accessKeyId: cached.accessKeyId,
      secretAccessKey: cached.secretAccessKey,
      sessionToken: cached.sessionToken,
    };
    const signedHeaders = signAwsSigV4Request({
      method: input.method,
      url: input.url,
      region: this.config.region,
      service: input.service,
      credentials: creds,
      headers: input.headers,
      body: input.body ?? "",
    });

    const effectiveTimeoutMs = Math.max(
      1,
      Math.min(this.timeoutMs, input.timeoutMs ?? this.timeoutMs),
    );
    let response: Response;
    try {
      response = await this.fetchImpl(input.url, {
        method: input.method,
        headers: signedHeaders,
        ...(input.body !== undefined ? { body: input.body } : {}),
        redirect: "error",
        signal: AbortSignal.timeout(effectiveTimeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new AwsAgentCoreClientError(
        timedOut
          ? `Timed out contacting AWS ${input.service} in ${this.config.region}.`
          : `Could not reach AWS ${input.service} endpoint in ${this.config.region}.`,
        {
          status: timedOut ? 504 : 502,
          code: timedOut ? "aws_timeout" : "aws_network_error",
        },
      );
    }

    if (!response.ok) {
      const rawError = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      let detail = "";
      try {
        const parsed = JSON.parse(rawError) as {
          message?: unknown;
          Message?: unknown;
          error?: { message?: unknown };
        };
        const msg =
          typeof parsed.message === "string"
            ? parsed.message
            : typeof parsed.Message === "string"
              ? parsed.Message
              : typeof parsed.error?.message === "string"
                ? parsed.error.message
                : "";
        if (msg) detail = this.maskSecrets(msg.slice(0, 200), creds);
      } catch {
        const xmlMsg = extractXmlTag(rawError, "Message");
        if (xmlMsg) detail = this.maskSecrets(xmlMsg.slice(0, 200), creds);
      }
      return {
        ok: false,
        status: response.status,
        message: detail
          ? `AWS ${input.service} returned HTTP ${response.status}: ${detail}`
          : `AWS ${input.service} returned HTTP ${response.status}.`,
      };
    }

    const text = await readBoundedText(response, MAX_DISCOVERY_BODY_BYTES);
    return { ok: true, status: response.status, text };
  }

  async verifyCallerIdentity(): Promise<{
    accountId?: string;
    callerArn?: string;
  }> {
    const body = "Action=GetCallerIdentity&Version=2011-06-15";
    const result = await this.signedFetch({
      method: "POST",
      url: `${this.endpoints.stsOrigin.replace(/\/+$/, "")}/`,
      service: "sts",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
        Accept: "application/json, text/xml",
      },
      body,
    });
    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        throw new AwsAgentCoreClientError(result.message, {
          status: result.status,
          code: "aws_auth_rejected",
        });
      }
      throw new AwsAgentCoreClientError(result.message, {
        status: result.status,
        code: "aws_sts_failed",
      });
    }

    try {
      const parsed = JSON.parse(result.text) as {
        GetCallerIdentityResponse?: {
          GetCallerIdentityResult?: { Account?: string; Arn?: string };
        };
        Account?: string;
        Arn?: string;
      };
      const inner =
        parsed.GetCallerIdentityResponse?.GetCallerIdentityResult ?? parsed;
      return {
        accountId: nonEmptyString(inner.Account, 12),
        callerArn: nonEmptyString(inner.Arn, 512),
      };
    } catch {
      return {
        accountId: extractXmlTag(result.text, "Account"),
        callerArn: extractXmlTag(result.text, "Arn"),
      };
    }
  }

  async listModels(): Promise<AwsAgentCoreDiscoveredModel[]> {
    const baseControlOrigin = this.endpoints.bedrockControlOrigin.replace(
      /\/+$/,
      "",
    );
    const profilesFirstUrl = `${baseControlOrigin}/inference-profiles?maxResults=100`;
    const foundationUrl = `${baseControlOrigin}/foundation-models?byInferenceType=ON_DEMAND`;

    const [profilesFirstRes, foundationRes] = await Promise.all([
      this.signedFetch({
        method: "GET",
        url: profilesFirstUrl,
        service: "bedrock",
        headers: { Accept: "application/json" },
      }),
      this.signedFetch({
        method: "GET",
        url: foundationUrl,
        service: "bedrock",
        headers: { Accept: "application/json" },
      }).catch(() => ({ ok: false as const, status: 404, message: "" })),
    ]);

    if (
      !profilesFirstRes.ok &&
      (profilesFirstRes.status === 401 || profilesFirstRes.status === 403)
    ) {
      // If inference-profiles is denied by a narrow policy, still check foundation-models;
      // if both return 401/403, surface auth rejection unless defaultModel is configured.
      if (
        !foundationRes.ok &&
        (foundationRes.status === 401 || foundationRes.status === 403)
      ) {
        throw new AwsAgentCoreClientError(profilesFirstRes.message, {
          status: profilesFirstRes.status,
          code: "aws_bedrock_auth_rejected",
        });
      }
    }

    const models = new Map<string, AwsAgentCoreDiscoveredModel>();

    if (profilesFirstRes.ok) {
      let currentProfilesRes:
        | { ok: true; status: number; text: string }
        | { ok: false; status: number; message: string }
        | null = profilesFirstRes;
      const seenProfileTokens = new Set<string>();
      for (
        let page = 0;
        page < MAX_DISCOVERY_PAGES &&
        currentProfilesRes &&
        currentProfilesRes.ok &&
        models.size < MAX_MODELS;
        page += 1
      ) {
        let body: unknown;
        try {
          body = JSON.parse(currentProfilesRes.text);
        } catch {
          throw new AwsAgentCoreClientError(
            "Amazon Bedrock returned invalid JSON for inference profiles.",
            { status: 502, code: "aws_bedrock_invalid_json" },
          );
        }
        const bodyRec = asRecord(body);
        const summaries = Array.isArray(bodyRec?.inferenceProfileSummaries)
          ? (bodyRec!.inferenceProfileSummaries as unknown[])
          : [];
        for (const raw of summaries) {
          const rec = asRecord(raw);
          if (!rec) continue;
          const status = nonEmptyString(rec.status, 32)?.toUpperCase();
          if (status && status !== "ACTIVE") continue;
          const id = nonEmptyString(rec.inferenceProfileId, 256);
          if (!id) continue;
          const name = nonEmptyString(rec.inferenceProfileName, 256);
          const label = name && name !== id ? `${name} (${id})` : id;
          const parsed = awsAgentCoreDiscoveredModelSchema.safeParse({
            id,
            label,
            ...(name ? { modelName: name } : {}),
            inferenceTypes: ["INFERENCE_PROFILE"],
          });
          if (parsed.success) {
            models.set(id, parsed.data);
          }
          if (models.size >= MAX_MODELS) break;
        }
        const nextToken = nonEmptyString(bodyRec?.nextToken, 2048);
        if (
          !nextToken ||
          seenProfileTokens.has(nextToken) ||
          models.size >= MAX_MODELS
        ) {
          break;
        }
        seenProfileTokens.add(nextToken);
        currentProfilesRes = await this.signedFetch({
          method: "GET",
          url: `${baseControlOrigin}/inference-profiles?maxResults=100&nextToken=${encodeURIComponent(nextToken)}`,
          service: "bedrock",
          headers: { Accept: "application/json" },
        }).catch(() => null);
      }
    }

    if (foundationRes.ok && models.size < MAX_MODELS) {
      try {
        const body = JSON.parse(foundationRes.text) as unknown;
        const summaries = Array.isArray(asRecord(body)?.modelSummaries)
          ? (asRecord(body)!.modelSummaries as unknown[])
          : [];
        for (const raw of summaries) {
          const rec = asRecord(raw);
          if (!rec) continue;
          const lifecycle = asRecord(rec.modelLifecycle);
          const status = nonEmptyString(lifecycle?.status, 32)?.toUpperCase();
          if (status && status !== "ACTIVE") continue;
          const modalities = Array.isArray(rec.outputModalities)
            ? rec.outputModalities
            : [];
          if (
            modalities.length > 0 &&
            !modalities.some(
              (m) => typeof m === "string" && m.toUpperCase() === "TEXT",
            )
          ) {
            continue;
          }
          const id = nonEmptyString(rec.modelId, 256);
          if (!id || models.has(id)) continue;
          const modelName = nonEmptyString(rec.modelName, 256);
          const providerName = nonEmptyString(rec.providerName, 128);
          const label =
            modelName && providerName
              ? `${providerName} ${modelName} (${id})`
              : modelName
                ? `${modelName} (${id})`
                : id;
          const parsed = awsAgentCoreDiscoveredModelSchema.safeParse({
            id,
            label,
            ...(modelName ? { modelName } : {}),
            ...(providerName ? { providerName } : {}),
            inferenceTypes: ["ON_DEMAND"],
          });
          if (parsed.success) {
            models.set(id, parsed.data);
          }
          if (models.size >= MAX_MODELS) break;
        }
      } catch {
        // Ignore optional foundation-models parse failures when inference profiles succeeded.
      }
    }

    if (!profilesFirstRes.ok && !foundationRes.ok && models.size === 0) {
      if (this.config.defaultModel) {
        return [{ id: this.config.defaultModel, label: this.config.defaultModel }];
      }
      throw new AwsAgentCoreClientError(profilesFirstRes.message, {
        status: profilesFirstRes.status,
        code: "aws_bedrock_models_failed",
      });
    }

    if (this.config.defaultModel && !models.has(this.config.defaultModel)) {
      models.set(this.config.defaultModel, {
        id: this.config.defaultModel,
        label: this.config.defaultModel,
      });
    }

    return [...models.values()];
  }

  async listRuntimes(): Promise<AwsAgentCoreDiscoveredRuntime[]> {
    const baseAgentCoreOrigin = this.endpoints.agentCoreControlOrigin.replace(
      /\/+$/,
      "",
    );
    const collectedRawItems: unknown[] = [];
    const seenRuntimeTokens = new Set<string>();
    let nextToken: string | undefined;

    for (
      let page = 0;
      page < MAX_DISCOVERY_PAGES && collectedRawItems.length < MAX_RUNTIMES;
      page += 1
    ) {
      const url = nextToken
        ? `${baseAgentCoreOrigin}/runtimes/?maxResults=100&nextToken=${encodeURIComponent(nextToken)}`
        : `${baseAgentCoreOrigin}/runtimes/?maxResults=100`;
      const result = await this.signedFetch({
        method: "POST",
        url,
        service: "bedrock-agentcore",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: "{}",
      });

      if (!result.ok) {
        if (page > 0 && collectedRawItems.length > 0) {
          break;
        }
        if (result.status === 401 || result.status === 403) {
          throw new AwsAgentCoreClientError(result.message, {
            status: result.status,
            code: "aws_agentcore_auth_rejected",
          });
        }
        if (result.status === 404) return [];
        throw new AwsAgentCoreClientError(result.message, {
          status: result.status,
          code: "aws_agentcore_runtimes_failed",
        });
      }

      let body: unknown;
      try {
        body = JSON.parse(result.text);
      } catch {
        if (page > 0 && collectedRawItems.length > 0) {
          break;
        }
        throw new AwsAgentCoreClientError(
          "AWS Bedrock AgentCore returned invalid JSON.",
          { status: 502, code: "aws_agentcore_invalid_json" },
        );
      }

      const bodyRec = asRecord(body);
      const pageItems = Array.isArray(bodyRec?.agentRuntimes)
        ? (bodyRec!.agentRuntimes as unknown[])
        : [];
      for (const item of pageItems) {
        collectedRawItems.push(item);
        if (collectedRawItems.length >= MAX_RUNTIMES) break;
      }

      const candidateToken = nonEmptyString(bodyRec?.nextToken, 2048);
      if (
        !candidateToken ||
        seenRuntimeTokens.has(candidateToken) ||
        collectedRawItems.length >= MAX_RUNTIMES
      ) {
        break;
      }
      seenRuntimeTokens.add(candidateToken);
      nextToken = candidateToken;
    }

    const rawItems = collectedRawItems.slice(0, MAX_RUNTIMES);
    const runtimes = new Map<string, AwsAgentCoreDiscoveredRuntime>();

    // Enrich returned runtimes that omit inline protocol metadata via bounded-concurrency
    // GetAgentRuntime calls under a shared deadline well below the 20s UI request timeout.
    const enrichmentBudgetMs = Math.min(this.timeoutMs, 5_000);
    const enrichmentDeadlineMs = Date.now() + enrichmentBudgetMs;
    const enrichedDetails = await mapWithConcurrency(
      rawItems,
      8,
      async (raw) => {
        const rec = asRecord(raw);
        if (!rec) return null;
        if (asRecord(rec.protocolConfiguration) || Array.isArray(rec.protocols)) {
          return null;
        }
        const remainingMs = enrichmentDeadlineMs - Date.now();
        if (remainingMs <= 25) return null;
        const runtimeId = nonEmptyString(rec.agentRuntimeId, 256);
        if (!runtimeId) return null;
        const detailUrl = `${this.endpoints.agentCoreControlOrigin.replace(/\/+$/, "")}/runtimes/${encodeURIComponent(runtimeId)}/`;
        const detailRes = await this.signedFetch({
          method: "GET",
          url: detailUrl,
          service: "bedrock-agentcore",
          headers: { Accept: "application/json" },
          timeoutMs: Math.min(remainingMs, 3_000),
        }).catch(() => null);
        if (!detailRes || !detailRes.ok) return null;
        try {
          return asRecord(JSON.parse(detailRes.text));
        } catch {
          return null;
        }
      },
    );

    for (let i = 0; i < rawItems.length; i += 1) {
      const rec = asRecord(rawItems[i]);
      if (!rec) continue;
      const detail = enrichedDetails[i] ?? null;
      const merged = detail ? { ...rec, ...detail } : rec;

      const runtimeArn = nonEmptyString(merged.agentRuntimeArn, 512);
      if (!runtimeArn || !parseAwsAgentCoreRuntimeArn(runtimeArn)) continue;
      const parsedArn = parseAwsAgentCoreRuntimeArn(runtimeArn)!;
      const runtimeId =
        nonEmptyString(merged.agentRuntimeId, 256) ?? parsedArn.runtimeId;
      const name =
        nonEmptyString(merged.agentRuntimeName, 256) ?? runtimeId;
      const description = nonEmptyString(merged.description, 4000) ?? "";
      const status = nonEmptyString(merged.status, 64) ?? "READY";
      const activeVersion =
        nonEmptyString(merged.agentRuntimeVersion, 128) ?? null;
      const protocols = detectRuntimeProtocols(merged);
      const artifact = asRecord(merged.agentRuntimeArtifact);
      const containerCfg = asRecord(artifact?.containerConfiguration);
      const containerUri = nonEmptyString(containerCfg?.containerUri, 1024);
      const consoleUrl = buildAwsAgentCoreConsoleUrl({
        region: this.config.region,
        runtimeArn,
        runtimeId,
      });

      const candidate = awsAgentCoreDiscoveredRuntimeSchema.safeParse({
        runtimeArn,
        runtimeId,
        name,
        displayName: name,
        description,
        status,
        activeVersion,
        protocols,
        consoleUrl,
        ...(containerUri ? { containerUri } : {}),
        skills: [],
      });
      if (candidate.success) {
        runtimes.set(runtimeArn, candidate.data);
      }
      if (runtimes.size >= MAX_RUNTIMES) break;
    }

    return [...runtimes.values()];
  }

  async preflight(): Promise<AwsAgentCorePreflightResult> {
    let accountId =
      this.config.accountId ??
      extractAwsAccountIdFromRoleArn(this.config.roleArn) ??
      undefined;
    let callerArn: string | undefined;

    if (this.config.authMode === "iam_role_oidc") {
      await this.getAwsCredentials({ forceRefresh: true });
    } else {
      const identity = await this.verifyCallerIdentity();
      if (identity.accountId) accountId = identity.accountId;
      callerArn = identity.callerArn;
    }

    const [modelsResult, runtimesResult] = await Promise.allSettled([
      this.listModels(),
      this.listRuntimes(),
    ]);

    const warnings: string[] = [];
    let models: AwsAgentCoreDiscoveredModel[] = [];
    let runtimes: AwsAgentCoreDiscoveredRuntime[] = [];

    const isFatalStsError = (reason: unknown): boolean =>
      reason instanceof AwsAgentCoreClientError &&
      (reason.code === "aws_sts_auth_rejected" ||
        reason.code === "aws_auth_rejected" ||
        reason.code === "aws_identity_unavailable" ||
        reason.code === "aws_issuer_changed");

    if (modelsResult.status === "rejected" && isFatalStsError(modelsResult.reason)) {
      throw modelsResult.reason;
    }
    if (runtimesResult.status === "rejected" && isFatalStsError(runtimesResult.reason)) {
      throw runtimesResult.reason;
    }
    if (
      modelsResult.status === "rejected" &&
      runtimesResult.status === "rejected"
    ) {
      throw modelsResult.reason;
    }

    if (modelsResult.status === "fulfilled") {
      models = modelsResult.value;
    } else {
      warnings.push(
        `Bedrock model discovery warning: ${modelsResult.reason instanceof Error ? modelsResult.reason.message : "unavailable"}`,
      );
    }

    if (runtimesResult.status === "fulfilled") {
      runtimes = runtimesResult.value;
      if (!accountId && runtimes[0]) {
        accountId =
          parseAwsAgentCoreRuntimeArn(runtimes[0].runtimeArn)?.accountId ??
          accountId;
      }
    } else {
      warnings.push(
        `AgentCore runtime discovery warning: ${runtimesResult.reason instanceof Error ? runtimesResult.reason.message : "unavailable"}`,
      );
    }

    return {
      ok: true,
      region: this.config.region,
      ...(accountId ? { accountId } : {}),
      ...(callerArn ? { callerArn } : {}),
      openAiBaseUrl: this.endpoints.openAiBaseUrl,
      consoleUrl: buildAwsAgentCoreConsoleUrl({ region: this.config.region }),
      authMode: this.config.authMode,
      ...(this.config.workloadIdentityIssuer
        ? { workloadIdentityIssuer: this.config.workloadIdentityIssuer }
        : {}),
      models,
      runtimes,
      warnings,
    };
  }
}
