export const BUFFER_CONNECTOR_PROFILE_ID = "buffer.mcp" as const;
export type BufferConnectorProfileId = typeof BUFFER_CONNECTOR_PROFILE_ID;

export const BUFFER_MCP_URL = "https://mcp.buffer.com/mcp";
export const BUFFER_AUTHORIZATION_URL = "https://auth.buffer.com/auth";
export const BUFFER_TOKEN_URL = "https://auth.buffer.com/token";
export const BUFFER_CONNECTOR_SCOPES = [
  "account:read",
  "posts:read",
  "posts:write",
  "ideas:read",
  "ideas:write",
  "offline_access",
] as const;

export function isBufferConnectorProfileId(value: string): value is BufferConnectorProfileId {
  return value === BUFFER_CONNECTOR_PROFILE_ID;
}
