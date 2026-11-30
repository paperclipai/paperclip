/**
 * Structured error codes emitted with HTTP 502 when a remote MCP server, OAuth
 * authorization server, or remote HTTP target fails — rather than Paperclip
 * itself being unavailable.
 *
 * Shared between the server failure sanitizer and the UI error classifier so
 * both layers agree on which structured 502 responses are upstream failures
 * versus Paperclip outages.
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

export function isUpstreamBadGatewayFailureCode(
  code: string | null | undefined,
): boolean {
  return typeof code === "string" && UPSTREAM_BAD_GATEWAY_FAILURE_CODES.has(code);
}
