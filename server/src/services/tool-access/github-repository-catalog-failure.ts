import { HttpError } from "../../errors.js";
import { providerRetryAt } from "../provider-retry-after.js";
import { RepositoryCatalogUnavailableError, findRepositoryCatalogUnavailableError } from "../repository-catalog-unavailable-error.js";

const transientStatuses = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_TRANSPORT_ERROR_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENETDOWN",
  "ESOCKETTIMEDOUT",
  "ERR_SOCKET_CONNECTION_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
]);
const SAFE_HTTP_DETAIL_CODE_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;
const SAFE_SYSTEM_ERROR_CODE_PATTERN = /^(?:E[A-Z0-9_]{2,31}|UND_ERR_[A-Z0-9_]{1,48}|ERR_[A-Z0-9_]{1,48})$/;

function readTransportFailureCode(error: unknown): string | null {
  let fallback: string | null = null;
  for (let current: unknown = error, depth = 0; current && depth < 4; current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined, depth += 1) {
    if (current instanceof HttpError) return null;
    if (typeof current !== "object") break;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && TRANSIENT_TRANSPORT_ERROR_CODES.has(code)) return code;
    if (fallback === null) {
      const name = (current as { name?: unknown }).name;
      const message = (current as { message?: unknown }).message;
      if (name === "TimeoutError") fallback = "timeout";
      else if (name === "AbortError") fallback = "abort";
      else if (current instanceof TypeError && typeof message === "string" && /fetch/i.test(message)) fallback = "fetch_failed";
    }
  }
  return fallback;
}

export function readGitHubCatalogFailureCode(error: unknown): string {
  const unavailable = findRepositoryCatalogUnavailableError(error);
  if (unavailable) return unavailable.failureCode ?? unavailable.code;
  const transportCode = readTransportFailureCode(error);
  if (transportCode) return transportCode;
  if (error instanceof HttpError) {
    const details = error.details;
    if (details && typeof details === "object" && !Array.isArray(details)) {
      const code = (details as { code?: unknown }).code;
      if (typeof code === "string" && SAFE_HTTP_DETAIL_CODE_PATTERN.test(code)) return code;
    }
    return `http_${error.status}`;
  }
  for (let current: unknown = error, depth = 0; current && depth < 4; current = typeof current === "object" ? (current as { cause?: unknown }).cause : undefined, depth += 1) {
    if (typeof current !== "object") break;
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string" && SAFE_SYSTEM_ERROR_CODE_PATTERN.test(code)) return code;
  }
  if (error instanceof TypeError) return "type_error";
  if (error instanceof SyntaxError) return "syntax_error";
  return "unknown_error";
}

export function readGitHubRepositoryCatalogTransportFailure(error: unknown): RepositoryCatalogUnavailableError | null {
  const failureCode = readTransportFailureCode(error);
  return failureCode ? new RepositoryCatalogUnavailableError(undefined, failureCode) : null;
}

export function createGitHubRepositoryCatalogTransportFailure(error: unknown): RepositoryCatalogUnavailableError {
  const transportCode = readTransportFailureCode(error);
  if (transportCode) return new RepositoryCatalogUnavailableError(undefined, transportCode);
  const code = readGitHubCatalogFailureCode(error);
  return new RepositoryCatalogUnavailableError(undefined, code === "unknown_error" || code === "type_error" ? "network_error" : code);
}

export function readGitHubRepositoryCatalogFailure(response: Pick<Response, "status" | "headers">, now = Date.now()) {
  const exhausted = response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0";
  const retryAfter = providerRetryAt(response.headers.get("retry-after"), now);
  if (!exhausted && !(response.status === 403 && retryAfter !== undefined) && !transientStatuses.has(response.status)) return null;
  const rawReset = response.headers.get("x-ratelimit-reset");
  const reset = rawReset && /^\d{1,13}$/.test(rawReset) ? Number(rawReset) * 1000 : undefined;
  const quotaReset = (exhausted || response.status === 429) && reset && reset > now
    ? Math.min(reset, now + 24 * 3600_000) : undefined;
  const retryAt = retryAfter === undefined ? quotaReset : Math.max(retryAfter, quotaReset ?? retryAfter);
  const failureCode = response.status === 403 ? "http_403_rate_limit" : `http_${response.status}`;
  return new RepositoryCatalogUnavailableError(retryAt, failureCode);
}
