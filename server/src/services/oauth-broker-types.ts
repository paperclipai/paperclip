import {
  appDefinitionForDeployment,
  DEFAULT_OWNERSHIP_AVAILABILITY,
  GOOGLE_WORKSPACE_CONNECTOR_PROFILES,
  googleWorkspaceProfileWithinSubmittedScopes,
  isGoogleWorkspaceConnectorProfileId,
  type AppDefinition,
  type AsanaConnectorProfileId,
  type BufferConnectorProfileId,
  type DreamdataConnectorProfileId,
  type GitHubConnectorProfileId,
  type GoogleWorkspaceConnectorProfileId,
  type LinkedInConnectorProfileId,
  type ToolOAuthHandoff,
} from "@paperclipai/shared";
import type {
  PaperclipCloudMcpOAuthRelayClient,
  PaperclipCloudMcpOAuthRelayConfig,
  PaperclipCloudMcpOAuthRelaySession,
  SealedMcpOAuthRelayCallback,
} from "./paperclip-cloud-mcp-oauth-relay.js";

export type {
  PaperclipCloudMcpOAuthRelayClient,
  PaperclipCloudMcpOAuthRelayConfig,
  PaperclipCloudMcpOAuthRelaySession,
  SealedMcpOAuthRelayCallback,
};

export const LEGACY_OAUTH_BROKER_ID = "legacy";

export const GMAIL_CONNECTOR_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/gmail.compose",
] as const;
export { GOOGLE_WORKSPACE_CONNECTOR_PROFILES };

export type PaperclipCloudConnectorEnvironment =
  | "development"
  | "test"
  | "staging"
  | "production";

export type PaperclipCloudConnectorProfileId =
  | GoogleWorkspaceConnectorProfileId
  | GitHubConnectorProfileId
  | AsanaConnectorProfileId
  | BufferConnectorProfileId
  | DreamdataConnectorProfileId
  | LinkedInConnectorProfileId
  | "slack.manager"
  | "github.bot"
  | "tailscale.tailnet";

export type PaperclipCloudConnectorProvider =
  | "google"
  | "github"
  | "asana"
  | "buffer"
  | "dreamdata"
  | "linkedin"
  | "slack"
  | "imessage-photon"
  | "tailscale";

export type SealedConnectorCredentials = {
  v: 1;
  accessToken: string;
  refreshToken: string | null;
  tokenType: string;
  accessTokenExpiresAt: string | null;
  refreshTokenExpiresAt: string | null;
  scopes: string[];
  subject: string;
  companyId: string;
  instanceId: string;
  environment: PaperclipCloudConnectorEnvironment;
  provider: PaperclipCloudConnectorProvider;
  profile: string;
  appSlug?: string;
  slackManager?: {
    appId: string;
    workspaceId: string;
    workspaceName: string;
    userId: string;
  };
};

export type SealedGmailCredentials = SealedConnectorCredentials & {
  provider: "google";
};
export type SealedGoogleWorkspaceCredentials = SealedGmailCredentials;

export type SealedConnectorEvents = {
  v: 1;
  instanceId: string;
  environment: PaperclipCloudConnectorEnvironment;
  leaseId: string;
  events: Array<{
    id: string;
    provider: "github" | "slack" | "imessage-photon";
    event: string;
    action: string | null;
    installationId: string | null;
    repositoryId: string | null;
    payload: Record<string, unknown>;
    createdAt: string;
    bindingIds: string[];
  }>;
};

export const PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES = [
  "revoked",
  "other_connections_remain",
  "provider_revocation_failed",
  "binding_not_known",
  "provider_revocation_disabled",
  "revocation_in_progress",
] as const;
export type PaperclipCloudGrantRevocationOutcome =
  (typeof PAPERCLIP_CLOUD_GRANT_REVOCATION_OUTCOMES)[number];

/** Stable public code/status with only allowlisted broker diagnostics. */
export class PaperclipCloudConnectorError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly status?: number,
    readonly retryAt?: number,
    readonly brokerReason?: string,
  ) {
    super(message);
    this.name = "PaperclipCloudConnectorError";
  }
}

export interface PaperclipCloudConnector {
  readonly brokerId?: string;
  instanceIdentity?: () => Readonly<{
    instanceId: string;
    environment: PaperclipCloudConnectorEnvironment;
  }>;
  readCapabilities?: () => Promise<{
    profiles: PaperclipCloudConnectorProfileId[];
    confirmed: boolean;
  }>;
  getCapabilities(): Promise<PaperclipCloudConnectorProfileId[]>;
  getInstanceStatus(): Promise<"active" | "suspended" | "removed">;
  getConfirmedInstanceStatus(): Promise<
    "active" | "suspended" | "removed" | "unknown_instance"
  >;
  getSlackManagerAppId(): Promise<string | null>;
  mcpOAuthRelay?: PaperclipCloudMcpOAuthRelayClient;
  startAuthorization(values: {
    subject: string;
    companyId: string;
    profile?: PaperclipCloudConnectorProfileId;
    scopes?: string[];
    returnUri: string;
    returnState: string;
  }): Promise<{
    authorizationUrl: string;
    expiresAt: string;
    handoff?: ToolOAuthHandoff;
  }>;
  claim(values: {
    subject: string;
    companyId: string;
    profile?: PaperclipCloudConnectorProfileId;
    scopes?: string[];
    claimId: string;
    redemptionId: string;
  }): Promise<SealedConnectorCredentials>;
  refresh(values: {
    subject: string;
    companyId: string;
    profile?: PaperclipCloudConnectorProfileId;
    refreshToken: string;
  }): Promise<SealedConnectorCredentials>;
  revoke(values: {
    subject: string;
    companyId: string;
    profile?: PaperclipCloudConnectorProfileId;
    token: string;
    timeoutMs?: number;
  }): Promise<{ outcome?: PaperclipCloudGrantRevocationOutcome }>;
  /** Optional seam for explicit test connectors exercising webhook binding sync. */
  setWebhookBinding(values: {
    subject: string;
    companyId: string;
    id: string;
    installationId: string;
    connectionId: string;
    grantId: string;
    active: boolean;
    accessToken?: string;
  }): Promise<void>;
}

/** Accept persisted Paperclip ID-era records while all new records use the Cloud strategy. */
export function isPaperclipCloudConnectorStrategy(value: unknown): boolean {
  return (
    value === "paperclip_cloud_connector" || value === "paperclip_id_connector"
  );
}

export function paperclipCloudConnectorConsentAllowed(profile: string): boolean {
  return (
    !isGoogleWorkspaceConnectorProfileId(profile) ||
    googleWorkspaceProfileWithinSubmittedScopes(profile)
  );
}

/** Use the same signed instance profiles for catalog display and setup validation. */
export function appWithPaperclipCloudConnectorAvailability(
  app: AppDefinition,
  profiles: readonly string[],
  cloudHosted: boolean,
  options?: { brokerManagedProfiles?: boolean },
): AppDefinition {
  const enabledProfiles = new Set(profiles);
  const allowBrokerProfiles = options?.brokerManagedProfiles === true;
  const methods = appDefinitionForDeployment(app, {
    oauthBrokerAvailable: cloudHosted || allowBrokerProfiles,
  }).methods.filter(
    (method) =>
      !isPaperclipCloudConnectorStrategy(method.oauthStrategy) ||
      Boolean(
        method.connectorProfile &&
          enabledProfiles.has(method.connectorProfile) &&
          (allowBrokerProfiles ||
            paperclipCloudConnectorConsentAllowed(method.connectorProfile)),
      ),
  );
  return {
    ...app,
    methods,
    ownershipAvailability: {
      ...DEFAULT_OWNERSHIP_AVAILABILITY,
      ...app.ownershipAvailability,
      platform_shared: methods.some((method) =>
        isPaperclipCloudConnectorStrategy(method.oauthStrategy),
      ),
    },
  };
}
