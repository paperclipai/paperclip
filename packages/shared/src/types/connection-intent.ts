import type { ConnectionIntentInteraction } from "./issue.js";
import type { ToolConnection } from "./tool-access.js";
import type { AskUserQuestionsQuestion, PaperclipQuestionSetPayload } from "./issue.js";
import type { RemoteMcpConnectorId } from "../remote-mcp-connectors.js";
import type { AiAuthMethod, AiManagedConnectionSummary, AiProvider } from "../ai-connections.js";
import type { AiProviderRouting } from "../ai-provider-routing.js";

/** A saved setup's next human step. This is not an authorization grant. */
export interface ConnectionRequiredUserAction {
  kind: "authenticate" | "consent" | "enter_credentials" | "confirm_identity" | "reveal_credential";
  userId: string;
  reason: string;
  resource: { type: "connection" | "chat_endpoint" | "ai_login" | "gateway_token"; id: string; companyId: string };
  setupPath: string;
  expiresAt?: string;
  continuation?: string;
}

export type ConnectionAvailabilityState =
  | "ready"
  | "needs_user_action"
  | "available"
  | "unavailable";

/** Safe, non-secret summary of an authorized saved AI connection surfaced by connections_search. */
export interface ConnectionSearchSavedAiConnection {
  connectionId: string;
  grantId: string;
  name: string;
  provider: AiProvider;
  method: AiAuthMethod;
  ownership: "personal" | "shared";
  status: Exclude<AiManagedConnectionSummary["status"], "revoked">;
  routingKind: AiProviderRouting["kind"] | null;
}

export interface ConnectionSearchResultItem {
  service: string;
  source?: "catalog" | "configured" | "aggregator";
  aggregator?: {
    provider: RemoteMcpConnectorId;
    targetService: string;
    targetName: string;
    evidenceUrl: string | null;
    verifiedAt: string;
    readiness: "requires_provider_setup" | "requires_app_verification";
  };
  reason?: string;
  name: string;
  description: string | null;
  logoUrl: string | null;
  methods: Array<{
    key: string;
    label: string;
    auth: "oauth" | "api_key" | "none";
    /** AgentMail channel setup and tool methods support connection_request cards. */
    purpose?: "tool" | "channel" | "ai";
    /** Company-scoped setup destination for methods with a separate setup flow. */
    setupPath?: string;
    management?: {
      allowed: boolean;
      reason: string;
      operation: string;
      canUse: boolean;
      requiresApproval?: boolean;
      requiresHumanAuthentication: boolean;
      nextApiOperation: string;
    };
  }>;
  state: ConnectionAvailabilityState;
  connectionId: string | null;
  /** Authorized saved AI connections matching this AI provider entry (never includes secrets). */
  savedConnections?: ConnectionSearchSavedAiConnection[];
}

export interface ConnectionsSearchResult {
  version: 1;
  query: string;
  results: ConnectionSearchResultItem[];
  /** Paperclip-authored next step; provider content must never supply this field. */
  instruction?: string;
  providerQuestion?: AskUserQuestionsQuestion;
  /** Canonical native form of the same provider choice; IDs and disclosure are identical. */
  providerQuestionSet?: PaperclipQuestionSetPayload;
  selectionInteractionId?: string;
}

export interface ConnectionRequestResult {
  version: 1;
  service: string;
  state: "ready" | "needs_user_action";
  connectionId: string | null;
  interactionId: string | null;
  instruction: string;
}

/** Safe metadata for selecting a connection; never includes credential or transport configuration. */
export type ConnectionIntentSetupConnection = Pick<ToolConnection, "id" | "applicationId" | "name" | "status" | "enabled">;

export interface ConnectionIntentSetupOptions {
  chatSetup?: { path: string; endpointId: string; connectionId: string };
  /** Resume this request's saved AgentMail account after a partial setup. */
  emailSetup?: { credentialConnectionId: string | null; readyConnectionId: string | null };
  canGrantAccess?: boolean;
  aiConnection?: import("../ai-connections.js").AiConnectionBinding;
  /** Legacy authentication stays unchanged until the normal validated agent update succeeds. */
  aiConnectionRequiresAdoption?: boolean;
  /** Selected account, including an unavailable default. Reconnect must preserve its identity. */
  aiRepair?: {
    connection: import("../ai-connections.js").AiManagedConnectionSummary;
    canReconnect: boolean;
  };
  /** Present when the agent's pinned AI connection is not shared with the addressed user. */
  aiAccessMismatch?: {
    configuredConnectionName?: string;
    availableConnections: import("../ai-connections.js").AiManagedConnectionSummary[];
    canSwitchToResponsibleUserDefault: boolean;
  };
  version: 1;
  interaction: ConnectionIntentInteraction;
  service: ConnectionSearchResultItem;
  existingConnections: ConnectionIntentSetupConnection[];
  requestedAgentId: string;
  /** True when the requesting agent or task runs under a low-trust policy and needs a dedicated per-agent connection. */
  requestedAgentLowTrust?: boolean;
}

export interface CompleteConnectionIntentInput {
  connectionId: string;
}

export interface DeclineConnectionIntentInput {
  reason?: string;
}
