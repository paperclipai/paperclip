/**
 * Structured error codes emitted with HTTP 502 when a remote MCP server, OAuth
 * authorization server, or remote HTTP target fails — rather than Paperclip
 * itself being unavailable.
 *
 * Shared between the server failure sanitizer and the UI error classifier so
 * both layers agree on which structured 502 responses are upstream failures
 * versus Paperclip outages, and which of those failures are retryable.
 */
export const UPSTREAM_MCP_OAUTH_FAILURE_CODES = [
  "mcp_remote_http_error",
  "mcp_catalog_error",
  "mcp_catalog_invalid",
  "mcp_catalog_pagination",
  "mcp_skills_list_invalid",
  "oauth_dynamic_client_registration_failed",
  "oauth_dcr_response_invalid",
  "oauth_metadata_failed",
  "oauth_redirect_rejected",
  "oauth_redirect_limit",
  "oauth_token_exchange_failed",
  "oauth_access_token_missing",
] as const;

export type UpstreamMcpOAuthFailureCode =
  (typeof UPSTREAM_MCP_OAUTH_FAILURE_CODES)[number];

export const UPSTREAM_REMOTE_HTTP_FAILURE_CODES = [
  "remote_http_dns_failed",
  "remote_http_connect_failed",
  "remote_http_response_timeout",
] as const;

export type UpstreamRemoteHttpFailureCode =
  (typeof UPSTREAM_REMOTE_HTTP_FAILURE_CODES)[number];

export const UPSTREAM_BAD_GATEWAY_FAILURE_CODES: ReadonlySet<string> = new Set([
  ...UPSTREAM_MCP_OAUTH_FAILURE_CODES,
  ...UPSTREAM_REMOTE_HTTP_FAILURE_CODES,
]);

export const NON_RETRYABLE_UPSTREAM_BAD_GATEWAY_CODES: ReadonlySet<string> = new Set([
  "oauth_dcr_response_invalid",
  "oauth_redirect_rejected",
  "oauth_redirect_limit",
  "mcp_catalog_invalid",
  "mcp_catalog_pagination",
  "mcp_skills_list_invalid",
]);

export const RETRYABLE_OAUTH_PROVIDER_ERRORS: ReadonlySet<string> = new Set([
  "server_error",
  "temporarily_unavailable",
]);

export const TRANSIENT_UPSTREAM_HTTP_STATUSES: ReadonlySet<number> = new Set([408, 425, 429]);

export interface UpstreamFailureRetryContext {
  providerError?: string | null;
  status?: number | null;
}

export function isUpstreamBadGatewayFailureCode(
  code: string | null | undefined,
): boolean {
  return typeof code === "string" && UPSTREAM_BAD_GATEWAY_FAILURE_CODES.has(code);
}

export function isTransientUpstreamHttpStatus(
  status: number | null | undefined,
): boolean {
  return (
    typeof status === "number"
    && Number.isFinite(status)
    && (status >= 500 || TRANSIENT_UPSTREAM_HTTP_STATUSES.has(status))
  );
}

/**
 * Decide whether a structured upstream HTTP 502 failure is likely transient (so
 * retrying the same request later can succeed) versus a configuration, policy,
 * or protocol rejection that requires changing inputs or provider settings.
 */
export function isRetryableUpstreamFailure(
  codeOrCodes: string | readonly string[],
  context?: UpstreamFailureRetryContext,
): boolean {
  const codes = (Array.isArray(codeOrCodes) ? codeOrCodes : [codeOrCodes])
    .filter((code) => isUpstreamBadGatewayFailureCode(code));
  if (codes.some((code) => NON_RETRYABLE_UPSTREAM_BAD_GATEWAY_CODES.has(code))) {
    return false;
  }
  const providerError = typeof context?.providerError === "string"
    ? context.providerError.trim() || null
    : null;
  const upstreamStatus = typeof context?.status === "number" && Number.isFinite(context.status)
    ? context.status
    : null;
  if (providerError && RETRYABLE_OAUTH_PROVIDER_ERRORS.has(providerError)) return true;
  if (isTransientUpstreamHttpStatus(upstreamStatus)) return true;
  if (codes.includes("oauth_dynamic_client_registration_failed")) return false;
  if (upstreamStatus !== null && upstreamStatus >= 400 && upstreamStatus < 500) {
    return false;
  }
  return true;
}
