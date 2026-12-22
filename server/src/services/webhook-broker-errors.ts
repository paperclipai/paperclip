import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { redactSensitiveText } from "../redaction.js";
import { SECRET_LIKE_CONFIG_KEY_PATTERN } from "./managed-config.js";
import { PaperclipCloudConnectorError } from "./paperclip-cloud-connector.js";
import { PluginWorkerUnavailableError } from "./plugin-worker-unavailable-error.js";

const REDACTED_MARKER = "[REDACTED]";

const SENSITIVE_RPC_KEY_PATTERN =
  /^(?:access[-_]?token|refresh[-_]?token|signing[-_]?secret|webhook[-_]?secret|project[-_]?secret|bot[-_]?token|client[-_]?secret|private[-_]?key|raw[-_]?body|signature|receipt[-_]?jws|ack[-_]?receipt[-_]?jws|broker[-_]?event[-_]?jws|authorization|sealed|ct|iv|epk|cipher|ciphertext|proof|code)$/i;

const OPERATOR_SECRET_FIELD_KEYS = new Set([
  "signingSecret",
  "botToken",
  "webhookSecret",
  "accessToken",
  "refreshToken",
  "projectSecret",
  "clientSecret",
  "privateKey",
  "apiSecret",
  "apiKey",
]);

export function payloadContainsOperatorSecret(value: unknown, depth = 0): boolean {
  if (depth > 6 || !value || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => payloadContainsOperatorSecret(item, depth + 1));
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (OPERATOR_SECRET_FIELD_KEYS.has(key) && child !== undefined && child !== null) return true;
    if (payloadContainsOperatorSecret(child, depth + 1)) return true;
  }
  return false;
}

const ALLOWED_CONNECTOR_ERROR_CODES = new Set([
  "CONNECTOR_UNAVAILABLE",
  "CONNECTOR_REQUEST_FAILED",
  "CONNECTOR_BAD_RESPONSE",
  "REAUTHORIZATION_REQUIRED",
  "CONNECTOR_CONFIG_INVALID",
  "CONNECTOR_BINDING_MISMATCH",
]);

const ALLOWED_BROKER_REJECTION_REASONS = new Set([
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
  "SLACK_ENROLLMENT_GENERATION_CHANGED",
  "SLACK_ENROLLMENT_IDENTITY_CHANGED",
  "SLACK_ENROLLMENT_CHANGED",
  "SLACK_ENROLLMENT_UNSETTLED",
  "SLACK_ENROLLMENT_DISABLED",
  "SLACK_COMPANY_MISMATCH",
  "SLACK_EVENTS_UNAVAILABLE",
  "SLACK_FORM_SUBJECT_CHANGED",
  "SLACK_FORM_INSTANCE_CHANGED",
  "SLACK_FORM_ENROLLMENT_CHANGED",
  "SLACK_FORM_CREDENTIAL_CHANGED",
  "SLACK_FORM_RETIREMENT_CHANGED",
  "SLACK_FORM_RETIREMENT_PROOF_MISSING",
  "SLACK_FORM_CUSTODY_CHANGED",
  "SLACK_FORM_RETIREMENT_SIGNER_UNAVAILABLE",
  "SLACK_FORM_CANONICAL_FACT_CHANGED",
  "SLACK_FORM_CANONICAL_FACT_BUDGET_CHANGED",
  "SLACK_FORM_CANONICAL_FACT_PENDING",
]);

const UNKNOWN_BROKER_REASON = "UNKNOWN_BROKER_ERROR";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isSensitiveRpcKey(key: string): boolean {
  return SENSITIVE_RPC_KEY_PATTERN.test(key) || SECRET_LIKE_CONFIG_KEY_PATTERN.test(key);
}

/**
 * Recursively redact secret-bearing fields (webhook signing secrets, access
 * tokens, form/bot tokens, raw bodies, signatures, JWS receipts, sealed blobs)
 * before any host-side diagnostic logging.
 */
export function redactWebhookBrokerRpcPayload(value: unknown, depth = 0): unknown {
  if (depth > 8) return REDACTED_MARKER;
  if (typeof value === "string") {
    return redactSensitiveText(value);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 50).map((entry) => redactWebhookBrokerRpcPayload(entry, depth + 1));
  }
  if (!isRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    out[key] = isSensitiveRpcKey(key)
      ? REDACTED_MARKER
      : redactWebhookBrokerRpcPayload(child, depth + 1);
  }
  return out;
}

/**
 * Convert an untrusted plugin worker RPC failure into a fixed-code,
 * secret-free `PaperclipCloudConnectorError`. Never echoes raw worker text or
 * request payloads.
 */
export function normalizeWebhookBrokerError(
  error: unknown,
  operation: string,
): PaperclipCloudConnectorError {
  if (error instanceof PaperclipCloudConnectorError) return error;
  if (error instanceof PluginWorkerUnavailableError) {
    return new PaperclipCloudConnectorError(
      `Webhook broker plugin is unavailable (operation=${operation})`,
      "CONNECTOR_UNAVAILABLE",
    );
  }
  if (error instanceof JsonRpcCallError) {
    if (
      error.code === PLUGIN_RPC_ERROR_CODES.TIMEOUT
      || error.code === PLUGIN_RPC_ERROR_CODES.WORKER_UNAVAILABLE
    ) {
      return new PaperclipCloudConnectorError(
        `Webhook broker plugin is unavailable (operation=${operation})`,
        "CONNECTOR_UNAVAILABLE",
      );
    }
    const data = isRecord(error.data) ? error.data : null;
    const rawStatus = data && typeof data.status === "number" && Number.isSafeInteger(data.status)
      && data.status >= 100 && data.status <= 599
      ? data.status
      : undefined;
    const parsedRetryAt = data
      ? typeof data.retryAt === "number" && Number.isFinite(data.retryAt) && data.retryAt > 0
        ? data.retryAt
        : typeof data.retryAt === "string"
          ? Date.parse(data.retryAt)
          : Number.NaN
      : Number.NaN;
    const rawRetryAt = Number.isFinite(parsedRetryAt) && parsedRetryAt > 0
      ? parsedRetryAt
      : undefined;
    const rawReason = data && typeof data.brokerReason === "string" && ALLOWED_BROKER_REJECTION_REASONS.has(data.brokerReason)
      ? data.brokerReason
      : UNKNOWN_BROKER_REASON;
    const candidateCode = data
      ? typeof data.code === "string"
        ? data.code
        : typeof data.brokerErrorCode === "string"
          ? data.brokerErrorCode
          : undefined
      : undefined;
    const rawCode = candidateCode && ALLOWED_CONNECTOR_ERROR_CODES.has(candidateCode)
      ? candidateCode
      : rawStatus === 409
        ? "REAUTHORIZATION_REQUIRED"
        : rawStatus !== undefined
          ? "CONNECTOR_REQUEST_FAILED"
          : "CONNECTOR_UNAVAILABLE";
    return new PaperclipCloudConnectorError(
      `Webhook broker plugin rejected the request (operation=${operation}, status=${rawStatus ?? "unknown"}, reason=${rawReason})`,
      rawCode,
      rawStatus,
      rawRetryAt,
      rawStatus !== undefined ? rawReason : undefined,
    );
  }
  return new PaperclipCloudConnectorError(
    `Webhook broker plugin is unavailable (operation=${operation})`,
    "CONNECTOR_UNAVAILABLE",
  );
}
