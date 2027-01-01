import { z } from "zod";
import { getConnectableAppDefinition } from "./app-definitions.js";
import { isPluginAppSlug } from "./plugin-apps.js";

/**
 * Canonical PostHog event name for connection and provider auth failures
 * across AI models, app/tool connectors, chat connectors, and aggregators.
 *
 * Emitted server-side on Paperclip Cloud (and client-side through the
 * first-party board telemetry endpoint so adblockers never drop errors).
 * Properties hold strictly allowlisted enums, bounded slugs, and numeric HTTP
 * status codes — never free-form error prose, URLs, tokens, or secrets.
 */
export const CONNECTION_ERROR_EVENT = "connection.error" as const;

export const CONNECTION_ERROR_KINDS = [
  "ai_model",
  "tool",
  "chat",
  "aggregator",
] as const;
export type ConnectionErrorKind = (typeof CONNECTION_ERROR_KINDS)[number];

export const CONNECTION_ERROR_AUTH_METHODS = [
  "oauth",
  "setup_token",
  "device_login",
  "api_key",
  "client_credentials",
  "local_login",
  "webhook",
  "bot_token",
  "unknown",
] as const;
export type ConnectionErrorAuthMethod = (typeof CONNECTION_ERROR_AUTH_METHODS)[number];

export const CONNECTION_ERROR_STAGES = [
  "start",
  "authorize",
  "callback",
  "token_exchange",
  "refresh",
  "finalize",
  "save",
  "verify",
  "unknown",
] as const;
export type ConnectionErrorStage = (typeof CONNECTION_ERROR_STAGES)[number];

export const CONNECTION_ERROR_FLOWS = [
  "onboarding",
  "new_agent",
  "connections",
  "agent_detail",
  "oauth_callback",
  "credential_refresh",
  "api",
] as const;
export type ConnectionErrorFlow = (typeof CONNECTION_ERROR_FLOWS)[number];

export const CONNECTION_ERROR_SOURCES = ["server", "client"] as const;
export type ConnectionErrorSource = (typeof CONNECTION_ERROR_SOURCES)[number];

const SAFE_CONNECTION_SLUG_RE = /^[a-z0-9][a-z0-9._:-]{0,63}$/;
const SAFE_SERVER_DOMAIN_RE =
  /^(?:private|stdio|(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)$/;

const safeSlugSchema = z.string().regex(SAFE_CONNECTION_SLUG_RE);
const safeServerDomainSchema = z.string().max(253).regex(SAFE_SERVER_DOMAIN_RE);

export const connectionErrorTelemetryEventSchema = z
  .object({
    companyId: z.string().uuid().optional(),
    occurredAt: z.string().datetime({ offset: true }).optional(),
    connectorKind: z.enum(CONNECTION_ERROR_KINDS),
    connectorKey: safeSlugSchema,
    adapterType: safeSlugSchema.optional(),
    authMethod: z.enum(CONNECTION_ERROR_AUTH_METHODS),
    stage: z.enum(CONNECTION_ERROR_STAGES),
    flow: z.enum(CONNECTION_ERROR_FLOWS),
    errorCode: safeSlugSchema,
    providerError: safeSlugSchema.optional(),
    httpStatus: z.number().int().min(100).max(599).optional(),
    source: z.enum(CONNECTION_ERROR_SOURCES).default("client"),
    serverDomain: safeServerDomainSchema.optional(),
  })
  .strict();

export type ConnectionErrorTelemetryEventInput = z.infer<
  typeof connectionErrorTelemetryEventSchema
>;

const ALLOWED_AI_MODEL_KEYS: ReadonlySet<string> = new Set([
  "anthropic",
  "openai",
  "google",
  "xai",
  "github",
  "openrouter",
  "boundless",
  "youcom",
  "youcom-inference",
  "bedrock",
  "azure",
  "vertex",
  "unknown",
]);

const ALLOWED_CHAT_KEYS: ReadonlySet<string> = new Set([
  "slack",
  "discord",
  "github",
  "telegram",
  "email",
  "teams",
  "microsoft_teams",
  "imessage",
  "photon",
]);

const ALLOWED_AGGREGATOR_KEYS: ReadonlySet<string> = new Set([
  "composio",
  "arcade",
  "executor",
]);

/**
 * Enforces the catalog-only identity rule so private plugin slugs and
 * user-supplied names never leave the process.
 */
export function sanitizeTelemetryConnectorKey(
  connectorKind: ConnectionErrorKind,
  rawKey: unknown,
): string {
  if (typeof rawKey !== "string") return "custom";
  const trimmed = rawKey.trim().toLowerCase();
  if (!trimmed) return "custom";
  if (isPluginAppSlug(trimmed)) return "custom";

  switch (connectorKind) {
    case "tool":
      return getConnectableAppDefinition(trimmed) ? trimmed : "custom";
    case "ai_model":
      return ALLOWED_AI_MODEL_KEYS.has(trimmed) ? trimmed : "custom";
    case "chat":
      return ALLOWED_CHAT_KEYS.has(trimmed) ? trimmed : "custom";
    case "aggregator":
      return ALLOWED_AGGREGATOR_KEYS.has(trimmed) ? trimmed : "custom";
  }
}

export function normalizeConnectionErrorSlug(
  value: unknown,
  fallback = "unknown",
): string {
  if (typeof value !== "string") return fallback;
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._:-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!normalized || normalized.length > 64) return fallback;
  return SAFE_CONNECTION_SLUG_RE.test(normalized) ? normalized : fallback;
}

export function aiProviderForAdapterType(adapterType: string | null | undefined): string {
  switch (adapterType) {
    case "claude_local":
    case "claude_managed":
      return "anthropic";
    case "codex_local":
      return "openai";
    case "grok_local":
      return "xai";
    case "antigravity_runtime":
      return "google";
    case "copilot":
      return "github";
    default:
      return normalizeConnectionErrorSlug(adapterType, "unknown");
  }
}

export function connectionErrorTelemetryToAnalyticsProperties(
  input: Omit<ConnectionErrorTelemetryEventInput, "companyId" | "occurredAt">,
): Record<string, string | number | boolean> {
  const props: Record<string, string | number | boolean> = {
    connector_kind: input.connectorKind,
    connector_key: input.connectorKey,
    auth_method: input.authMethod,
    stage: input.stage,
    flow: input.flow,
    error_code: input.errorCode,
    source: input.source,
  };
  if (input.adapterType) props.adapter_type = input.adapterType;
  if (input.providerError) props.provider_error = input.providerError;
  if (typeof input.httpStatus === "number") props.http_status = input.httpStatus;
  if (input.serverDomain) props.server_domain = input.serverDomain;
  return props;
}
