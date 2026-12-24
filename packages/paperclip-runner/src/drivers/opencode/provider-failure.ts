import { createProviderFailure } from "../provider-failure.js";

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * OpenCode reports some upstream failures as an `UnknownError` whose message is
 * the provider's JSON error, for example OpenRouter's
 * `{"code":502,"message":"...","metadata":{"error_type":"provider_unavailable"}}`.
 * Read its status, type and message instead of presenting the raw body.
 */
function providerErrorEnvelope(message: string): { message?: string; httpStatus?: unknown; providerCode?: unknown } {
  if (message.length > 16_000) return {};
  let response: Record<string, unknown>;
  try { response = record(JSON.parse(message)); } catch { return {}; }
  const detail = Object.keys(record(response.error)).length ? record(response.error) : response;
  return {
    message: typeof detail.message === "string" && detail.message.trim() ? detail.message : undefined,
    httpStatus: detail.code,
    providerCode: record(detail.metadata).error_type ?? (typeof detail.code === "string" ? detail.code : undefined),
  };
}

// OpenRouter reports an unknown model ID as "<id> is not a valid model ID".
const MODEL_UNAVAILABLE = /not a valid model|model_not_found|model[^\n]*(?:does not exist|not found|not supported)/i;
const CONTEXT_OVERFLOW =
  /\b(?:context[_\s-]?length[_\s-]?exceeded|prompt is too long|input is too long|maximum context length|context window(?: is)? (?:full|exceeded)|request is too large for this model|conversation(?: is)? too long)\b/i;

export function isOpenCodeContextOverflowError(error: Record<string, unknown>): boolean {
  if (error.name === "ContextOverflowError") return true;
  const data = record(error.data);
  if (data.code === "context_length_exceeded") return true;
  const responseEnvelope = typeof data.responseBody === "string" ? providerErrorEnvelope(data.responseBody) : {};
  if (responseEnvelope.providerCode === "context_length_exceeded") return true;
  const haystack = [
    typeof error.message === "string" ? error.message : "",
    typeof data.message === "string" ? data.message : "",
    responseEnvelope.message ?? "",
  ].filter(Boolean).join("\n");
  return CONTEXT_OVERFLOW.test(haystack);
}

export function openCodeProviderFailure(error: Record<string, unknown>, provider: string,
  environment: NodeJS.ProcessEnv = {}) {
  const data = error.data && typeof error.data === "object" ? error.data as Record<string, unknown> : {};
  const message = typeof data.message === "string" ? data.message : error.message;
  if (typeof message !== "string") return null;
  const envelope = providerErrorEnvelope(message);
  const responseEnvelope = typeof data.responseBody === "string" ? providerErrorEnvelope(data.responseBody) : {};
  const contextOverflow = isOpenCodeContextOverflowError(error);
  return createProviderFailure({ provider, phase: "turn", message: envelope.message ?? message,
    httpStatus: data.statusCode ?? envelope.httpStatus ?? responseEnvelope.httpStatus,
    providerCode: data.code ?? responseEnvelope.providerCode ?? envelope.providerCode ?? error.name, requestId: data.requestID,
    category: error.name === "ProviderAuthError" ? "authentication"
      : contextOverflow ? "invalid_request"
      : data.isRetryable !== true && MODEL_UNAVAILABLE.test(envelope.message ?? message) ? "model_unavailable" : undefined,
    environment });
}
