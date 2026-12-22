import {
  buildMicrosoftFoundryPortalUrl,
  microsoftFoundryConnectionConfigSchema,
  microsoftFoundryDiscoveredAgentSchema,
  microsoftFoundryDiscoveredModelSchema,
  parseMicrosoftFoundryProjectEndpoint,
  type MicrosoftFoundryConnectionConfig,
  type MicrosoftFoundryDiscoveredAgent,
  type MicrosoftFoundryDiscoveredModel,
  type MicrosoftFoundryPreflightResult,
  type MicrosoftFoundryProtocol,
  type ParsedMicrosoftFoundryEndpoint,
} from "@paperclipai/shared";
import {
  defaultEntraTokenCache,
  EntraTokenCache,
  EntraTokenError,
  FOUNDRY_AGENT_TOKEN_SCOPE,
  FOUNDRY_INFERENCE_TOKEN_SCOPE,
  hashSecretForTokenCache,
  type GetEntraTokenOptions,
} from "./entra-token-cache.js";

const DEFAULT_FOUNDRY_TIMEOUT_MS = 15_000;
const MAX_DISCOVERY_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ERROR_BODY_BYTES = 4 * 1024;
const MAX_MODELS = 200;
const MAX_AGENTS = 200;

export class MicrosoftFoundryClientError extends Error {
  readonly status?: number;
  readonly code: string;

  constructor(message: string, options: { status?: number; code: string }) {
    super(message);
    this.name = "MicrosoftFoundryClientError";
    this.status = options.status;
    this.code = options.code;
  }
}

export interface MicrosoftFoundryClientIdentity {
  companyId?: string;
  connectionId?: string;
  secretRevisionOrHash?: string;
}

export interface MicrosoftFoundryClientOptions {
  fetch?: typeof fetch;
  tokenCache?: EntraTokenCache;
  /** Explicit test-only flag to allow loopback HTTP fake servers; never set from user input. */
  allowLoopbackHttpForTest?: boolean;
  /** Test-only override for Entra authority origin; never set from user input. */
  entraAuthorityOriginForTest?: string;
  timeoutMs?: number;
}

async function readBoundedText(
  response: Response,
  limit: number,
): Promise<string> {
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

function extractContainerArray(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  const obj = asRecord(body);
  if (!obj) return [];
  if (Array.isArray(obj.data)) return obj.data;
  if (Array.isArray(obj.value)) return obj.value;
  if (Array.isArray(obj.items)) return obj.items;
  return [];
}

function detectAgentKind(
  item: Record<string, unknown>,
  definition: Record<string, unknown> | null,
  latestVersionDef: Record<string, unknown> | null,
): MicrosoftFoundryDiscoveredAgent["kind"] {
  const candidates = [
    latestVersionDef?.kind,
    definition?.kind,
    item.kind,
    item.type,
    latestVersionDef?.type,
    definition?.type,
  ]
    .filter((v): v is string => typeof v === "string")
    .map((v) => v.trim().toLowerCase());

  for (const candidate of candidates) {
    if (
      candidate === "hosted" ||
      candidate.includes("hosted") ||
      candidate.includes("container")
    ) {
      return "hosted";
    }
    if (candidate === "workflow" || candidate.includes("workflow")) {
      return "workflow";
    }
    if (candidate === "prompt" || candidate.includes("prompt")) {
      return "prompt";
    }
  }

  if (
    latestVersionDef?.image ||
    definition?.image ||
    latestVersionDef?.container_protocol_versions ||
    definition?.container_protocol_versions
  ) {
    return "hosted";
  }
  if (latestVersionDef?.instructions || definition?.instructions) {
    return "prompt";
  }
  return "unknown";
}

function detectAgentProtocols(
  item: Record<string, unknown>,
  definition: Record<string, unknown> | null,
  latestVersionDef: Record<string, unknown> | null,
): MicrosoftFoundryProtocol[] | null {
  const found = new Set<MicrosoftFoundryProtocol>();
  let sawInvocations = false;
  const collect = (raw: unknown) => {
    if (!raw) return;
    if (typeof raw === "string") {
      const lower = raw.trim().toLowerCase();
      if (lower.includes("a2a")) found.add("a2a");
      if (lower.includes("response")) found.add("responses");
      if (lower.includes("invocation")) sawInvocations = true;
      return;
    }
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (typeof entry === "string") {
          collect(entry);
        } else {
          const rec = asRecord(entry);
          if (rec) {
            collect(rec.protocol);
            collect(rec.name);
            collect(rec.type);
          }
        }
      }
      return;
    }
    const rec = asRecord(raw);
    if (rec) {
      for (const key of Object.keys(rec)) {
        collect(key);
      }
    }
  };

  const agentEndpoint = asRecord(item.agent_endpoint);
  collect(agentEndpoint?.protocols);
  collect(latestVersionDef?.container_protocol_versions);
  collect(definition?.container_protocol_versions);
  collect(latestVersionDef?.protocols);
  collect(definition?.protocols);
  collect(item.protocols);
  collect(item.endpoints);

  const ordered: MicrosoftFoundryProtocol[] = [];
  if (found.has("responses")) ordered.push("responses");
  if (found.has("a2a")) ordered.push("a2a");
  if (ordered.length === 0 && sawInvocations) return null;
  return ordered.length > 0 ? ordered : ["responses"];
}

function extractAgentSkills(
  item: Record<string, unknown>,
  definition: Record<string, unknown> | null,
  latestVersionDef: Record<string, unknown> | null,
): string[] {
  const seen = new Set<string>();
  const sources = [
    item.skills,
    definition?.skills,
    latestVersionDef?.skills,
    asRecord(item.agent_card)?.skills,
    asRecord(definition?.agent_card)?.skills,
    asRecord(latestVersionDef?.agent_card)?.skills,
  ];
  for (const src of sources) {
    if (!Array.isArray(src)) continue;
    for (const entry of src) {
      const val =
        typeof entry === "string"
          ? nonEmptyString(entry, 256)
          : nonEmptyString(
              asRecord(entry)?.name ?? asRecord(entry)?.id,
              256,
            );
      if (val && seen.size < 64) seen.add(val);
    }
  }
  return [...seen];
}

function extractActiveVersion(item: Record<string, unknown>): string | null {
  const versions = asRecord(item.versions);
  const latest = asRecord(versions?.latest);
  const latestVersionObj = asRecord(item.latest_version);
  const candidate =
    nonEmptyString(latest?.version, 128) ??
    nonEmptyString(latestVersionObj?.version, 128) ??
    nonEmptyString(item.active_version, 128) ??
    nonEmptyString(item.activeVersion, 128) ??
    nonEmptyString(item.latest_version, 128) ??
    nonEmptyString(item.version, 128);
  return candidate ?? null;
}

export class MicrosoftFoundryClient {
  readonly config: MicrosoftFoundryConnectionConfig;
  readonly parsedEndpoint: ParsedMicrosoftFoundryEndpoint;
  private readonly credential: string;
  private readonly identity: Required<MicrosoftFoundryClientIdentity>;
  private readonly fetchImpl: typeof fetch;
  private readonly tokenCache: EntraTokenCache;
  private readonly timeoutMs: number;

  constructor(
    config: MicrosoftFoundryConnectionConfig,
    credential: string,
    identity: MicrosoftFoundryClientIdentity = {},
    options: MicrosoftFoundryClientOptions = {},
  ) {
    const parsedConfig = microsoftFoundryConnectionConfigSchema.safeParse(config);
    if (!parsedConfig.success) {
      throw new MicrosoftFoundryClientError(
        parsedConfig.error.issues[0]?.message ??
          "Invalid Microsoft Foundry connection configuration.",
        { code: "invalid_config" },
      );
    }

    const parsedEndpoint = parseMicrosoftFoundryProjectEndpoint(
      parsedConfig.data.projectEndpoint,
      { allowLoopbackHttpForTest: Boolean(options.allowLoopbackHttpForTest) },
    );
    if (!parsedEndpoint) {
      throw new MicrosoftFoundryClientError(
        "Microsoft Foundry project endpoint must be a valid Azure Foundry HTTPS URL (https://<account>.services.ai.azure.com/api/projects/<project>).",
        { code: "invalid_endpoint" },
      );
    }

    const trimmedCredential = credential.trim();
    if (!trimmedCredential) {
      throw new MicrosoftFoundryClientError(
        "Microsoft Foundry credential is required.",
        { code: "missing_credential" },
      );
    }

    this.config = parsedConfig.data;
    this.parsedEndpoint = parsedEndpoint;
    this.credential = trimmedCredential;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_FOUNDRY_TIMEOUT_MS;
    this.tokenCache =
      options.tokenCache ??
      (options.entraAuthorityOriginForTest || options.fetch
        ? new EntraTokenCache({
            fetch: this.fetchImpl,
            entraAuthorityOriginForTest: options.entraAuthorityOriginForTest,
            timeoutMs: this.timeoutMs,
          })
        : defaultEntraTokenCache);
    this.identity = {
      companyId: identity.companyId ?? "ephemeral",
      connectionId: identity.connectionId ?? "preflight",
      secretRevisionOrHash:
        identity.secretRevisionOrHash ??
        hashSecretForTokenCache(trimmedCredential),
    };
  }

  async getAccessTokenWithExpiry(
    scope = FOUNDRY_AGENT_TOKEN_SCOPE,
    options?: GetEntraTokenOptions,
  ): Promise<{ accessToken: string; expiresAtMs: number | null }> {
    if (this.config.authMode === "api_key") {
      return { accessToken: this.credential, expiresAtMs: null };
    }
    try {
      const entry = await this.tokenCache.getTokenEntry(
        {
          companyId: this.identity.companyId,
          connectionId: this.identity.connectionId,
          secretRevisionOrHash: this.identity.secretRevisionOrHash,
          tenantId: this.config.tenantId!,
          clientId: this.config.clientId!,
          clientSecret: this.credential,
          scope,
        },
        options,
      );
      return { accessToken: entry.accessToken, expiresAtMs: entry.expiresAtMs };
    } catch (error) {
      if (error instanceof EntraTokenError) {
        throw new MicrosoftFoundryClientError(error.message, {
          status: error.status,
          code: error.code,
        });
      }
      throw error;
    }
  }

  async getAccessToken(
    scope = FOUNDRY_AGENT_TOKEN_SCOPE,
    options?: GetEntraTokenOptions,
  ): Promise<string> {
    const { accessToken } = await this.getAccessTokenWithExpiry(scope, options);
    return accessToken;
  }

  async buildAuthHeaders(
    scope = FOUNDRY_AGENT_TOKEN_SCOPE,
  ): Promise<Record<string, string>> {
    const token = await this.getAccessToken(scope);
    if (this.config.authMode === "api_key") {
      return { "api-key": token };
    }
    return { Authorization: `Bearer ${token}` };
  }

  private async requestJson(
    url: string,
    scope: string,
  ): Promise<{ ok: true; body: unknown } | { ok: false; status: number; message: string }> {
    const authHeaders = await this.buildAuthHeaders(scope);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Accept: "application/json",
          ...authHeaders,
        },
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new MicrosoftFoundryClientError(
        timedOut
          ? "Timed out connecting to Microsoft Foundry."
          : "Could not reach Microsoft Foundry endpoint.",
        { code: timedOut ? "foundry_timeout" : "foundry_network_error" },
      );
    }

    if (!response.ok) {
      const rawError = await readBoundedText(response, MAX_ERROR_BODY_BYTES);
      let detail = "";
      try {
        const parsed = JSON.parse(rawError) as {
          error?: { message?: unknown; code?: unknown };
          message?: unknown;
        };
        const rawMsg =
          typeof parsed.error?.message === "string"
            ? parsed.error.message
            : typeof parsed.message === "string"
              ? parsed.message
              : "";
        if (rawMsg) detail = rawMsg.slice(0, 200).replaceAll(this.credential, "[REDACTED]");
      } catch {
        // Ignore non-JSON error body.
      }
      return {
        ok: false,
        status: response.status,
        message: detail
          ? `Microsoft Foundry returned HTTP ${response.status}: ${detail}`
          : `Microsoft Foundry returned HTTP ${response.status}.`,
      };
    }

    const rawText = await readBoundedText(response, MAX_DISCOVERY_BODY_BYTES);
    try {
      return { ok: true, body: JSON.parse(rawText) as unknown };
    } catch {
      throw new MicrosoftFoundryClientError(
        "Microsoft Foundry returned invalid JSON.",
        { status: response.status, code: "foundry_invalid_json" },
      );
    }
  }

  private parseDiscoveredModels(items: unknown[]): Map<string, MicrosoftFoundryDiscoveredModel> {
    const models = new Map<string, MicrosoftFoundryDiscoveredModel>();
    for (const raw of items) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const id =
        nonEmptyString(rec.deploymentName, 256) ??
        nonEmptyString(rec.name, 256) ??
        nonEmptyString(rec.id, 256);
      if (!id || id.includes(this.credential)) continue;
      const modelName =
        nonEmptyString(rec.modelName, 256) ??
        nonEmptyString(rec.model, 256);
      const modelVersion =
        nonEmptyString(rec.modelVersion, 128) ??
        nonEmptyString(rec.version, 128);
      const publisher =
        nonEmptyString(rec.modelPublisher, 128) ??
        nonEmptyString(rec.owned_by, 128) ??
        nonEmptyString(rec.publisher, 128);
      const explicitLabel =
        nonEmptyString(rec.displayName, 256) ??
        nonEmptyString(rec.display_name, 256);
      const label =
        explicitLabel ??
        (modelVersion && modelName && modelName !== id
          ? `${id} (${modelName} · ${modelVersion})`
          : modelVersion
            ? `${id} (${modelVersion})`
            : id);

      const candidate = microsoftFoundryDiscoveredModelSchema.safeParse({
        id,
        label,
        ...(modelName ? { modelName } : {}),
        ...(modelVersion ? { modelVersion } : {}),
        ...(publisher ? { publisher } : {}),
      });
      if (candidate.success) {
        models.set(id, candidate.data);
      }
      if (models.size >= MAX_MODELS) break;
    }
    return models;
  }

  async listModels(): Promise<MicrosoftFoundryDiscoveredModel[]> {
    const deploymentsUrl = `${this.parsedEndpoint.projectEndpoint}/deployments?api-version=v1`;
    const catalogUrl = `${this.parsedEndpoint.openAiBaseUrl}/models`;

    // Query both project deployments (actual callable deployment names such as
    // `gpt-4.1-mini`) and `/openai/v1/models` (verifies Cognitive Services OpenAI
    // inference token scope RBAC and provides a fallback for non-project mocks).
    const [deploymentsResult, catalogResult] = await Promise.all([
      this.requestJson(deploymentsUrl, FOUNDRY_AGENT_TOKEN_SCOPE).catch((err) => {
        if (err instanceof MicrosoftFoundryClientError && err.code === "foundry_auth_rejected") {
          throw err;
        }
        return { ok: false as const, status: 404, message: "" };
      }),
      this.requestJson(catalogUrl, FOUNDRY_INFERENCE_TOKEN_SCOPE),
    ]);

    if (!catalogResult.ok && (catalogResult.status === 401 || catalogResult.status === 403)) {
      throw new MicrosoftFoundryClientError(catalogResult.message, {
        status: catalogResult.status,
        code: "foundry_auth_rejected",
      });
    }
    if (!deploymentsResult.ok && (deploymentsResult.status === 401 || deploymentsResult.status === 403)) {
      throw new MicrosoftFoundryClientError(deploymentsResult.message, {
        status: deploymentsResult.status,
        code: "foundry_auth_rejected",
      });
    }

    let models = new Map<string, MicrosoftFoundryDiscoveredModel>();
    if (deploymentsResult.ok) {
      models = this.parseDiscoveredModels(extractContainerArray(deploymentsResult.body));
    }

    if (models.size === 0) {
      if (catalogResult.ok) {
        models = this.parseDiscoveredModels(extractContainerArray(catalogResult.body));
      } else if (!deploymentsResult.ok && catalogResult.status !== 404) {
        if (this.config.defaultModel) {
          return [{ id: this.config.defaultModel, label: this.config.defaultModel }];
        }
        throw new MicrosoftFoundryClientError(catalogResult.message, {
          status: catalogResult.status,
          code: "foundry_models_failed",
        });
      }
    }

    if (this.config.defaultModel && !models.has(this.config.defaultModel)) {
      models.set(this.config.defaultModel, {
        id: this.config.defaultModel,
        label: this.config.defaultModel,
      });
    }

    return [...models.values()];
  }

  async listAgents(): Promise<MicrosoftFoundryDiscoveredAgent[]> {
    const url = `${this.parsedEndpoint.projectEndpoint}/agents?api-version=v1`;
    const result = await this.requestJson(url, FOUNDRY_AGENT_TOKEN_SCOPE);

    if (!result.ok) {
      if (result.status === 401 || result.status === 403) {
        throw new MicrosoftFoundryClientError(result.message, {
          status: result.status,
          code: "foundry_auth_rejected",
        });
      }
      if (result.status === 404) {
        return [];
      }
      throw new MicrosoftFoundryClientError(result.message, {
        status: result.status,
        code: "foundry_agents_failed",
      });
    }

    const items = extractContainerArray(result.body);
    const agents = new Map<string, MicrosoftFoundryDiscoveredAgent>();

    for (const raw of items) {
      const rec = asRecord(raw);
      if (!rec) continue;
      const versions = asRecord(rec.versions);
      const latest =
        asRecord(versions?.latest) ?? asRecord(rec.latest_version);
      const definition = asRecord(rec.definition);
      const latestVersionDef = asRecord(latest?.definition);
      const metadata = asRecord(rec.metadata) ?? asRecord(latest?.metadata);

      const name =
        nonEmptyString(rec.name, 256) ?? nonEmptyString(rec.id, 256);
      if (!name || name.includes(this.credential)) continue;

      const displayName =
        nonEmptyString(rec.displayName, 256) ??
        nonEmptyString(rec.display_name, 256) ??
        nonEmptyString(metadata?.displayName, 256) ??
        name;
      const description =
        nonEmptyString(rec.description, 4000) ??
        nonEmptyString(latest?.description, 4000) ??
        nonEmptyString(definition?.description, 4000) ??
        nonEmptyString(metadata?.description, 4000) ??
        "";
      const kind = detectAgentKind(rec, definition, latestVersionDef);
      const activeVersion = extractActiveVersion(rec);
      const protocols = detectAgentProtocols(rec, definition, latestVersionDef);
      if (!protocols) continue;
      const skills = extractAgentSkills(rec, definition, latestVersionDef);
      const portalUrl = buildMicrosoftFoundryPortalUrl({
        projectEndpoint: this.parsedEndpoint.projectEndpoint,
        agentName: name,
      });

      const parsed = microsoftFoundryDiscoveredAgentSchema.safeParse({
        name,
        displayName,
        description,
        kind,
        activeVersion,
        protocols,
        portalUrl,
        skills,
      });
      if (parsed.success) {
        agents.set(name, parsed.data);
      }
      if (agents.size >= MAX_AGENTS) break;
    }

    return [...agents.values()];
  }

  async preflight(): Promise<MicrosoftFoundryPreflightResult> {
    if (this.config.authMode === "entra_service_principal") {
      await this.getAccessToken(FOUNDRY_AGENT_TOKEN_SCOPE);
    }

    const [modelsResult, agentsResult] = await Promise.allSettled([
      this.listModels(),
      this.listAgents(),
    ]);

    const warnings: string[] = [];
    let models: MicrosoftFoundryDiscoveredModel[] = [];
    let agents: MicrosoftFoundryDiscoveredAgent[] = [];

    const isFatalAuthError = (reason: unknown): boolean =>
      reason instanceof MicrosoftFoundryClientError &&
      (reason.status === 401 ||
        reason.status === 403 ||
        reason.code === "foundry_auth_rejected" ||
        reason.code === "entra_auth_rejected");

    if (modelsResult.status === "rejected" && isFatalAuthError(modelsResult.reason)) {
      throw modelsResult.reason;
    }
    if (agentsResult.status === "rejected" && isFatalAuthError(agentsResult.reason)) {
      throw agentsResult.reason;
    }
    if (modelsResult.status === "rejected" && agentsResult.status === "rejected") {
      throw modelsResult.reason;
    }

    if (modelsResult.status === "fulfilled") {
      models = modelsResult.value;
    } else {
      warnings.push(
        `Model discovery warning: ${modelsResult.reason instanceof Error ? modelsResult.reason.message : "unavailable"}`,
      );
    }

    if (agentsResult.status === "fulfilled") {
      agents = agentsResult.value;
    } else {
      warnings.push(
        `Agent discovery warning: ${agentsResult.reason instanceof Error ? agentsResult.reason.message : "unavailable"}`,
      );
    }

    return {
      ok: true,
      projectEndpoint: this.parsedEndpoint.projectEndpoint,
      accountName: this.parsedEndpoint.accountName,
      projectName: this.parsedEndpoint.projectName,
      openAiBaseUrl: this.parsedEndpoint.openAiBaseUrl,
      portalUrl: buildMicrosoftFoundryPortalUrl({
        projectEndpoint: this.parsedEndpoint.projectEndpoint,
      }),
      authMode: this.config.authMode,
      models,
      agents,
      warnings,
    };
  }
}
