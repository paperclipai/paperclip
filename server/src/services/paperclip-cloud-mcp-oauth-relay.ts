export type PaperclipCloudMcpOAuthRelayConfig = {
  version: 1;
  callbackUrl: string;
  clientMetadataUrl: string | null;
};

export type PaperclipCloudMcpOAuthRelaySession = {
  state: string;
  callbackUrl: string;
  expiresAt: string;
};

export type SealedMcpOAuthRelayCallback = {
  v: 1;
  kind: "mcp_oauth_callback";
  redirectUri: string;
  code?: string;
  error?: string;
  iss?: string;
  subject: string;
  companyId: string;
  instanceId: string;
  environment: string;
  provider: "mcp";
  profile: "mcp.oauth_relay";
  scopes: string[];
};

export type PaperclipCloudMcpOAuthRelayClient = {
  getConfig(): Promise<PaperclipCloudMcpOAuthRelayConfig | null>;
  startSession(values: {
    subject: string;
    companyId: string;
    returnUri: string;
    returnState: string;
  }): Promise<PaperclipCloudMcpOAuthRelaySession>;
  claim(values: {
    subject: string;
    companyId: string;
    claimId: string;
    redemptionId: string;
  }): Promise<SealedMcpOAuthRelayCallback>;
};

const MCP_OAUTH_RELAY_CALLBACK_PATH = "/v1/connector/oauth/mcp/callback";
const MCP_OAUTH_RELAY_CLIENT_METADATA_PATH = "/v1/connector/oauth/mcp/client-metadata";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function sameStringSet(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value)
    && value.every((item) => typeof item === "string")
    && value.length === expected.length
    && expected.every((item) => value.includes(item));
}

function isExactCleanUrl(raw: string, expectedUrl: string): boolean {
  try {
    const parsed = new URL(raw);
    return (
      parsed.toString() === expectedUrl
      && !parsed.username
      && !parsed.password
      && !parsed.search
      && !parsed.hash
    );
  } catch {
    return false;
  }
}

export function expectedMcpOAuthRelayCallbackUrl(brokerOrigin: string): string {
  return `${brokerOrigin}${MCP_OAUTH_RELAY_CALLBACK_PATH}`;
}

export function parseMcpOAuthRelayConfig(
  value: unknown,
  expectedBrokerOrigin: string,
): PaperclipCloudMcpOAuthRelayConfig | null {
  if (!isRecord(value) || value.version !== 1 || typeof value.callbackUrl !== "string") {
    return null;
  }
  const expectedCallbackUrl = expectedMcpOAuthRelayCallbackUrl(expectedBrokerOrigin);
  if (!isExactCleanUrl(value.callbackUrl, expectedCallbackUrl)) {
    return null;
  }
  const expectedMetadataUrl = `${expectedBrokerOrigin}${MCP_OAUTH_RELAY_CLIENT_METADATA_PATH}`;
  const clientMetadataUrl =
    typeof value.clientMetadataUrl === "string"
    && isExactCleanUrl(value.clientMetadataUrl, expectedMetadataUrl)
      ? expectedMetadataUrl
      : null;
  return {
    version: 1,
    callbackUrl: expectedCallbackUrl,
    clientMetadataUrl,
  };
}

export function parseMcpOAuthRelaySessionResponse(
  response: Record<string, unknown>,
  expectedBrokerOrigin: string,
): PaperclipCloudMcpOAuthRelaySession | null {
  if (
    typeof response.state !== "string"
    || response.state.length < 16
    || response.state.length > 512
    || !/^[A-Za-z0-9_-]+$/.test(response.state)
    || typeof response.callbackUrl !== "string"
    || typeof response.expiresAt !== "string"
  ) {
    return null;
  }
  const expectedCallbackUrl = expectedMcpOAuthRelayCallbackUrl(expectedBrokerOrigin);
  if (!isExactCleanUrl(response.callbackUrl, expectedCallbackUrl)) {
    return null;
  }
  return {
    state: response.state,
    callbackUrl: expectedCallbackUrl,
    expiresAt: response.expiresAt,
  };
}

export function parseSealedMcpOAuthRelayCallback(
  opened: unknown,
  expected: {
    instanceId: string;
    environment: string;
    subject: string;
    companyId: string;
    brokerOrigin: string;
  },
): SealedMcpOAuthRelayCallback | null {
  const expectedCallbackUrl = expectedMcpOAuthRelayCallbackUrl(expected.brokerOrigin);
  if (
    !isRecord(opened)
    || opened.v !== 1
    || opened.kind !== "mcp_oauth_callback"
    || opened.instanceId !== expected.instanceId
    || opened.environment !== expected.environment
    || opened.subject !== expected.subject
    || opened.companyId !== expected.companyId
    || opened.provider !== "mcp"
    || opened.profile !== "mcp.oauth_relay"
    || !sameStringSet(opened.scopes, [])
    || opened.redirectUri !== expectedCallbackUrl
    || (opened.code !== undefined && (typeof opened.code !== "string" || opened.code.length === 0 || opened.code.length > 4_096))
    || (opened.error !== undefined && (typeof opened.error !== "string" || opened.error.length === 0 || opened.error.length > 200))
    || (opened.iss !== undefined && (typeof opened.iss !== "string" || opened.iss.length === 0 || opened.iss.length > 2_048))
  ) {
    return null;
  }
  return opened as SealedMcpOAuthRelayCallback;
}
