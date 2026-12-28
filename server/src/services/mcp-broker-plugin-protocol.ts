import {
  JsonRpcCallError,
  PLUGIN_RPC_ERROR_CODES,
  mcpBrokerErrorData,
} from "@paperclipai/plugin-sdk";
import {
  CloudStackJwsError,
  type CloudStackEnvironment,
} from "./cloud-stack-jws.js";
import { PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";

export const MCP_BROKER_DEFAULT_TIMEOUT_MS = 15_000;
export const MCP_BROKER_MIN_TIMEOUT_MS = 100;
export const MCP_BROKER_MAX_TIMEOUT_MS = 30_000;
export const MCP_REVOCATION_MAX_BINDING_BYTES = 256 * 1024;
export const MCP_SUBSCRIPTION_AUTHORITY_MAX_BINDING_BYTES = 28_000;

export type McpBrokerIdentity = Readonly<{
  instanceId: string;
  environment: CloudStackEnvironment;
  brokerBaseUrl: string | null;
  credentialGeneration: string | null;
  pluginId: string;
  pluginKey: string;
  processToken: symbol | null;
}>;

const VALID_ENVIRONMENTS = new Set<CloudStackEnvironment>(["development", "test", "staging", "production"]);
const PERMANENT_UNSUPPORTED_STATUSES = new Set([404, 405, 501]);

const ALLOWED_MCP_BROKER_ERROR_CODES = new Set([
  "CONNECTOR_UNAVAILABLE",
  "CONNECTOR_REQUEST_FAILED",
  "CONNECTOR_BAD_RESPONSE",
  "REAUTHORIZATION_REQUIRED",
  "CONNECTOR_CONFIG_INVALID",
  "CONNECTOR_CONFIG_INCOMPLETE",
]);

const ALLOWED_MCP_BROKER_REJECTION_REASONS = new Set([
  "RETURN_ORIGIN_NOT_ENROLLED",
  "INVALID_RETURN_URI",
  "INVALID_REQUEST",
  "UNKNOWN_INSTANCE",
  "INSTANCE_APPROVAL_REQUIRED",
  "INSTANCE_SUSPENDED",
  "ENVIRONMENT_MISMATCH",
  "PROFILE_NOT_AVAILABLE",
  "PROFILE_NOT_ELIGIBLE",
  "CLAIM_NOT_AVAILABLE",
  "REQUEST_EXPIRED",
  "REQUEST_REPLAYED",
  "SIGNATURE_REJECTED",
  "AUDIENCE_MISMATCH",
  "OPERATION_MISMATCH",
  "PAYLOAD_MISMATCH",
  "MALFORMED_REQUEST",
  "UNSUPPORTED_ALGORITHM",
  "RATE_LIMITED",
  "PROVIDER_OPERATION_FAILED",
  "PROVIDER_REAUTHORIZATION_REQUIRED",
  "REVOCATION_NOT_AVAILABLE",
  "PROVIDER_CLOUD_ONLY",
]);

const UNKNOWN_BROKER_REASON = "UNKNOWN_BROKER_ERROR";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isLoopback(hostname: string): boolean {
  return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1" || hostname === "[::1]";
}

export function clampTimeoutMs(timeoutMs?: number): number {
  if (timeoutMs === undefined || !Number.isFinite(timeoutMs)) {
    return MCP_BROKER_DEFAULT_TIMEOUT_MS;
  }
  return Math.min(
    MCP_BROKER_MAX_TIMEOUT_MS,
    Math.max(MCP_BROKER_MIN_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
}

export function badBrokerResponse(): CloudStackJwsError {
  return new CloudStackJwsError(
    "MCP broker plugin returned an invalid response",
    "CONNECTOR_BAD_RESPONSE",
  );
}

export function assertNonEmptyString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new CloudStackJwsError(`Invalid ${label}`, "CONNECTOR_CONFIG_INVALID");
  }
  return value;
}

export function isPermanentIdentityUnsupportedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  if (error instanceof JsonRpcCallError && error.code === PLUGIN_RPC_ERROR_CODES.METHOD_NOT_IMPLEMENTED) {
    return true;
  }
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" && PERMANENT_UNSUPPORTED_STATUSES.has(status);
}

/**
 * Convert an MCP broker plugin RPC failure into a fixed-code, secret-free
 * `CloudStackJwsError`. Never echoes raw worker messages, keys, or tokens.
 */
export function normalizeMcpBrokerError(
  error: unknown,
  operation: string,
): CloudStackJwsError {
  if (error instanceof CloudStackJwsError) return error;
  if (error instanceof PluginWorkerUnavailableError) {
    return new CloudStackJwsError(
      `MCP broker plugin is unavailable (operation=${operation})`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  if (error instanceof JsonRpcCallError) {
    if (
      error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT
      || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE
    ) {
      return new CloudStackJwsError(
        `MCP broker plugin is unavailable (operation=${operation})`,
        "CONNECTOR_UNAVAILABLE",
      );
    }
    const parsed = mcpBrokerErrorData(error.data);
    const rawStatus = parsed?.status;
    const rawRetryAt = parsed?.retryAt;
    const rawReason = parsed?.brokerReason && ALLOWED_MCP_BROKER_REJECTION_REASONS.has(parsed.brokerReason)
      ? parsed.brokerReason
      : UNKNOWN_BROKER_REASON;
    const rawCode = parsed?.brokerErrorCode && ALLOWED_MCP_BROKER_ERROR_CODES.has(parsed.brokerErrorCode)
      ? parsed.brokerErrorCode
      : rawStatus === 409
        ? "REAUTHORIZATION_REQUIRED"
        : rawStatus !== undefined
          ? "CONNECTOR_REQUEST_FAILED"
          : "CONNECTOR_UNAVAILABLE";
    return new CloudStackJwsError(
      `MCP broker plugin rejected the request (operation=${operation}, status=${rawStatus ?? "unknown"}, reason=${rawReason})`,
      rawCode,
      rawStatus,
      rawRetryAt,
      rawStatus !== undefined ? rawReason : undefined,
    );
  }
  return new CloudStackJwsError(
    `MCP broker plugin is unavailable (operation=${operation})`,
    "CONNECTOR_UNAVAILABLE",
  );
}

function parseBrokerBaseUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) {
    throw badBrokerResponse();
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw badBrokerResponse();
  }
  if (
    (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback(parsed.hostname)))
    || parsed.username
    || parsed.password
    || parsed.search
    || parsed.hash
  ) {
    throw badBrokerResponse();
  }
  parsed.pathname = parsed.pathname.replace(/\/$/, "");
  return parsed.toString().replace(/\/$/, "");
}

export function parseMcpBrokerIdentityResult(
  raw: unknown,
  plugin: { pluginId: string; pluginKey: string; processToken: symbol | null },
): { configured: boolean; identity: McpBrokerIdentity | null } {
  if (!isRecord(raw) || typeof raw.configured !== "boolean") {
    throw badBrokerResponse();
  }
  if (!raw.configured) {
    return { configured: false, identity: null };
  }
  const instanceId = raw.instanceId;
  const environment = raw.environment;
  if (
    typeof instanceId !== "string"
    || instanceId.length === 0
    || instanceId.length > 200
    || typeof environment !== "string"
    || !VALID_ENVIRONMENTS.has(environment as CloudStackEnvironment)
  ) {
    throw badBrokerResponse();
  }
  const brokerBaseUrl = parseBrokerBaseUrl(raw.brokerBaseUrl);
  let credentialGeneration: string | null = null;
  if (raw.credentialGeneration !== undefined && raw.credentialGeneration !== null) {
    if (
      typeof raw.credentialGeneration !== "string"
      || raw.credentialGeneration.length === 0
      || raw.credentialGeneration.length > 256
    ) {
      throw badBrokerResponse();
    }
    credentialGeneration = raw.credentialGeneration;
  }
  return {
    configured: true,
    identity: Object.freeze({
      instanceId,
      environment: environment as CloudStackEnvironment,
      brokerBaseUrl,
      credentialGeneration,
      pluginId: plugin.pluginId,
      pluginKey: plugin.pluginKey,
      processToken: plugin.processToken,
    }),
  };
}
