export const DREAMDATA_CONNECTOR_PROFILE_ID = "dreamdata.mcp" as const;
export type DreamdataConnectorProfileId = typeof DREAMDATA_CONNECTOR_PROFILE_ID;

export const DREAMDATA_MCP_URL = "https://mcp.dreamdata.io/mcp";
export const DREAMDATA_MCP_DISCOVERY_URL =
  "https://mcp.dreamdata.io/.well-known/oauth-protected-resource/mcp";
export const DREAMDATA_ISSUER_URL = "https://authenticate.dreamdata.io/oauth/2.1";
export const DREAMDATA_AUTHORIZATION_URL =
  "https://authenticate.dreamdata.io/oauth/2.1/authorize";
export const DREAMDATA_TOKEN_URL = "https://authenticate.dreamdata.io/oauth/2.1/token";
export const DREAMDATA_CONNECTOR_SCOPES = [
  "read",
  "reports:write",
  "audiences:write",
  "dashboards:write",
] as const;

export function isDreamdataConnectorProfileId(
  value: string,
): value is DreamdataConnectorProfileId {
  return value === DREAMDATA_CONNECTOR_PROFILE_ID;
}
