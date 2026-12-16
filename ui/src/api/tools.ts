import type { AggregatorAppsResponse, ArcadeDiscoverySetupInput } from "@paperclipai/shared/aggregator-apps";
import type { ProviderToolIconsResponse } from "@paperclipai/shared";
import { setPluginAppDefinitions } from "@paperclipai/shared";
import type { ComposioAppAccountInput, ComposioAppSetupInput, ComposioAppSetupResult, ComposioAppSnapshot, ComposioAppsResponse } from "@paperclipai/shared";
import type {
  ToolApplication,
  ConfigureRailwaySsh,
  RailwaySshSetup,
  ToolConnection,
  ToolConnectionInstall,
  ToolConnectionInstallSnapshot,
  ToolConnectionRemovalSummary,
  ToolConnectionContentDeletion,
  ToolConnectionStoredContent,
  ConnectToolAppResult,
  ConnectToolApp,
  FinishToolAppResult,
  ToolCatalogEntry,
  ToolRuntimeSlot,
  ToolPolicy,
  ToolConnectionHealthCheckResult,
  ToolCatalogRefreshResult,
  ToolAccessDecision,
  ToolAccessDecisionInput,
  CreateToolPolicy,
  DuplicateToolPolicy,
  McpJsonImportPreview,
  ToolRuntimeHealthSummary,
  ToolRunDecisionLookup,
  ToolOAuthStartResult,
  ToolStdioCommandTemplate,
  ToolProfileBinding,
  ToolProfileBindingTargetType,
  ToolProfileDefaultAction,
  ToolProfileEffectiveSummary,
  ToolProfileEntry,
  ToolProfileEntryEffect,
  ToolProfileEntrySelectorType,
  ToolProfileStatus,
  ToolProfileWithDetails,
  ToolProfileListItem,
  ToolProfileConfiguration,
  ToolProfileNewToolReviewDecision,
  ToolProfileNewToolsReview,
  ToolProfileNewToolsReviewResult,
  ToolRiskLevel,
  UpdateToolPolicy,
  ReorderToolPolicies,
  AppDefinition,
  ToolAppsAttentionResponse,
  ToolConnectionReviewCounts,
  ToolConnectionActivityResponse,
  ToolConnectionLifecycleEventType,
  ToolConnectionTestAgentsResponse,
  ToolConnectionTestAgentAccessResponse,
  ToolConnectionTestCallResult,
  ToolConnectionTestCallStatus,
  ToolActionRequest,
  ToolActionRequestStatus,
  ToolActionRequestsResponse,
  ToolMcpGatewayWithTokens,
  ToolMcpGatewayTokenCreated,
  ToolMcpGatewayToken,
  CreateToolMcpGateway,
  CreateToolMcpGatewayToken,
  UpdateToolMcpGateway,
  CreateToolTrustRuleFromActionRequest,
  ToolRedactedValueSummary,
  ConnectionGrant,
  ConnectionGrantRevocationResult,
  ConnectionGrantKind,
  ConnectionGrantDelegation,
  ConnectionGrantsResponse,
  ToolConnectionCreateCapabilities,
  ToolAppMetadataPreflightResult,
} from "@paperclipai/shared";
import { api, detachInflightGet, type RequestOptions } from "./client";
import { BROWSER_DATA_OWNER_KEY } from "@/lib/account-browser-data";
import { connectivity } from "@/lib/connectivity";

// Short window (< LiveUpdatesProvider's 1,000 ms minimum reconnect backoff)
// coalesces back-to-back initial mount + route_sync refetches without blocking
// real disconnect/reconnect refreshes.
const EFFECTIVE_PROFILES_COALESCE_WINDOW_MS = 750;
const MAX_RECENT_EFFECTIVE_PROFILES_ENTRIES = 16;

interface RecentEffectiveProfilesEntry {
  promise: Promise<ToolProfileEffectiveSummary>;
  expiresAt: number | null;
  cleanupTimer: ReturnType<typeof setTimeout> | null;
}

const recentEffectiveProfilesByKey = new Map<string, RecentEffectiveProfilesEntry>();

function deleteRecentEffectiveProfilesEntry(key: string): void {
  const existing = recentEffectiveProfilesByKey.get(key);
  if (!existing) return;
  if (existing.cleanupTimer !== null) {
    clearTimeout(existing.cleanupTimer);
    existing.cleanupTimer = null;
  }
  recentEffectiveProfilesByKey.delete(key);
}

function pruneRecentEffectiveProfilesEntries(now: number): void {
  for (const [key, entry] of recentEffectiveProfilesByKey) {
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      deleteRecentEffectiveProfilesEntry(key);
    }
  }
  while (recentEffectiveProfilesByKey.size >= MAX_RECENT_EFFECTIVE_PROFILES_ENTRIES) {
    const oldestKey = recentEffectiveProfilesByKey.keys().next().value;
    if (oldestKey === undefined) break;
    deleteRecentEffectiveProfilesEntry(oldestKey);
  }
}

function currentEffectiveProfilesOwnerKey(): string {
  if (typeof window === "undefined") return "";
  try {
    return (
      window.sessionStorage?.getItem(BROWSER_DATA_OWNER_KEY) ??
      window.localStorage?.getItem(BROWSER_DATA_OWNER_KEY) ??
      ""
    );
  } catch {
    return "";
  }
}

export function clearEffectiveProfilesForAgentCache(): void {
  for (const entry of recentEffectiveProfilesByKey.values()) {
    if (entry.cleanupTimer !== null) clearTimeout(entry.cleanupTimer);
  }
  recentEffectiveProfilesByKey.clear();
}

export function __recentEffectiveProfilesCacheSizeForTests(): number {
  return recentEffectiveProfilesByKey.size;
}

connectivity.onRecover(clearEffectiveProfilesForAgentCache);
connectivity.subscribe(() => {
  if (connectivity.getSnapshot().status !== "online") {
    clearEffectiveProfilesForAgentCache();
  }
});
if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("online", clearEffectiveProfilesForAgentCache);
  window.addEventListener("offline", clearEffectiveProfilesForAgentCache);
}
if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
  document.addEventListener("visibilitychange", clearEffectiveProfilesForAgentCache);
}

const mutatingApi = {
  post: <T>(path: string, body: unknown, options?: RequestOptions) => {
    clearEffectiveProfilesForAgentCache();
    return api.post<T>(path, body, options).finally(clearEffectiveProfilesForAgentCache);
  },
  put: <T>(path: string, body: unknown, options?: RequestOptions) => {
    clearEffectiveProfilesForAgentCache();
    return api.put<T>(path, body, options).finally(clearEffectiveProfilesForAgentCache);
  },
  patch: <T>(path: string, body: unknown, options?: RequestOptions) => {
    clearEffectiveProfilesForAgentCache();
    return api.patch<T>(path, body, options).finally(clearEffectiveProfilesForAgentCache);
  },
  delete: <T>(path: string, bodyOrOptions?: unknown, options?: RequestOptions) => {
    clearEffectiveProfilesForAgentCache();
    return api.delete<T>(path, bodyOrOptions, options).finally(clearEffectiveProfilesForAgentCache);
  },
};

/**
 * Tools & Access API client (Phase 6, PAP-10389).
 *
 * Mirrors the governed MCP/tool-access contracts shipped by Phases 2-5
 * (`server/src/routes/tool-access.ts` and `tool-gateway.ts`). The UI consumes
 * server-side enforcement contracts directly instead of faking tool access in
 * the browser.
 */

export type ToolApplicationsResponse = { applications: ToolApplication[] };
export type ToolConnectionsResponse = {
  connections: ToolConnection[];
  /**
   * How many of the company's connections the server left out of
   * `connections` for this board reader: another person's draft, or a
   * connector whose plugin is unavailable. Absent from an older server.
   */
  hiddenCount?: number;
};
export type ToolCatalogResponse = { catalog: ToolCatalogEntry[] };
export type ToolRuntimeSlotsResponse = { runtimeSlots: ToolRuntimeSlot[] };
export type ToolRuntimeHealthResponse = ToolRuntimeHealthSummary;
export type ToolTrustRulesResponse = { trustRules: ToolPolicy[] };
export type ToolPoliciesResponse = { policies: ToolPolicy[] };
export type ToolProfilesResponse = { profiles: ToolProfileWithDetails[] };
export type ToolGalleryResponse = {
  apps: AppDefinition[];
  /** Full definitions of plugin-provided connectors (gallery entries may hide methods). */
  pluginApps?: AppDefinition[];
  /** Server-authoritative OAuth callback URI, omitted when this deployment has no supported browser origin. */
  oauthCallbackUrl?: string;
  /** Fixed Cloud OAuth callback relay URI for custom/BYO MCP servers when active on this instance. */
  mcpOAuthCallbackUrl?: string;
  capabilities: ToolConnectionCreateCapabilities;
  credentialSources: {
    vercelConnect: {
      available: boolean;
      enabled: boolean;
      authentication: "workload_oidc" | "access_token" | null;
      manageUrl: string;
      reason: string | null;
    };
  };
};
export type ToolMcpGatewaysResponse = { gateways: ToolMcpGatewayWithTokens[] };
export type CloudConnectorEnrollmentStatus = {
  configured: boolean;
  status: "not_configured" | "unenrolled" | "pending" | "active" | "suspended" | "unverified" | "misconfigured" | "unreachable";
  brokerBaseUrl: string;
  instanceId: string | null;
  environment: "development" | "test" | "staging" | "production";
  origins: string[];
  verificationUrl?: string;
  expiresAt?: string;
};
export type CreateGatewayTokenInput = Omit<CreateToolMcpGatewayToken, "expiresAt"> & {
  expiresAt?: string | Date | null;
};
/** Gateway update payload — `companyId` is injected by the client method. */
export type UpdateGatewayInput = Omit<UpdateToolMcpGateway, "companyId">;
export type ReviewNewToolsInput = {
  decisions: Array<{ catalogEntryId: string; decision: ToolProfileNewToolReviewDecision }>;
};

export type StdioTemplateSummary = ToolStdioCommandTemplate;
export type StdioTemplatesResponse = { templates: StdioTemplateSummary[] };

/** Admin "run your own" command-template create input (M8b, PAP-10862). */
export interface CreateStdioTemplateInput {
  templateId: string;
  name: string;
  description?: string | null;
  command: string;
  args?: string[];
  envKeys?: string[];
}

export interface CreateToolApplicationInput {
  name: string;
  description?: string | null;
  type: ToolApplication["type"];
  pluginId?: string | null;
  metadata?: Record<string, unknown> | null;
}

export interface UpdateToolApplicationInput {
  name?: string;
  description?: string | null;
  status?: ToolApplication["status"];
  metadata?: Record<string, unknown> | null;
}

export interface CreateToolConnectionInput {
  applicationId?: string;
  applicationName?: string;
  name: string;
  transport: NonNullable<ToolConnection["transport"]>;
  status?: ToolConnection["status"];
  config?: Record<string, unknown>;
  credentialRefs?: ToolConnection["credentialRefs"];
  enabled?: boolean;
}

export interface UpdateToolConnectionInput {
  agentInstructions?: import("@paperclipai/shared").ConnectionAgentInstructions | null;
  name?: string;
  status?: ToolConnection["status"];
  config?: Record<string, unknown>;
  transportConfig?: Record<string, unknown>;
  credentialRefs?: ToolConnection["credentialRefs"];
  enabled?: boolean;
}

export interface ToolProfileEntryInput {
  selectorType: ToolProfileEntrySelectorType;
  effect?: ToolProfileEntryEffect;
  applicationId?: string | null;
  connectionId?: string | null;
  catalogEntryId?: string | null;
  toolName?: string | null;
  riskLevel?: ToolRiskLevel | null;
  conditions?: Record<string, unknown> | null;
}

export interface CreateToolProfileInput {
  profileKey: string;
  name: string;
  description?: string | null;
  status?: ToolProfileStatus;
  defaultAction?: ToolProfileDefaultAction;
  metadata?: Record<string, unknown> | null;
  entries?: ToolProfileEntryInput[];
}

export interface UpdateToolProfileInput {
  profileKey?: string;
  name?: string;
  description?: string | null;
  status?: ToolProfileStatus;
  defaultAction?: ToolProfileDefaultAction;
  metadata?: Record<string, unknown> | null;
  entries?: ToolProfileEntryInput[];
}

export interface ToolProfileBindingInput {
  targetType: ToolProfileBindingTargetType;
  targetId: string;
  priority?: number;
  metadata?: Record<string, unknown> | null;
}

export type UnbindToolProfileInput = Pick<ToolProfileBindingInput, "targetType" | "targetId">;

/** Redacted tool-gateway audit row (subset of `activity_log`). */
export interface ToolGatewayAuditRow {
  id: string;
  companyId: string;
  action: string;
  actorType: string | null;
  actorId: string | null;
  entityType: string | null;
  entityId: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
}

/** Normalized outcome for the humanized Activity feed. */
export type ToolAuditOutcome =
  | "allowed"
  | "blocked"
  | "asked_first"
  | "waiting"
  | "failed"
  | "unknown";

/**
 * Audit row enriched server-side with humanized display names and a normalized
 * outcome — the shape returned by `GET /tool-gateway/audit`.
 */
export interface ToolGatewayActivityEvent extends ToolGatewayAuditRow {
  agentId: string | null;
  runId: string | null;
  applicationId: string | null;
  connectionId: string | null;
  agentDisplayName: string | null;
  actorDisplayName?: string | null;
  appDisplayName: string | null;
  applicationDisplayName: string | null;
  connectionDisplayName: string | null;
  toolDisplayName: string | null;
  lifecycleType?: ToolConnectionLifecycleEventType | null;
  normalizedOutcome: ToolAuditOutcome;
  invocation: {
    id: string;
    toolName: string;
    status: string;
    policyDecision: string | null;
    approvalState: string;
    argumentsSummary: ToolRedactedValueSummary | null;
    resultSummary: ToolRedactedValueSummary | null;
    resultSizeBytes: number | null;
    errorCode: string | null;
    errorMessage: string | null;
    startedAt: string | null;
    completedAt: string | null;
  } | null;
}

export type ToolGatewayActivityResponse = {
  events: ToolGatewayActivityEvent[];
  nextCursor: string | null;
};

export type ToolAuditWindow = "1h" | "24h" | "7d" | "30d" | "all";

export interface ListActivityParams {
  gateway?: string | null;
  app?: string | null;
  agent?: string | null;
  outcome?: string | null;
  window?: ToolAuditWindow;
  search?: string | null;
  limit?: number;
  cursor?: string | null;
}

export type ToolPolicyTestResponse = {
  decision: ToolAccessDecision;
  auditEvent: unknown | null;
};

export const toolsApi = {
  getCloudConnectorEnrollment: () =>
    api.get<CloudConnectorEnrollmentStatus>("/tools/oauth/cloud-connector/enrollment"),
  startCloudConnectorEnrollment: (companyId: string, label?: string, returnTo?: string) =>
    api.post<CloudConnectorEnrollmentStatus>("/tools/oauth/cloud-connector/enrollment", { companyId, label, returnTo }),
  // --- Applications ---
  listGallery: (companyId: string) =>
    api.get<ToolGalleryResponse>(`/companies/${companyId}/tools/gallery`).then((gallery) => {
      // Plugin-provided connectors are known only from the host. Make them
      // resolvable by the same catalog lookups the setup screens use; apps of
      // a plugin that was disabled since the last response drop out here.
      setPluginAppDefinitions(gallery.pluginApps ?? gallery.apps.filter((app) => app.plugin));
      return gallery;
    }),
  preflightAppMetadata: (companyId: string, galleryKey: string, methodKey?: string | null) => {
    const query = methodKey ? `?methodKey=${encodeURIComponent(methodKey)}` : "";
    return api.get<ToolAppMetadataPreflightResult>(
      `/companies/${companyId}/tools/apps/${encodeURIComponent(galleryKey)}/preflight${query}`,
    );
  },
  connectApp: (companyId: string, input: ConnectToolApp) =>
    mutatingApi.post<ConnectToolAppResult>(`/companies/${companyId}/tools/apps/connect`, input),
  probeGenericMcp: (companyId: string, input: { link: string }) =>
    api.post<import("@paperclipai/shared").GenericMcpProbeResult>(
      `/companies/${companyId}/tools/apps/probe-mcp`,
      input,
    ),
  createMachineSignIn: (companyId: string, input: import("@paperclipai/shared").CreateMachineSignIn) =>
    mutatingApi.post<import("@paperclipai/shared").MachineSignInSetupResult>(`/companies/${companyId}/tools/machine-sign-in`, input),
  getAwsSetup: (connectionId: string, accessLevel?: "read_only" | "full") =>
    api.get<import("@paperclipai/shared").AwsConnectionSetup>(
      `/tool-connections/${connectionId}/aws-setup${accessLevel ? `?accessLevel=${accessLevel}` : ""}`,
    ),
  getMachineSignIn: (connectionId: string) =>
    api.get<import("@paperclipai/shared").MachineSignInStatus>(`/tool-connections/${connectionId}/machine-sign-in`),
  testMachineSignIn: (connectionId: string, input: import("@paperclipai/shared").TestMachineSignIn) =>
    mutatingApi.post<ConnectToolAppResult>(`/tool-connections/${connectionId}/machine-sign-in/test`, input),
  rotateMachineSignIn: (connectionId: string, input: import("@paperclipai/shared").RotateMachineSignIn) =>
    mutatingApi.post<import("@paperclipai/shared").MachineSignInSetupResult & { completed: boolean }>(`/tool-connections/${connectionId}/machine-sign-in/rotate`, input),
  completeMachineSignInRotation: (connectionId: string) =>
    mutatingApi.post<import("@paperclipai/shared").MachineSignInSetupResult>(`/tool-connections/${connectionId}/machine-sign-in/rotate/complete`, {}),
  startOAuth: (
    connectionId: string,
    input: {
      asCurrentUser?: boolean;
      asAgentId?: string;
      interactionId?: string;
      workspaceServices?: import("@paperclipai/shared").GoogleWorkspaceServiceSelection;
    } = {},
  ) =>
    api.post<ToolOAuthStartResult>(`/tools/oauth/${connectionId}/start`, input),
  completeOAuthCode: (
    connectionId: string,
    input: { input: string; state?: string },
  ) =>
    mutatingApi.post<ConnectToolAppResult>(`/tools/oauth/${connectionId}/complete-code`, input),
  finalizeOAuthAccess: (
    companyId: string,
    connectionId: string,
    input: { grantKind: ConnectionGrantKind },
  ) =>
    mutatingApi.post<FinishToolAppResult>(
      `/companies/${companyId}/tools/apps/${connectionId}/finalize-oauth-access`,
      input,
    ),
  finishApp: (companyId: string, connectionId: string, input: {
    enabledCatalogEntryIds: string[];
    askFirstCatalogEntryIds: string[];
    reviewedCatalogEntryIds?: string[];
    agentInstructions?: import("@paperclipai/shared").ConnectionAgentInstructions | null;
    access: "all_agents" | { agentIds: string[] };
  }) =>
    mutatingApi.post<FinishToolAppResult>(
      `/companies/${companyId}/tools/apps/${connectionId}/finish`,
      input,
    ),
  getConnectionReviewCounts: (connectionId: string) =>
    api.get<ToolConnectionReviewCounts>(`/tool-connections/${connectionId}/review-counts`),
  listAppsAttention: (companyId: string) =>
    api.get<ToolAppsAttentionResponse>(`/companies/${companyId}/tools/apps/attention`),
  listApplications: (companyId: string, options?: RequestOptions) =>
    options ? api.get<ToolApplicationsResponse>(`/companies/${companyId}/tools/applications`, options)
      : api.get<ToolApplicationsResponse>(`/companies/${companyId}/tools/applications`),
  createApplication: (companyId: string, input: CreateToolApplicationInput) =>
    mutatingApi.post<ToolApplication>(`/companies/${companyId}/tools/applications`, input),
  updateApplication: (applicationId: string, input: UpdateToolApplicationInput) =>
    mutatingApi.patch<ToolApplication>(`/tool-applications/${applicationId}`, input),
  deleteApplication: (applicationId: string) =>
    mutatingApi.delete<ToolApplication>(`/tool-applications/${applicationId}`),

  // --- Connections ---
  listConnections: (companyId: string, options?: RequestOptions) =>
    options ? api.get<ToolConnectionsResponse>(`/companies/${companyId}/tools/connections`, options)
      : api.get<ToolConnectionsResponse>(`/companies/${companyId}/tools/connections`),
  getConnection: (connectionId: string, options?: RequestOptions) =>
    api.get<ToolConnection>(`/tool-connections/${connectionId}`, options),
  // --- Installs (Phase 3b, PAP-13618): which agents carry this connection's
  // tools in their runtime context. `installed ⊆ permitted`; the server
  // auto-extends access (adds profile bindings) for any newly-installed target.
  getConnectionInstalls: (connectionId: string, options?: RequestOptions) =>
    api.get<{ connectionId: string; installs: ToolConnectionInstall[] }>(
      `/tool-connections/${connectionId}/installs`, options,
    ),
  putConnectionInstalls: (
    connectionId: string,
    installs: Array<{ targetType: "company" | "agent"; targetId: string }>,
  ) =>
    mutatingApi.put<ToolConnectionInstallSnapshot>(
      `/tool-connections/${connectionId}/installs`,
      { installs },
    ),
  // --- Identity grants (PAP-17835): who a connection acts as. The response
  // carries server-computed capabilities and the audience member directory, so
  // the UI never rebuilds the permission matrix from `membershipRole`.
  listConnectionGrants: (connectionId: string, options?: RequestOptions) =>
    api.get<ConnectionGrantsResponse>(`/tool-connections/${connectionId}/grants`, { timeoutMs: 15_000, ...options }),
  createConnectionGrantDelegation: (connectionId: string, grantId: string, agentId: string) =>
    mutatingApi.post<ConnectionGrantDelegation>(
      `/tool-connections/${connectionId}/grants/${grantId}/delegations`,
      { agentId },
    ),
  revokeConnectionGrantDelegation: (
    connectionId: string,
    grantId: string,
    delegationId: string,
  ) => mutatingApi.delete<ConnectionGrantDelegation>(
    `/tool-connections/${connectionId}/grants/${grantId}/delegations/${delegationId}`,
  ),
  revokeConnectionGrant: (connectionId: string, grantId: string) =>
    mutatingApi.delete<ConnectionGrantRevocationResult>(`/tool-connections/${connectionId}/grants/${grantId}`),
  // An empty `memberUserIds` is the canonical "all organization members".
  // Replacement is atomic server-side, so this never partially widens access.
  replaceConnectionGrantMembers: (connectionId: string, grantId: string, memberUserIds: string[]) =>
    mutatingApi.put<ConnectionGrant>(
      `/tool-connections/${connectionId}/grants/${grantId}/members`,
      { memberUserIds },
    ),
  replaceDedicatedAccountAgents: (connectionId: string, grantId: string, agentIds: string[]) =>
    mutatingApi.put<{ grantId: string; agentIds: string[] }>(
      `/tool-connections/${connectionId}/grants/${grantId}/shared-agents`,
      { agentIds },
    ),
  /**
   * Start the signed-in user's own personal authorization. `subjectUserId` must
   * be the caller: the server refuses any other subject, so there is no way to
   * initiate consent on someone else's behalf.
   */
  startPersonalAuthorization: (
    companyId: string,
    connectionId: string,
    input: { subjectUserId: string; scopes?: string[]; returnTo?: string },
  ) =>
    api.post<{ url: string; handoff?: ToolOAuthStartResult["handoff"] }>(
      `/companies/${companyId}/tools/connections/${connectionId}/start-authorization`,
      input,
    ),
  createConnection: (companyId: string, input: CreateToolConnectionInput) =>
    mutatingApi.post<ToolConnection>(`/companies/${companyId}/tools/connections`, input),
  updateConnection: (connectionId: string, input: UpdateToolConnectionInput) =>
    mutatingApi.patch<ToolConnection>(`/tool-connections/${connectionId}`, input),
  configureRailwaySsh: (connectionId: string, input: ConfigureRailwaySsh) =>
    mutatingApi.post<RailwaySshSetup | null>(`/tool-connections/${connectionId}/railway/ssh`, input),
  // Removal is a credential-revoking teardown (PAP-17119), so the response
  // carries the cleanup receipt alongside the archived connection.
  archiveConnection: (connectionId: string, options: { deleteStoredContent?: boolean } = {}) =>
    mutatingApi.delete<ToolConnection & { removal: ToolConnectionRemovalSummary; contentDeletion?: ToolConnectionContentDeletion }>(
      `/tool-connections/${connectionId}${options.deleteStoredContent ? "?deleteStoredContent=true" : ""}`,
    ),
  cancelFirstSignIn: (connectionId: string) =>
    mutatingApi.post<{ abandoned: boolean; connection: ToolConnection }>(`/tool-connections/${connectionId}/sign-in/cancel`, {}),
  getStoredContent: (connectionId: string) =>
    api.get<ToolConnectionStoredContent>(`/tool-connections/${connectionId}/stored-content`),
  deleteStoredContent: (connectionId: string) =>
    mutatingApi.post<{ deletion: ToolConnectionContentDeletion }>(`/tool-connections/${connectionId}/stored-content/deletion`, {}),
  getStoredContentDeletion: (connectionId: string) =>
    api.get<{ deletion: ToolConnectionContentDeletion | null }>(`/tool-connections/${connectionId}/stored-content/deletion`),
  checkConnectionHealth: (connectionId: string) =>
    mutatingApi.post<ToolConnectionHealthCheckResult>(`/tool-connections/${connectionId}/health-check`, {}),
  reconnectConnection: (connectionId: string, credentialValues: Record<string, string>) =>
    mutatingApi.post<ToolConnectionHealthCheckResult>(`/tool-connections/${connectionId}/reconnect`, {
      credentialValues,
    }),
  refreshCatalog: (connectionId: string) =>
    mutatingApi.post<ToolCatalogRefreshResult>(`/tool-connections/${connectionId}/catalog/refresh`, {}),
  listProviderToolIcons: (companyId: string) =>
    api.get<ProviderToolIconsResponse>(`/companies/${companyId}/tool-icons`),
  listCatalog: (connectionId: string) =>
    api.get<ToolCatalogResponse>(`/tool-connections/${connectionId}/catalog`),
  listConnectionActivity: (connectionId: string, limit = 20) =>
    api.get<ToolConnectionActivityResponse>(
      `/tool-connections/${connectionId}/activity?limit=${limit}`,
    ),
  listTestAgents: (connectionId: string) =>
    api.get<ToolConnectionTestAgentsResponse>(
      `/tool-connections/${connectionId}/test-agents`,
    ),
  getTestAgentAccess: (connectionId: string, agentId: string) =>
    api.get<ToolConnectionTestAgentAccessResponse>(
      `/tool-connections/${connectionId}/test-agents/${agentId}/access`,
    ),
  setupComposioApp: (connectionId: string, toolkit: string, input: ComposioAppSetupInput) =>
    mutatingApi.post<ComposioAppSetupResult>(`/tool-connections/${connectionId}/composio/apps/${encodeURIComponent(toolkit)}/setup`, input),
  listAggregatorApps: (connectionId: string, options?: RequestOptions) => {
    const path = `/tool-connections/${connectionId}/aggregator/apps`;
    // React Query already deduplicates within a viewing-user key. Path-only
    // request coalescing could hand a previous user's in-flight response to a new account.
    detachInflightGet(path);
    return api.get<AggregatorAppsResponse>(path, { ...options, cache: "no-store" });
  },
  syncAggregatorApps: (connectionId: string, force = false) => mutatingApi.post<AggregatorAppsResponse>(`/tool-connections/${connectionId}/aggregator/apps/sync`, { force }),
  refreshAggregatorApps: (connectionId: string, toolkits: string[] = []) => mutatingApi.post<AggregatorAppsResponse>(`/tool-connections/${connectionId}/aggregator/apps/refresh`, { toolkits }),
  configureArcadeDiscovery: (connectionId: string, input: ArcadeDiscoverySetupInput) => mutatingApi.put<AggregatorAppsResponse>(`/tool-connections/${connectionId}/aggregator/discovery`, input),
  listComposioApps: (connectionId: string) => api.get<ComposioAppsResponse>(`/tool-connections/${connectionId}/composio/apps`),
  syncComposioApps: (connectionId: string, force = false) => mutatingApi.post<ComposioAppsResponse>(`/tool-connections/${connectionId}/composio/apps/sync`, { force }),
  refreshComposioApps: (connectionId: string, toolkits: string[]) => mutatingApi.post<ComposioAppsResponse>(`/tool-connections/${connectionId}/composio/apps/refresh`, { toolkits }),
  manageComposioAppAccount: (connectionId: string, toolkit: string, input: ComposioAppAccountInput) =>
    mutatingApi.post<ComposioAppSetupResult & { apps: ComposioAppSnapshot[] }>(`/tool-connections/${connectionId}/composio/apps/${encodeURIComponent(toolkit)}/accounts`, input),
  runTestCall: (
    connectionId: string,
    input: { agentId: string; toolName: string; parameters?: Record<string, unknown> },
  ) =>
    api.post<ToolConnectionTestCallResult>(
      `/tool-connections/${connectionId}/test-calls`,
      input,
    ),
  getTestCallStatus: (connectionId: string, actionRequestId: string) =>
    api.get<ToolConnectionTestCallStatus>(
      `/tool-connections/${connectionId}/test-calls/${actionRequestId}`,
    ),
  importMcpJson: (companyId: string, body: { mcpJson: unknown }) =>
    api.post<McpJsonImportPreview>(`/companies/${companyId}/tools/mcp/import-json`, body),
  listStdioTemplates: (companyId: string) =>
    api.get<StdioTemplatesResponse>(`/companies/${companyId}/tools/stdio-templates`),
  createStdioTemplate: (companyId: string, input: CreateStdioTemplateInput) =>
    mutatingApi.post<StdioTemplateSummary>(`/companies/${companyId}/tools/stdio-templates`, input),
  disableStdioTemplate: (companyId: string, templateId: string, reason?: string | null) =>
    mutatingApi.post<StdioTemplateSummary>(
      `/companies/${companyId}/tools/stdio-templates/${encodeURIComponent(templateId)}/disable`,
      { reason: reason ?? null },
    ),

  // --- Profiles ---
  listConnectionProfileConfiguration: (connectionId: string, options?: RequestOptions) =>
    api.get<{ profiles: ToolProfileConfiguration[] }>(`/tool-connections/${connectionId}/profile-configuration`, options),
  listProfiles: (companyId: string) =>
    api.get<ToolProfilesResponse>(`/companies/${companyId}/tools/profiles`),
  listProfileSummaries: (companyId: string) =>
    api.get<{ profiles: ToolProfileListItem[] }>(`/companies/${companyId}/tools/profiles/summary`),
  getProfileNewTools: (profileId: string) =>
    api.get<ToolProfileNewToolsReview>(`/tool-profiles/${profileId}/new-tools`),
  reviewProfileNewTools: (profileId: string, input: ReviewNewToolsInput) =>
    mutatingApi.post<ToolProfileNewToolsReviewResult>(`/tool-profiles/${profileId}/new-tools/review`, input),
  createProfile: (companyId: string, input: CreateToolProfileInput) =>
    mutatingApi.post<ToolProfileWithDetails>(`/companies/${companyId}/tools/profiles`, input),
  updateProfile: (profileId: string, input: UpdateToolProfileInput) =>
    mutatingApi.patch<ToolProfileWithDetails>(`/tool-profiles/${profileId}`, input),
  duplicateProfile: (
    profileId: string,
    input: { name: string; includeAssignments?: boolean },
  ) => mutatingApi.post<ToolProfileWithDetails>(`/tool-profiles/${profileId}/duplicate`, input),
  deleteProfile: (
    profileId: string,
    input: { force?: boolean; reassignToProfileId?: string } = {},
  ) => mutatingApi.delete<{ deleted: true }>(`/tool-profiles/${profileId}`, input),
  addProfileEntry: (profileId: string, input: ToolProfileEntryInput) =>
    mutatingApi.post<ToolProfileEntry>(`/tool-profiles/${profileId}/entries`, input),
  updateProfileEntry: (entryId: string, input: Partial<ToolProfileEntryInput>) =>
    mutatingApi.patch<ToolProfileEntry>(`/tool-profile-entries/${entryId}`, input),
  deleteProfileEntry: (entryId: string) =>
    mutatingApi.delete<ToolProfileEntry>(`/tool-profile-entries/${entryId}`),
  bindProfile: (companyId: string, profileId: string, input: ToolProfileBindingInput) =>
    mutatingApi.post<ToolProfileBinding>(`/companies/${companyId}/tools/profiles/${profileId}/bind`, input),
  unbindProfile: (companyId: string, profileId: string, input: UnbindToolProfileInput) =>
    mutatingApi.post<{ unbound: number }>(`/companies/${companyId}/tools/profiles/${profileId}/unbind`, input),
  getEffectiveProfilesForAgent: (companyId: string, agentId: string, options?: RequestOptions) => {
    const path = `/companies/${companyId}/tools/profiles/effective/agents/${encodeURIComponent(agentId)}?view=summary`;
    if (options?.fresh || options?.signal || connectivity.getSnapshot().status !== "online") {
      return api.get<ToolProfileEffectiveSummary>(path, options);
    }
    const now = Date.now();
    pruneRecentEffectiveProfilesEntries(now);
    const key = `${currentEffectiveProfilesOwnerKey()}:${companyId}:${agentId}`;
    const existing = recentEffectiveProfilesByKey.get(key);
    if (existing && (existing.expiresAt === null || existing.expiresAt > now)) {
      return existing.promise;
    }
    const entry: RecentEffectiveProfilesEntry = {
      promise: Promise.resolve(undefined as never),
      expiresAt: null,
      cleanupTimer: null,
    };
    entry.promise = api.get<ToolProfileEffectiveSummary>(path, options).then(
      (value) => {
        if (recentEffectiveProfilesByKey.get(key) === entry) {
          entry.expiresAt = Date.now() + EFFECTIVE_PROFILES_COALESCE_WINDOW_MS;
          const timer = setTimeout(() => {
            if (recentEffectiveProfilesByKey.get(key) === entry) {
              deleteRecentEffectiveProfilesEntry(key);
            }
          }, EFFECTIVE_PROFILES_COALESCE_WINDOW_MS);
          (timer as { unref?: () => void }).unref?.();
          entry.cleanupTimer = timer;
        }
        return value;
      },
      (error) => {
        if (recentEffectiveProfilesByKey.get(key) === entry) {
          deleteRecentEffectiveProfilesEntry(key);
        }
        throw error;
      },
    );
    recentEffectiveProfilesByKey.set(key, entry);
    return entry.promise;
  },

  // --- Runtime ---
  listRuntimeSlots: (companyId: string) =>
    api.get<ToolRuntimeSlotsResponse>(`/companies/${companyId}/tools/runtime-slots`),
  stopRuntimeSlot: (companyId: string, slotId: string) =>
    api.post<ToolRuntimeSlot>(`/companies/${companyId}/tools/runtime-slots/${slotId}/stop`, {}),
  restartRuntimeSlot: (companyId: string, slotId: string) =>
    api.post<ToolRuntimeSlot>(`/companies/${companyId}/tools/runtime-slots/${slotId}/restart`, {}),
  getRuntimeHealth: (companyId: string) =>
    api.get<ToolRuntimeHealthResponse>(`/companies/${companyId}/tools/runtime-health`),
  getRunDecisionLookup: (companyId: string, runId: string) =>
    api.get<ToolRunDecisionLookup>(`/companies/${companyId}/tools/runs/${runId}/decisions`),
  listLiveRuntimeSlots: (companyId: string) =>
    api.get<ToolRuntimeSlot[]>(`/tool-gateway/runtime-slots?companyId=${encodeURIComponent(companyId)}`),

  // --- Policies (trust rules + decision simulator) ---
  listPolicies: (companyId: string, options?: RequestOptions) =>
    api.get<ToolPoliciesResponse>(`/companies/${companyId}/tools/policies`, options),
  createPolicy: (companyId: string, input: CreateToolPolicy) =>
    api.post<ToolPolicy>(`/companies/${companyId}/tools/policies`, input),
  reorderPolicies: (companyId: string, input: ReorderToolPolicies) =>
    api.post<ToolPoliciesResponse>(`/companies/${companyId}/tools/policies/reorder`, input),
  duplicatePolicy: (companyId: string, policyId: string, input: DuplicateToolPolicy = {}) =>
    api.post<ToolPolicy>(`/companies/${companyId}/tools/policies/${policyId}/duplicate`, input),
  updatePolicy: (companyId: string, policyId: string, input: UpdateToolPolicy) =>
    api.patch<ToolPolicy>(`/companies/${companyId}/tools/policies/${policyId}`, input),
  deletePolicy: (companyId: string, policyId: string) =>
    api.delete<ToolPolicy>(`/companies/${companyId}/tools/policies/${policyId}`),
  listTrustRules: (companyId: string) =>
    api.get<ToolTrustRulesResponse>(`/companies/${companyId}/tools/trust-rules`),
  revokeTrustRule: (companyId: string, policyId: string, reason?: string | null) =>
    api.post<ToolPolicy>(`/companies/${companyId}/tools/trust-rules/${policyId}/revoke`, {
      reason: reason ?? null,
    }),
  testPolicy: (companyId: string, input: Omit<ToolAccessDecisionInput, "companyId">) =>
    api.post<ToolPolicyTestResponse>(`/companies/${companyId}/tools/policy/test`, input),

  // --- Review queue (Ask first) ---
  listActionRequests: (companyId: string, status: ToolActionRequestStatus = "pending") =>
    api.get<ToolActionRequestsResponse>(
      `/companies/${companyId}/tools/action-requests?status=${encodeURIComponent(status)}`,
    ),
  approveActionRequest: (companyId: string, actionRequestId: string, rememberAction = false) =>
    api.post<ToolActionRequest>(`/tool-gateway/action-requests/${actionRequestId}/approve`, { companyId, rememberAction }),
  declineActionRequest: (companyId: string, actionRequestId: string, reason?: string) =>
    api.post<ToolActionRequest>(`/tool-gateway/action-requests/${actionRequestId}/decline`, { companyId, reason }),
  createTrustRuleFromActionRequest: (
    companyId: string,
    actionRequestId: string,
    input: CreateToolTrustRuleFromActionRequest = {},
  ) =>
    api.post<ToolPolicy>(
      `/companies/${companyId}/tools/action-requests/${actionRequestId}/trust-rule`,
      input,
    ),

  // --- Named MCP gateways ---
  listGateways: (companyId: string) =>
    api.get<ToolMcpGatewaysResponse>(`/companies/${companyId}/tools/gateways`),
  createGateway: (companyId: string, input: CreateToolMcpGateway) =>
    api.post<ToolMcpGatewayWithTokens>(`/companies/${companyId}/tools/gateways`, input),
  updateGateway: (companyId: string, gatewayId: string, input: UpdateGatewayInput) =>
    api.patch<ToolMcpGatewayWithTokens>(`/tool-gateway/gateways/${gatewayId}`, { ...input, companyId }),
  createGatewayToken: (companyId: string, gatewayId: string, input: CreateGatewayTokenInput) =>
    api.post<ToolMcpGatewayTokenCreated>(`/tool-gateway/gateways/${gatewayId}/tokens`, { ...input, companyId }),
  revealGatewayToken: (companyId: string, tokenId: string) =>
    api.post<ToolMcpGatewayTokenCreated>(`/tool-gateway/gateway-tokens/${tokenId}/reveal`, { companyId }),
  revokeGatewayToken: (companyId: string, tokenId: string) =>
    api.post<ToolMcpGatewayToken>(`/tool-gateway/gateway-tokens/${tokenId}/revoke`, { companyId }),

  // --- Audit / Activity ---
  /**
   * Humanized Activity feed with server-side filters and cursor pagination.
   * Returns `{ events, nextCursor }`.
   */
  listActivity: (companyId: string, params: ListActivityParams = {}) => {
    const search = new URLSearchParams({ companyId });
    if (params.gateway) search.set("gateway", params.gateway);
    if (params.app) search.set("app", params.app);
    if (params.agent) search.set("agent", params.agent);
    if (params.outcome) search.set("outcome", params.outcome);
    // Omitting the window is the API's canonical all-time request. This also
    // keeps the page usable during a rolling restart against an older server
    // that does not recognize the newer explicit `all` value.
    if (params.window && params.window !== "all") search.set("window", params.window);
    if (params.search) search.set("search", params.search);
    if (params.cursor) search.set("cursor", params.cursor);
    search.set("limit", String(params.limit ?? 50));
    return api.get<ToolGatewayActivityResponse>(`/tool-gateway/audit?${search.toString()}`);
  },
  /** Flat audit sample (no pagination) — used by derived counters/banners. */
  listAudit: (companyId: string, limit = 100) =>
    api
      .get<ToolGatewayActivityResponse>(
        `/tool-gateway/audit?companyId=${encodeURIComponent(companyId)}&window=30d&limit=${Math.min(limit, 100)}`,
      )
      .then((res) => res.events),
};
