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
