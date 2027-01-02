import { AppNotFound, AppReadError } from "./app-detail/AppReadError";
import { AiConnectionPoolConnector } from "@/components/ai-connections/AiConnectionPoolConnector";
import { aiConnectionRouterPluginKey, googleWorkspaceSelectedScopes, paperclipPeerFromMcpUrl, paperclipPeerInstructionTemplate, type GoogleWorkspaceServiceSelection } from "@paperclipai/shared";
import { ConnectionInstructionsSettings } from "@/features/connections/ConnectionInstructions";
import { HonchoWorkspaceSettings } from "@/features/connections/HonchoWorkspaceSettings";
import { BrowserUseSettingsPanel } from "./app-detail/BrowserUseSettingsPanel";
import { isRetiredComposioConnection, RETIRED_COMPOSIO_MESSAGE, isRemoteMcpConnectorId, isRemoteMcpConnectorMethod } from "@paperclipai/shared";
import { RemoteMcpManagement } from "@/features/connections/remote-mcp/RemoteMcpManagement";
import { remoteMcpProviders } from "@/features/connections/remote-mcp/providers";
import { ManagedAiConnectionDetails } from "@/components/ai-connections/ManagedAiConnectionDetails";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { EmailConnectionAccess } from "@/components/EmailConnectionAccess";
import { EmailConnectionInboxes } from "./chat/EmailEndpointSetup";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Check, ExternalLink, Loader2, Pencil } from "lucide-react";
import type {
  Agent,
  ToolCatalogRefreshResult,
  ToolConnection,
  ToolPolicy,
  ToolProfileConfiguration,
} from "@paperclipai/shared";
import {
  connectionDisplaySecondaryHint,
  gitHubAppConfigureUrl,
  humanizeConnectionDisplayName,
  aiSubscriptionNeedsIsolatedLogin,
  GITHUB_REPOSITORY_ADVISORY_ACTION,
  isAgentStatusAssignableToWork,
  isHostedGitHubToolsetConnection,
  isToolConnectionAttentionHealth as isAttentionHealthStatus,
} from "@paperclipai/shared";
import { Link, Navigate, useParams, useNavigate, useSearchParams } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useToast } from "@/context/ToastContext";
import { queryKeys } from "@/lib/queryKeys";
import { toolApplicationsQuery, toolCatalogQuery } from "@/lib/tools-queries";
import { retryTransientOnly } from "@/lib/query-client";
import { consumeSkillSourceReturn } from "@/lib/skill-source-connect-return";
import { toolsApi } from "@/api/tools";
import { agentsApi } from "@/api/agents";
import { accessApi } from "@/api/access";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { installStateFrom, type InstallState } from "@/lib/tool-installs";
import { useAuthorizationWindow } from "@/hooks/useAuthorizationWindow";
import { useDedicatedAccountSharing } from "@/hooks/useDedicatedIdentityAgents";
import { useGoogleWorkspaceServiceGate } from "@/features/connections/GoogleWorkspaceServices";
import { connectionRemovalToast } from "@/features/connections/googleAccessRemoval";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { getTrustPreset } from "@/lib/trust-policy-ui";
import { AppLogo } from "./AppLogo";
import { UnverifiedServerBadge } from "./UnverifiedServerBadge";
import {
  aiConnectionSourceSlug,
  appApplicationSourceSlug,
  appConnectionSourceSlug,
  appDefinitionDarkLogoUrl,
  appDefinitionLogoUrl,
  appDefinitionName,
  appDefinitionSlug,
  galleryEntryFor,
  type AppGalleryDisplayEntry,
} from "./app-definition-display";
import { APP_TABS, appTabHref, isAppTabKey, type AppTabKey } from "./app-tabs";
import { appGalleryPluginKey, appPluginHref } from "./app-plugin-routes";
import { ConnectionProvenanceChip } from "./ConnectionProvenanceChip";
import { IdentitiesSection } from "./app-detail/IdentitiesSection";
import { PermissionsPanel } from "./app-detail/PermissionsPanel";
import { AgentConnectionAccess } from "./app-detail/AgentConnectionAccess";
import { ConnectedAggregatorApps } from "./app-detail/ConnectedAggregatorApps";
import { isAppAggregator } from "@paperclipai/shared/aggregator-apps";
import { useConnectionPermissionSave } from "./app-detail/useConnectionPermissionSave";
import { accessFrom, accessIncludingInstalls, askFirstCatalogIds, connectionRequiresInstall, enabledCatalogIds, formattedExtraApprovalsByCatalogId } from "./app-detail/saved-permissions";
import { actionPermissionMutation, quarantinedReviewMutation } from "./app-detail/action-permissions";
import { RailwayAccessPanel } from "./app-detail/RailwayAccessPanel";
import { ReviewPanel } from "./app-detail/ReviewPanel";
import { GitHubToolsetsControl, gitHubToolsetsSummary } from "./app-detail/GitHubToolsetsControl";
import { GitHubAdvisoryActionControls, GitHubAdvisoryActionReview } from "./app-detail/GitHubAdvisoryAction";
import { AccessRetryBanner } from "./app-detail/AccessRetryBanner";
import { CatalogErrorActions, FinishSetupCard } from "./app-detail/DraftAndErrorCards";
import { StoredContentDeletionRow } from "./app-detail/StoredContentDeletion";
import {
  AdvancedPanel,
  ReconnectCard,
  DangerZone,
  TechnicalDetails,
  connectionAddress,
  connectionTransportLabel,
} from "./app-detail/AdvancedPanel";
import {
  oauthCallbackErrorMessage,
  oauthStartFailureMessage,
  readOAuthApiErrorDetails,
} from "@/features/connections/oauthFailureMessages";
import type { AccessDraft } from "./app-detail/types";
import {
  connectionDisplayNameForOwner,
  connectionOwnerProfile,
} from "./connection-owner";
import { describeError, errorStatus } from "@/api/errors";
import { ANALYTICS_MASK_CLASS } from "@/lib/analytics/privacy";

const APP_OAUTH_OUTCOME_CHANNEL = "paperclip.app-oauth-outcome";
const OAUTH_POLL_TIMEOUT_MS = 5 * 60 * 1000;
const OAUTH_MAX_CONSECUTIVE_POLL_ERRORS = 3;
const EMPTY_AGENTS: Agent[] = [];

type PendingOAuthAttempt =
  | { kind: "activate_connection"; startedAt: number }
  | {
      kind: "reconnect_connection";
      startedAt: number;
      baselineUpdatedAt: string | null;
      baselineWasAttention: boolean;
    }
  | {
      kind: "personal_grant";
      startedAt: number;
      subjectUserId: string;
      baselineGrantId: string | null;
      baselineGrantStatus: string | null;
      baselineGrantUpdatedAt: string | null;
    }
  | {
      kind: "agent_grant";
      startedAt: number;
      subjectAgentId: string;
      baselineGrantId: string | null;
      baselineGrantStatus: string | null;
      baselineGrantUpdatedAt: string | null;
    };

type OAuthOutcomeBroadcast = {
  connectionId: string;
  outcome: "connected" | "failed" | "denied";
  code: string | null;
  providerError: string | null;
};

function toTimestampString(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) return value.toISOString();
  return typeof value === "string" && value.trim() ? value : null;
}

function isFirstSignInDraft(connection: ToolConnection): boolean {
  return connection.status === "draft"
    && (connection.firstSignInPending === true || connection.authKind !== "oauth");
}

export { connectionAddress, connectionTransportLabel };

export function AppDetail(props: { renderActions?: (connection: ToolConnection) => ReactNode; renderAgentSettings?: (connection: ToolConnection) => ReactNode; renderConnectionSettings?: (connection: ToolConnection) => ReactNode; onReconnect?: (connection: ToolConnection) => void } = {}) {
  const { connectionId = "" } = useParams<{ connectionId: string }>();
  const connection = useQuery({
    queryKey: queryKeys.tools.connection(connectionId),
    queryFn: ({ signal }) => toolsApi.getConnection(connectionId, { signal, fresh: true }),
    enabled: !!connectionId,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const view = useQueryView(connection);
  if (connection.isPending || view.kind === "reconnecting") return <p role="status">Loading connection…</p>;
  if (view.kind === "error" && view.errorKind === "not_found") return <AppNotFound />;
  if (view.kind === "error") {
    return <QueryErrorState size="page" error={connection.error} action="load the connection" onRetry={view.retry} retrying={view.isFetching} />;
  }
  const pluginKey = connection.data && aiConnectionRouterPluginKey(connection.data);
  // Keyed so page state, such as a failed refresh's recovery link, never carries over to another connection.
  return pluginKey ? <AiConnectionPoolConnector pluginKey={pluginKey} connection={connection.data} /> : <StandardAppDetail key={connectionId} {...props} />;
}

function StandardAppDetail({ renderActions, renderAgentSettings, renderConnectionSettings, onReconnect }: {
  renderActions?: (connection: ToolConnection) => ReactNode;
  /** Optional agent settings within Permissions, following the access controls. */
  renderAgentSettings?: (connection: ToolConnection) => ReactNode;
  /** Provider prerequisites shown before identity and agent access. */
  renderConnectionSettings?: (connection: ToolConnection) => ReactNode;
  onReconnect?: (connection: ToolConnection) => void;
} = {}) {
  const { connectionId = "", tab } = useParams<{ connectionId: string; tab?: string }>();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const queryClient = useQueryClient();
  const { pushToast } = useToast();
  const { selectedCompanyId } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();

  const activeTab: AppTabKey | null = isAppTabKey(tab) ? tab : null;
  const needsCatalog = activeTab === "review" || activeTab === "permissions";

  const connectionQuery = useQuery({
    queryKey: queryKeys.tools.connection(connectionId),
    queryFn: ({ signal }) => toolsApi.getConnection(connectionId, { signal, fresh: true }),
    enabled: !!connectionId && !!activeTab,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const configuredConnection = connectionQuery.data;
  const isHostedGitHubConnection = Boolean(
    configuredConnection
    && configuredConnection.connectionPurpose !== "ai"
    && isHostedGitHubToolsetConnection({ ...configuredConnection, config: configuredConnection.config ?? {} }),
  );
  const hasGitHubToolsets = Boolean(
    isHostedGitHubConnection && configuredConnection?.status === "active" && configuredConnection.enabled,
  );
  const needsAgentAccess = activeTab === "permissions" || (activeTab === "review" && hasGitHubToolsets);
  const applicationsQuery = useQuery({
    ...toolApplicationsQuery(selectedCompanyId ?? "__none__"),
    enabled: !!selectedCompanyId && !!activeTab,
  });
  const installsQuery = useQuery({
    queryKey: queryKeys.tools.connectionInstalls(connectionId),
    queryFn: ({ signal }) => toolsApi.getConnectionInstalls(connectionId, { signal, fresh: true }),
    enabled: !!connectionId && needsAgentAccess,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const galleryQuery = useQuery({
    queryKey: queryKeys.apps.gallery(selectedCompanyId ?? "__none__"),
    queryFn: () => toolsApi.listGallery(selectedCompanyId!),
    enabled: !!selectedCompanyId && !!activeTab,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const catalogQuery = useQuery({
    ...toolCatalogQuery(connectionId),
    enabled: !!connectionId && needsCatalog,
  });
  const profilesQuery = useQuery({
    queryKey: queryKeys.tools.connectionProfileConfiguration(selectedCompanyId ?? "__none__", connectionId),
    queryFn: ({ signal }) => toolsApi.listConnectionProfileConfiguration(connectionId, { signal, fresh: true }),
    enabled: !!selectedCompanyId && !!connectionId && (activeTab === "review" || activeTab === "permissions"),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const policiesQuery = useQuery({
    queryKey: queryKeys.tools.policies(selectedCompanyId ?? "__none__"),
    queryFn: ({ signal }) => toolsApi.listPolicies(selectedCompanyId!, { signal, fresh: true }),
    enabled: !!selectedCompanyId && (activeTab === "review" || activeTab === "permissions"),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const agentsQuery = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId ?? "__none__"),
    queryFn: () => agentsApi.list(selectedCompanyId!),
    enabled: !!selectedCompanyId && needsAgentAccess,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const userDirectoryQuery = useQuery({
    queryKey: queryKeys.access.companyUserDirectory(selectedCompanyId ?? "__none__"),
    queryFn: () => accessApi.listUserDirectory(selectedCompanyId!),
    enabled: !!selectedCompanyId && !!activeTab,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  // Identity grants drive reconnect authorization on every tab as well as the
  // Permissions controls. A personal reconnect belongs to one fixed user, so
  // the banner must not offer that action to anyone else.
  const grantsQuery = useQuery({
    queryKey: queryKeys.tools.connectionGrants(connectionId),
    queryFn: ({ signal }) => toolsApi.listConnectionGrants(connectionId, { signal }),
    retry: retryTransientOnly(1),
    enabled: !!connectionId && !!activeTab,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const connectionView = useQueryView(connectionQuery);
  const installsView = useQueryView(installsQuery);
  const catalogView = useQueryView(catalogQuery);
  const profilesView = useQueryView(profilesQuery);
  const policiesView = useQueryView(policiesQuery);
  const agentsView = useQueryView(agentsQuery);
  const grantsView = useQueryView(grantsQuery);

  const connection = connectionQuery.data;
  const application = connection
    ? (applicationsQuery.data?.applications ?? []).find((candidate) => candidate.id === connection.applicationId)
    : undefined;
  const grantRows = grantsQuery.data?.grants ?? [];
  const retainedPersonalGrant = connection?.credentialPolicy === "per_user"
    ? grantRows.find((grant) => (
      grant.kind === "user" && grant.subjectUserId === connection.createdByUserId
    ))
      ?? grantRows.find((grant) => grant.kind === "user" && grant.status === "active")
      ?? grantRows.find((grant) => grant.kind === "user")
      ?? null
    : null;
  const currentUserPersonalGrant = grantRows.find((grant) => (
    grant.kind === "user" && grant.subjectUserId === grantsQuery.data?.currentUserId
  )) ?? null;
  const retainedAgentGrant = connection?.credentialPolicy === "per_agent"
    ? grantRows.find((grant) => grant.kind === "agent" && grant.status === "active")
      ?? grantRows.find((grant) => grant.kind === "agent")
      ?? null
    : null;
  const retainedOrganizationGrant = grantRows.find((grant) => (
    grant.kind === "organization" && grant.isDefault
  )) ?? grantRows.find((grant) => grant.kind === "organization") ?? null;
  const managedIdentityGrant = connection?.credentialPolicy === "per_user"
    ? currentUserPersonalGrant ?? retainedPersonalGrant
    : connection?.credentialPolicy === "per_agent"
      ? retainedAgentGrant
    : connection?.credentialPolicy === "per_user_with_fallback"
      ? currentUserPersonalGrant ?? retainedOrganizationGrant
      : retainedOrganizationGrant;
  const managedPersonalUserId = managedIdentityGrant?.kind === "user"
    ? managedIdentityGrant.subjectUserId ?? connection?.createdByUserId ?? null
    : null;
  const canReconnect = managedIdentityGrant?.kind === "user"
    ? Boolean(
      managedPersonalUserId
      && managedPersonalUserId === grantsQuery.data?.currentUserId
      && grantsQuery.data?.capabilities.canConnectAsCurrentUser,
    )
    : grantsQuery.data?.capabilities.canConfigure === true;
  const grantsPending = grantsQuery.isLoading || grantsView.kind === "reconnecting";
  const reconnectUnavailableMessage = grantsPending
    ? "Checking who can reconnect this identity…"
    : grantsView.kind === "error"
      ? "We couldn't verify who can reconnect this identity. Reload the page to try again."
      : managedIdentityGrant?.kind === "user"
        && managedPersonalUserId !== grantsQuery.data?.currentUserId
        ? "The person this connection belongs to must reconnect it."
        : "You don't have permission to reconnect this identity.";
  const logoEntry = useMemo(
    () => galleryEntryFor((galleryQuery.data?.apps ?? []) as AppGalleryDisplayEntry[], connection, application),
    [galleryQuery.data, connection, application],
  );
  // Curated apps carry their own template. A connection to another Paperclip
  // gets one derived from its address, so its default guidance stays editable.
  const instructionsTemplate = useMemo(() => {
    if (logoEntry?.agentInstructions) return { provider: logoEntry.name, template: logoEntry.agentInstructions };
    const peer = paperclipPeerFromMcpUrl(typeof connection?.config?.url === "string" ? connection.config.url : null);
    return peer ? { provider: peer.host, template: paperclipPeerInstructionTemplate(peer) } : null;
  }, [logoEntry, connection]);
  const brandKey = aiConnectionSourceSlug(connection)
    ?? appApplicationSourceSlug(application)
    ?? appConnectionSourceSlug(connection)
    ?? (logoEntry ? appDefinitionSlug(logoEntry) : null);
  const userProfileById = useMemo(
    () => buildCompanyUserProfileMap(userDirectoryQuery.data?.users),
    [userDirectoryQuery.data],
  );
  const owner = connection ? connectionOwnerProfile(connection, userProfileById) : null;
  const baseAppName = connection
    ? logoEntry ? appDefinitionName(logoEntry) : humanizeConnectionDisplayName(connection)
    : "App";
  const appName = connection
    ? connectionDisplayNameForOwner(connection, baseAppName, owner)
    : "App";
  // A connection made from the catalog belongs to a plugin page; anything else goes back to the marketplace.
  const pluginHref = logoEntry ? appPluginHref(appGalleryPluginKey(appDefinitionSlug(logoEntry))) : null;
  const successNoticeShownFor = useRef<string | null>(null);

  useEffect(() => {
    if (
      activeTab !== "permissions"
      || searchParams.get("success") !== "1"
      || !connection
      || successNoticeShownFor.current === connection.id
    ) return;
    successNoticeShownFor.current = connection.id;
    const skillSourcePath = selectedCompanyId === connection.companyId
      && connection.status === "active"
      && appConnectionSourceSlug(connection) === "github"
      ? consumeSkillSourceReturn(connection.companyId)
      : null;
    pushToast({
      title: `${appName} connected`,
      body: skillSourcePath ? "Choose a repository to import your skills." : "The connection is ready. Review permissions or test an action below.",
      tone: "success",
    });
    navigate(skillSourcePath ?? appTabHref(connection.id, "permissions"), { replace: true });
  }, [activeTab, appName, connection, navigate, pushToast, searchParams, selectedCompanyId]);

  useEffect(() => {
    if (!activeTab) return;
    setBreadcrumbs([
      { label: "Plugins", href: "/apps" },
      ...(pluginHref ? [{ label: baseAppName, href: pluginHref }] : []),
      { label: appName },
    ]);
    return () => setBreadcrumbs([]);
  }, [setBreadcrumbs, appName, baseAppName, pluginHref, activeTab]);

  const { catalog, active, quarantined, readOnly, canChange } = useMemo(() => {
    const catalog = catalogQuery.data?.catalog ?? [];
    const active = catalog.filter(entry => entry.status === "active");
    return {
      catalog, active,
      quarantined: catalog.filter(entry => entry.status === "quarantined"),
      readOnly: active.filter(entry => entry.isReadOnly),
      canChange: active.filter(entry => !entry.isReadOnly),
    };
  }, [catalogQuery.data]);
  const scopedAdvisoryEntry = isHostedGitHubConnection
    ? catalog.find((entry) => entry.toolName === GITHUB_REPOSITORY_ADVISORY_ACTION
      && (entry.status === "active" || entry.status === "quarantined"))
    : undefined;
  const unscopedQuarantined = scopedAdvisoryEntry
    ? quarantined.filter((entry) => entry.id !== scopedAdvisoryEntry.id)
    : quarantined;
  const { draft: permissionDraft, pending, save: savePermissions } = useConnectionPermissionSave({
    companyId: selectedCompanyId,
    connectionId,
    connection,
    catalog,
    onError: error => pushToast({ title: "Couldn't save that", body: describeError(error).body, tone: "error" }),
  });
  const profile = useMemo(
    () => (profilesQuery.data?.profiles ?? []).find((p) => p.profileKey === `app:${connectionId}`),
    [profilesQuery.data, connectionId],
  );
  const savedEnabledIds = useMemo(() => enabledCatalogIds(profile), [profile]);
  const savedAskFirstIds = useMemo(
    () => askFirstCatalogIds(policiesQuery.data?.policies ?? [], connectionId),
    [policiesQuery.data, connectionId],
  );
  const install = useMemo(
    () => installStateFrom(installsQuery.data?.installs ?? connection?.installs),
    [connection?.installs, installsQuery.data?.installs],
  );
  const savedAccess = useMemo(
    () => accessFrom(
      connection?.connectionPurpose === "ai" ? undefined : profile,
      install,
      { requiresInstall: connectionRequiresInstall(connection, install) },
    ),
    [connection, profile, install],
  );
  const enabledIds = permissionDraft?.enabled ?? savedEnabledIds;
  const askFirstIds = permissionDraft?.askFirst ?? savedAskFirstIds;
  const access = permissionDraft?.access ?? savedAccess;
  const managesRemoteMcpAccess = isRemoteMcpConnectorMethod(connection?.config?.sourceTemplateKey, connection?.config?.connectionMethodKey);
  const agents = agentsQuery.data ?? EMPTY_AGENTS;
  const canConfigureConnection = grantsQuery.data?.capabilities.canConfigure === true;
  const editableAgentIds = grantsQuery.data?.capabilities.editableAgentIds;
  const canConfigureScopedAdvisory = hasGitHubToolsets && canConfigureConnection && scopedAdvisoryEntry !== undefined;
  const scopedAdvisoryAgents = useMemo(() => {
    if (!canConfigureScopedAdvisory) return EMPTY_AGENTS;
    const editableAgentIdSet = editableAgentIds ? new Set(editableAgentIds) : null;
    return agents.filter((agent) => (
      isAgentStatusAssignableToWork(agent.status)
      && (!editableAgentIdSet || editableAgentIdSet.has(agent.id))
      && (access.mode === "specific"
        ? access.agentIds.has(agent.id)
        : getTrustPreset(agent.permissions) !== "low_trust_review" || install.agentIds.has(agent.id))
    ));
  }, [canConfigureScopedAdvisory, agents, editableAgentIds, access, install.agentIds]);
  const extraApprovalById = useMemo(
    () => formattedExtraApprovalsByCatalogId({
      connectionId, applicationId: connection?.applicationId, catalog: active,
      profiles: profilesQuery.data?.profiles ?? [], policies: policiesQuery.data?.policies ?? [], agents,
    }),
    [connectionId, connection?.applicationId, active, profilesQuery.data?.profiles, policiesQuery.data?.policies, agents],
  );
  const dedicatedSharing = useDedicatedAccountSharing(connectionId, agentsQuery.data, grantsQuery.data?.dedicatedAgentIds,
    (error) => pushToast({ title: "Couldn't share this account", body: describeError(error).body, tone: "error" }));
  const disconnectRemote = useMutation({
    mutationFn: () => toolsApi.archiveConnection(connectionId),
    onSuccess: (removed) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.applications(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
      pushToast(connectionRemovalToast({
        title: "Disconnected",
        body: "The connection was removed and agents can no longer use it.",
        providerAccess: removed?.removal?.providerAccess,
      }));
      navigate("/apps");
    },
    onError: (error) => pushToast({ title: "Couldn't disconnect", body: describeError(error).body, tone: "error" }),
  });
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState("");
  const rename = useMutation({
    mutationFn: (name: string) => toolsApi.updateConnection(connectionId, { name }),
    onSuccess: () => {
      setRenaming(false);
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't rename the app",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const authorization = useAuthorizationWindow();
  const { cancel: cancelAuthorization } = authorization;
  const workspaceGate = useGoogleWorkspaceServiceGate();
  const [signInError, setSignInError] = useState<string | null>(null);
  const [draftDedicatedAgentId, setDraftDedicatedAgentId] = useState("");
  const [pendingOAuthAttempt, setPendingOAuthAttempt] = useState<PendingOAuthAttempt | null>(null);
  const [dismissedOAuthNotice, setDismissedOAuthNotice] = useState(false);
  const oauthOutcome = searchParams.get("oauth");
  const oauthCode = searchParams.get("code");
  const oauthProviderError = searchParams.get("provider_error");
  const oauthReturnMessage =
    !dismissedOAuthNotice && (oauthOutcome === "failed" || oauthOutcome === "denied")
      ? oauthCallbackErrorMessage(oauthOutcome, oauthCode, oauthProviderError)
      : null;

  // Broadcast callback outcomes across same-origin tabs so a waiting opener
  // stops immediately on denial/failure even when COOP severs window.opener.
  useEffect(() => {
    if (!connectionId) return;
    if (oauthOutcome !== "connected" && oauthOutcome !== "failed" && oauthOutcome !== "denied") return;
    setPendingOAuthAttempt(null);
    if (typeof BroadcastChannel === "undefined") return;
    try {
      const channel = new BroadcastChannel(APP_OAUTH_OUTCOME_CHANNEL);
      const message: OAuthOutcomeBroadcast = {
        connectionId,
        outcome: oauthOutcome,
        code: oauthCode,
        providerError: oauthProviderError,
      };
      channel.postMessage(message);
      channel.close();
    } catch {
      // BroadcastChannel may be unavailable in restricted contexts.
    }
  }, [connectionId, oauthCode, oauthOutcome, oauthProviderError]);

  const clearOAuthReturnParams = useCallback(() => {
    setDismissedOAuthNotice(true);
    if (searchParams.has("oauth") || searchParams.has("code") || searchParams.has("provider_error")) {
      navigate(appTabHref(connectionId, "permissions"), { replace: true });
    }
  }, [connectionId, navigate, searchParams]);

  const cancelPendingOAuth = useCallback(() => {
    setPendingOAuthAttempt(null);
    cancelAuthorization();
  }, [cancelAuthorization]);

  const buildOAuthAttempt = useCallback((options?: { asAgentId?: string; asPersonalUserId?: string }): PendingOAuthAttempt => {
    const startedAt = Date.now();
    if (connection && isFirstSignInDraft(connection)) {
      return { kind: "activate_connection", startedAt };
    }
    if (options?.asPersonalUserId) {
      const existing = grantRows.find(
        (grant) => grant.kind === "user" && grant.subjectUserId === options.asPersonalUserId,
      ) ?? null;
      return {
        kind: "personal_grant",
        startedAt,
        subjectUserId: options.asPersonalUserId,
        baselineGrantId: existing?.id ?? null,
        baselineGrantStatus: existing?.status ?? null,
        baselineGrantUpdatedAt: toTimestampString(existing?.updatedAt),
      };
    }
    if (options?.asAgentId) {
      const existing = grantRows.find(
        (grant) => grant.kind === "agent" && grant.subjectAgentId === options.asAgentId,
      ) ?? null;
      return {
        kind: "agent_grant",
        startedAt,
        subjectAgentId: options.asAgentId,
        baselineGrantId: existing?.id ?? null,
        baselineGrantStatus: existing?.status ?? null,
        baselineGrantUpdatedAt: toTimestampString(existing?.updatedAt),
      };
    }
    return {
      kind: "reconnect_connection",
      startedAt,
      baselineUpdatedAt: toTimestampString(connection?.updatedAt),
      baselineWasAttention: Boolean(
        connection && (isAttentionHealthStatus(connection.healthStatus) || connection.requiresReauthorization),
      ),
    };
  }, [connection, grantRows]);

  const toggleConnection = useMutation({
    mutationFn: () =>
      toolsApi.updateConnection(connectionId, {
        enabled: !(connection?.enabled ?? true),
      }),
    onSuccess: (updated) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId!) });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
      pushToast({
        title: updated.enabled ? `${appName} resumed` : `${appName} paused`,
        body: updated.enabled
          ? "Agents can use this app again."
          : "Agents can’t use this app while it’s paused.",
        tone: "success",
      });
    },
    onError: (error) =>
      pushToast({
        title: "Couldn't update the connection",
        body: describeError(error).body,
        tone: "error",
      }),
  });

  const startOAuth = useMutation({
    mutationFn: (input?: { asAgentId?: string; workspaceServices?: GoogleWorkspaceServiceSelection }) => {
      setSignInError(null);
      clearOAuthReturnParams();
      return toolsApi.startOAuth(connectionId, input);
    },
    onSuccess: async (start, variables) => {
      try {
        await authorization.open(start);
        setPendingOAuthAttempt(buildOAuthAttempt({ asAgentId: variables?.asAgentId }));
      } catch (error) {
        const message = oauthStartFailureMessage(error, describeError(error).body);
        setSignInError(message);
        pushToast({
          title: "Couldn't start sign-in",
          body: message,
          tone: "error",
        });
      }
    },
    onError: (error) => {
      authorization.cancel();
      setPendingOAuthAttempt(null);
      const message = oauthStartFailureMessage(error, describeError(error).body);
      setSignInError(message);
      pushToast({
        title: "Couldn't start sign-in",
        body: message,
        tone: "error",
      });
    },
  });

  const invalidateGrants = () => {
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.connectionGrants(connectionId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
  };

  /**
   * "Connect as me" and "Reconnect" for the signed-in user's own identity. The
   * subject is always the caller — the server refuses any other subject — so
   * there is no path here to start consent on a coworker's behalf.
   */
  const startPersonalAuth = useMutation({
    mutationFn: async (scopes?: string[]) => {
      setSignInError(null);
      clearOAuthReturnParams();
      const subjectUserId = grantsQuery.data?.currentUserId;
      if (!subjectUserId) throw new Error("Sign in again to connect your own account.");
      const start = await toolsApi.startPersonalAuthorization(selectedCompanyId!, connectionId, {
        subjectUserId,
        returnTo: appTabHref(connectionId, "permissions"),
        ...(scopes ? { scopes } : {}),
      });
      return { ...start, subjectUserId };
    },
    onSuccess: async ({ url, handoff, subjectUserId }) => {
      try {
        await authorization.open({ authorizationUrl: url, handoff });
        setPendingOAuthAttempt(buildOAuthAttempt({ asPersonalUserId: subjectUserId }));
      } catch (error) {
        const message = oauthStartFailureMessage(error, describeError(error).body);
        setSignInError(message);
        pushToast({
          title: "Couldn't start sign-in",
          body: message,
          tone: "error",
        });
      }
    },
    onError: (error) => {
      authorization.cancel();
      setPendingOAuthAttempt(null);
      const message = oauthStartFailureMessage(error, describeError(error).body);
      setSignInError(message);
      pushToast({
        title: "Couldn't start sign-in",
        body: message,
        tone: "error",
      });
    },
  });

  useEffect(() => {
    if (!pendingOAuthAttempt || !connectionId || !selectedCompanyId) return;
    let cancelled = false;
    let consecutiveErrors = 0;

    const completeSignIn = () => {
      setPendingOAuthAttempt(null);
      setSignInError(null);
      cancelAuthorization();
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.catalog(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connectionGrants(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connectionProfileConfiguration(selectedCompanyId, connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.policies(selectedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId) });
      pushToast({
        title: `${appName} connected`,
        body: "Sign-in finished and tools are ready.",
        tone: "success",
      });
    };

    const failWaiting = (message: string) => {
      setPendingOAuthAttempt(null);
      cancelAuthorization();
      setSignInError(message);
    };

    const poll = async () => {
      if (cancelled) return;
      if (Date.now() - pendingOAuthAttempt.startedAt >= OAUTH_POLL_TIMEOUT_MS) {
        failWaiting("Sign-in timed out before completing. Try signing in again.");
        return;
      }
      try {
        if (pendingOAuthAttempt.kind === "personal_grant" || pendingOAuthAttempt.kind === "agent_grant") {
          const response = await toolsApi.listConnectionGrants(connectionId);
          if (cancelled) return;
          consecutiveErrors = 0;
          const matchingGrant = pendingOAuthAttempt.kind === "personal_grant"
            ? response.grants.find(
                (grant) => grant.kind === "user" && grant.subjectUserId === pendingOAuthAttempt.subjectUserId,
              )
            : response.grants.find(
                (grant) => grant.kind === "agent" && grant.subjectAgentId === pendingOAuthAttempt.subjectAgentId,
              );
          const updatedAt = toTimestampString(matchingGrant?.updatedAt);
          const grantReady = Boolean(
            matchingGrant
            && matchingGrant.status === "active"
            && (
              pendingOAuthAttempt.baselineGrantStatus !== "active"
              || matchingGrant.id !== pendingOAuthAttempt.baselineGrantId
              || updatedAt !== pendingOAuthAttempt.baselineGrantUpdatedAt
            ),
          );
          if (grantReady) completeSignIn();
          return;
        }

        const latest = await toolsApi.getConnection(connectionId, { fresh: true });
        if (cancelled) return;
        consecutiveErrors = 0;
        const healthyActive =
          latest.status === "active"
          && latest.firstSignInPending !== true
          && !isAttentionHealthStatus(latest.healthStatus);
        if (pendingOAuthAttempt.kind === "activate_connection") {
          if (healthyActive) completeSignIn();
          return;
        }
        const reconnected =
          healthyActive
          && latest.requiresReauthorization !== true
          && (
            pendingOAuthAttempt.baselineWasAttention
            || toTimestampString(latest.updatedAt) !== pendingOAuthAttempt.baselineUpdatedAt
          );
        if (reconnected) completeSignIn();
      } catch (error) {
        if (cancelled) return;
        consecutiveErrors += 1;
        const status = errorStatus(error);
        if (status === 401 || status === 403 || status === 404 || consecutiveErrors >= OAUTH_MAX_CONSECUTIVE_POLL_ERRORS) {
          failWaiting(describeError(error).body);
        }
      }
    };

    let channel: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== "undefined") {
      try {
        channel = new BroadcastChannel(APP_OAUTH_OUTCOME_CHANNEL);
        channel.onmessage = (event: MessageEvent<OAuthOutcomeBroadcast>) => {
          if (cancelled) return;
          const payload = event.data;
          if (!payload || payload.connectionId !== connectionId) return;
          if (payload.outcome === "failed" || payload.outcome === "denied") {
            failWaiting(oauthCallbackErrorMessage(payload.outcome, payload.code, payload.providerError));
          } else if (payload.outcome === "connected") {
            void poll();
          }
        };
      } catch {
        channel = null;
      }
    }

    const timer = window.setInterval(() => { void poll(); }, 2_500);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      channel?.close();
    };
  }, [appName, cancelAuthorization, connectionId, pendingOAuthAttempt, pushToast, queryClient, selectedCompanyId]);

  // A denied or conflicting audience save keeps the dialog open with the
  // selection intact, so the error is surfaced inline rather than as a toast.
  const [audienceError, setAudienceError] = useState<string | null>(null);
  const [audienceOpenGrantId, setAudienceOpenGrantId] = useState<string | null>(null);
  const replaceAudience = useMutation({
    mutationFn: ({ grantId, memberUserIds }: { grantId: string; memberUserIds: string[] }) =>
      toolsApi.replaceConnectionGrantMembers(connectionId, grantId, memberUserIds),
    onMutate: () => setAudienceError(null),
    onSuccess: (grant) => {
      invalidateGrants();
      setAudienceOpenGrantId(null);
      pushToast({
        title: "Audience saved",
        body: (grant.members?.length ?? 0) === 0
          ? "Every organization member can use this identity."
          : `${grant.members?.length} ${grant.members?.length === 1 ? "member" : "members"} can use this identity.`,
        tone: "success",
      });
    },
    onError: (error) =>
      setAudienceError(describeError(error).body),
  });

  const handleCatalogRefresh = (result: ToolCatalogRefreshResult) => {
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.profiles(selectedCompanyId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.policies(selectedCompanyId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.testAgentAccessesForConnection(connectionId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.catalog(connectionId) });
    queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId!) });
    queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
    pushToast({
      title: `Found ${result.discoveredCount} ${result.discoveredCount === 1 ? "action" : "actions"}`,
      body: result.quarantinedCount > 0
        ? `${result.quarantinedCount} new ${result.quarantinedCount === 1 ? "action needs" : "actions need"} your OK.`
        : undefined,
      tone: "success",
    });
  };
  const refreshTools = useMutation({
    mutationFn: () => toolsApi.refreshCatalog(connectionId),
    onSuccess: handleCatalogRefresh,
    onError: (error) =>
      pushToast({
        title: "Couldn't refresh actions",
        body: describeError(error).body,
        tone: "error",
      }),
  });
  const refreshGitHubAccess = useMutation({
    mutationFn: () => toolsApi.checkConnectionHealth(connectionId),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connectionGrants(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
      pushToast({
        title: "GitHub access refreshed",
        body: "Account, installation, and repository access are current.",
        tone: "success",
      });
    },
    onError: (error) => {
      // The failed check is saved on the connection; refetch so the banner
      // shows it next to any GitHub recovery link.
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId!) });
      pushToast({
        title: "Couldn't refresh GitHub access",
        body: describeError(error).body,
        tone: "error",
      });
    },
  });

  const apply = useCallback((mutate: {
    enabled?: Set<string>;
    askFirst?: Set<string>;
    access?: AccessDraft;
    reviewed?: Set<string>;
  }) =>
    savePermissions({
      enabled: mutate.enabled ?? new Set(enabledIds),
      askFirst: mutate.askFirst ?? new Set(askFirstIds),
      access: mutate.access ?? access,
      reviewed: mutate.reviewed,
    }), [savePermissions, enabledIds, askFirstIds, access]);
  const setActionPermission = useCallback((ids: string[], next: "off" | "ask" | "allowed") => {
    apply(actionPermissionMutation(ids, next, enabledIds, askFirstIds));
  }, [apply, enabledIds, askFirstIds]);

  const reviewQuarantined = (allowedIds: string[]) => {
    apply(quarantinedReviewMutation({
      quarantined: unscopedQuarantined,
      allowedIds,
      enabledIds,
      askFirstIds,
      appSlug: brandKey,
      methodKey: typeof connection?.config?.connectionMethodKey === "string"
        ? connection.config.connectionMethodKey
        : null,
    }));
  };

  // Keep old bookmarks and OAuth return URLs working after Setup and Test were
  // consolidated into Permissions, and Activity moved to the company feed.
  if (connectionId && (tab === "setup" || tab === "test")) {
    const query = searchParams.toString();
    return <Navigate replace to={`${appTabHref(connectionId, "permissions")}${query ? `?${query}` : ""}`} />;
  }
  if (tab === "activity") {
    return <Navigate replace to="/activity?action=tool_" />;
  }

  if (!connectionId || !activeTab) {
    return <Navigate replace to={connectionId ? appTabHref(connectionId, "permissions") : "/apps"} />;
  }

  if (!selectedCompanyId) {
    return <div className="p-6 text-sm text-muted-foreground">Select an organization to manage apps.</div>;
  }
  if (connectionQuery.isLoading || connectionView.kind === "reconnecting") {
    return (
      <div className="mx-auto w-full max-w-3xl space-y-4">
        <Skeleton className="h-10 w-56" />
        <Skeleton className="h-48 w-full" />
        <Skeleton className="h-40 w-full" />
      </div>
    );
  }
  if (connectionView.kind === "error" && connectionView.errorKind === "not_found") return <AppNotFound />;
  if (connectionView.kind === "error") {
    return <AppReadError size="page" action="load the connection" failure={connectionView} />;
  }
  if (!connection) return <AppNotFound />;

  if (isRetiredComposioConnection(connection)) {
    return <div className="max-w-4xl space-y-6 pb-12">
      <h1 className={cn("text-xl font-semibold", ANALYTICS_MASK_CLASS)}>{appName}</h1>
      <section role="status" className="space-y-3 rounded-lg border border-border bg-muted p-4">
        <h2 className="text-sm font-semibold">Connection retired</h2>
        <p className="text-sm text-muted-foreground">{RETIRED_COMPOSIO_MESSAGE}</p>
        <p className="text-sm text-muted-foreground">Remove each obsolete connection separately. Removing this one does not remove other connections.</p>
        <Button variant="outline" onClick={() => navigate("/apps/connect?source=composio")}>Add Composio MCP connection</Button>
      </section>
      {grantsQuery.data?.capabilities.canConfigure === true && <DangerZone
        appName={appName}
        removing={disconnectRemote.isPending}
        onRemove={() => disconnectRemote.mutate()}
      />}
    </div>;
  }

  const aiGrantRevoked = connection.connectionPurpose === "ai"
    && grantRows.length > 0 && grantRows.every((grant) => grant.status === "revoked");
  const isSetupIncomplete = isFirstSignInDraft(connection);
  const isCustomRemoteMcp =
    connection.transport === "mcp_remote"
    && !logoEntry
    && !managesRemoteMcpAccess
    && !connection.config?.sourceTemplateKey
    && !connection.transportConfig?.sourceTemplateKey;
  const customMcpChangeAuthHref = isCustomRemoteMcp
    ? customMcpSetupHref(connection, isSetupIncomplete ? "resume" : "reconnect", true)
    : null;
  const customMcpContinueHref = isCustomRemoteMcp
    ? customMcpSetupHref(connection, "resume", false)
    : null;
  const dedicatedGrantAgentId = managedIdentityGrant?.kind === "agent"
    ? managedIdentityGrant.subjectAgentId ?? null
    : null;
  const requiresDedicatedAgentSelection = connection.credentialPolicy === "per_agent" && !dedicatedGrantAgentId;
  const selectedDedicatedAgentId = dedicatedGrantAgentId ?? (draftDedicatedAgentId.trim() || null);
  const canSignInDraft = connection.credentialPolicy === "per_user"
    ? grantsQuery.data?.capabilities.canConnectAsCurrentUser === true
      && (!connection.createdByUserId || connection.createdByUserId === grantsQuery.data?.currentUserId)
    : grantsQuery.data?.capabilities.canConfigure === true;
  const startSignInForConnection = () => {
    if (onReconnect) {
      onReconnect(connection);
      return;
    }
    if (connection.credentialPolicy === "per_user") {
      workspaceGate.run(connection, (services) => {
        authorization.reserve();
        startPersonalAuth.mutate(services ? googleWorkspaceSelectedScopes(services) : undefined);
      });
      return;
    }
    if (connection.credentialPolicy === "per_agent") {
      const agentId = selectedDedicatedAgentId;
      if (!agentId) {
        setSignInError("Choose which agent owns this connection before signing in.");
        return;
      }
      workspaceGate.run(connection, (services) => {
        authorization.reserve();
        startOAuth.mutate({ asAgentId: agentId, ...(services ? { workspaceServices: services } : {}) });
      });
      return;
    }
    workspaceGate.run(connection, (services) => {
      authorization.reserve();
      startOAuth.mutate(services ? { workspaceServices: services } : undefined);
    });
  };
  const status: StatusInfo = aiGrantRevoked ? { label: "Revoked", tone: "attention" } : statusFor(connection);
  const catalogAuthFailure = catalogView.kind === "error" && isCatalogAuthError(catalogView.error);
  const needsReconnect = !isSetupIncomplete && (
    connection.requiresReauthorization
    ?? (
      (status.tone === "attention" && connection.healthStatus !== "unknown")
      || isAttentionHealthStatus(connection.healthStatus)
      || catalogAuthFailure
    )
  );
  const actionsContent = renderActions?.(connection)
    ?? (connection.connectionPurpose === "ai"
      ? <ManagedAiConnectionDetails connection={connection} />
      : catalogView.kind === "error"
        ? <CatalogErrorActions
            error={catalogView.error}
            authFailure={catalogAuthFailure}
            canReconnect={canReconnect}
            reconnectPending={startOAuth.isPending || startPersonalAuth.isPending}
            retrying={catalogView.isFetching}
            changeAuthHref={customMcpChangeAuthHref}
            onReconnect={connection.authKind === "oauth" ? startSignInForConnection : undefined}
            onRetry={() => {
              catalogView.retry();
              void catalogQuery.refetch();
            }}
          />
        : undefined);
  const actionCount = isSetupIncomplete || actionsContent !== undefined ? null : catalogQuery.data ? active.length : null;
  const reviewViews = [catalogView, profilesView, policiesView];
  const permissionsCoreViews = [profilesView, policiesView, installsView, agentsView];
  const reviewLoading = catalogQuery.isLoading || profilesQuery.isLoading || policiesQuery.isLoading
    || (hasGitHubToolsets && (agentsQuery.isLoading || installsQuery.isLoading || grantsPending))
    || reviewViews.some((view) => view.kind === "reconnecting");
  const permissionsLoading = (!isSetupIncomplete && catalogQuery.isLoading)
    || profilesQuery.isLoading || policiesQuery.isLoading || installsQuery.isLoading || agentsQuery.isLoading
    || permissionsCoreViews.some((view) => view.kind === "reconnecting");
  // Only a real failure in core permissions data replaces the panel; catalog errors stay scoped to Actions.
  const reviewFailure = [...reviewViews, ...(hasGitHubToolsets ? [agentsView, installsView, grantsView] : [])]
    .find((view) => view.kind === "error");
  const permissionsFailure = permissionsCoreViews.find((view) => view.kind === "error");
  const manageToolsets = hasGitHubToolsets && canConfigureConnection ? (
    <GitHubToolsetsControl connection={connection} appName={appName} disabled={pending || refreshTools.isPending}
      onSaved={(result) => {
        queryClient.setQueryData(queryKeys.tools.catalog(connectionId), { catalog: result.catalog });
        queryClient.setQueryData<ToolConnection>(queryKeys.tools.connection(connectionId), (current) => (
          current ? { ...current, config: result.connection.config } : result.connection
        ));
        handleCatalogRefresh(result);
        if (result.quarantinedCount > 0 || result.catalog.some(entry => entry.status === "quarantined")) {
          navigate(appTabHref(connection.id, "review"));
        }
      }}
    />
  ) : undefined;
  const scopedAdvisoryControls = canConfigureScopedAdvisory ? (
    <GitHubAdvisoryActionControls
      entry={scopedAdvisoryEntry}
      connectionId={connectionId}
      appName={appName}
      agents={scopedAdvisoryAgents}
      disabled={pending || refreshTools.isPending}
    />
  ) : scopedAdvisoryEntry && !hasGitHubToolsets ? (
    <span className="text-xs text-muted-foreground">This connection must be active to change advisory access.</span>
  ) : null;
  const scopedAdvisoryReview = scopedAdvisoryEntry ? (
    <GitHubAdvisoryActionReview entry={scopedAdvisoryEntry} controls={scopedAdvisoryControls} />
  ) : undefined;

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-8 pb-12">
      {workspaceGate.dialog}
      <div className="flex flex-col gap-4">
      <ConnectionBackLink label={pluginHref ? baseAppName : "Plugins"} href={pluginHref ?? "/apps"} />
      <AppDetailHeader
        appName={appName}
        connection={connection}
        logoEntry={logoEntry}
        brandKey={brandKey}
        allowRemoteLogo={!applicationsQuery.isPending}
        status={status}
        actionCount={actionCount}
        renaming={renaming}
        nameDraft={nameDraft}
        renamePending={rename.isPending}
        onNameDraftChange={setNameDraft}
        onRenameStart={() => {
          setNameDraft(appName);
          setRenaming(true);
        }}
        onRenameCancel={() => setRenaming(false)}
        onRenameSubmit={(next) => {
          if (next && next !== appName) rename.mutate(next);
          else setRenaming(false);
        }}
      />
      <ConnectionTabs connectionId={connectionId} reviewConnectionId={connection.id} active={activeTab} />
      </div>
      <div className={cn("flex flex-col gap-8", ANALYTICS_MASK_CLASS)}>

      {!isSetupIncomplete && status.tone === "attention" && connection.requiresReauthorization === false && (
        <AccessRetryBanner
          message={connection.healthMessage}
          error={refreshGitHubAccess.error}
          pending={refreshGitHubAccess.isPending}
          onRetry={() => refreshGitHubAccess.mutate()}
        />
      )}
      {!isSetupIncomplete && (signInError ?? oauthReturnMessage) && (
        <section
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-(--status-task-todo)/30 bg-(--status-task-todo)/10 px-4 py-3 text-sm"
        >
          <p className="min-w-0 flex-1 text-foreground">{signInError ?? oauthReturnMessage}</p>
          <div className="flex flex-wrap items-center gap-2">
            {canReconnect && connection.authKind === "oauth" ? (
              <Button size="sm" onClick={startSignInForConnection} disabled={startOAuth.isPending || startPersonalAuth.isPending}>
                Try signing in again
              </Button>
            ) : null}
            {canReconnect && customMcpChangeAuthHref ? (
              <Button size="sm" variant="outline" asChild>
                <Link to={customMcpChangeAuthHref}>Change sign-in method</Link>
              </Button>
            ) : null}
            <Button size="sm" variant="ghost" onClick={() => { setSignInError(null); clearOAuthReturnParams(); }}>Dismiss</Button>
          </div>
        </section>
      )}
      {!isSetupIncomplete && (pendingOAuthAttempt || authorization.fallbackUrl) && (
        <section
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/50 px-4 py-3 text-sm"
        >
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden />
            <span>Waiting for sign-in to finish in the new tab…</span>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {authorization.fallback}
            <Button type="button" size="sm" variant="ghost" onClick={cancelPendingOAuth}>
              Cancel
            </Button>
          </div>
        </section>
      )}
      {needsReconnect && (
        <ReconnectCard
          connection={connection}
          galleryEntry={logoEntry}
          canReconnect={canReconnect}
          reconnectUnavailableMessage={reconnectUnavailableMessage}
          changeAuthHref={customMcpChangeAuthHref}
          onSignInStarted={() => setPendingOAuthAttempt(
            buildOAuthAttempt(
              connection.credentialPolicy === "per_user" && grantsQuery.data?.currentUserId
                ? { asPersonalUserId: grantsQuery.data.currentUserId }
                : undefined,
            ),
          )}
          onReconnect={onReconnect ? () => onReconnect(connection) : (connection.connectionPurpose === "ai" || isRemoteMcpConnectorMethod(connection.config?.sourceTemplateKey, connection.config?.connectionMethodKey)) ? () => navigate(`/apps/connect?source=${aiConnectionSourceSlug(connection) ?? connection.config?.sourceTemplateKey}&reconnect=${connection.id}`) : undefined}
          onReconnected={() => {
            queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
            queryClient.invalidateQueries({ queryKey: queryKeys.tools.catalog(connectionId) });
            queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId) });
            queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId) });
          }}
        />
      )}

      {activeTab === "review" && (
        isSetupIncomplete
          ? <section className="rounded-lg border border-border bg-muted/40 px-4 py-4 text-sm text-muted-foreground">
              Finish connecting {baseAppName} on the Permissions tab before reviewing its actions.
            </section>
          : reviewFailure
          ? <AppReadError failure={reviewFailure} onRetry={() => {
              void catalogQuery.refetch();
              void profilesQuery.refetch();
              void policiesQuery.refetch();
              if (hasGitHubToolsets) {
                void agentsQuery.refetch();
                void installsQuery.refetch();
                void grantsQuery.refetch();
              }
            }} />
          : reviewLoading
          ? <ToolsLoading />
          : <ReviewPanel
              connectionId={connectionId}
              quarantined={unscopedQuarantined}
              pending={pending}
              onReviewQuarantined={canConfigureConnection || !hasGitHubToolsets ? reviewQuarantined : undefined}
              scopedAction={scopedAdvisoryReview}
              actionsToolbar={manageToolsets}
            />
      )}
      {activeTab === "permissions" && (
        isSetupIncomplete
          ? <div className="flex flex-col gap-6">
              <FinishSetupCard
                appName={baseAppName}
                connection={connection}
                oauthHost={oauthAuthorizationHost(connection)}
                permissionsLoading={grantsPending}
                canSignIn={canSignInDraft}
                canRemove={grantsQuery.data?.capabilities.canConfigure === true}
                signInUnavailableMessage={reconnectUnavailableMessage}
                signInPending={startOAuth.isPending || startPersonalAuth.isPending}
                awaitingCompletion={pendingOAuthAttempt !== null}
                fallbackAction={authorization.fallback}
                errorMessage={signInError ?? oauthReturnMessage}
                continueHref={customMcpContinueHref}
                changeAuthHref={customMcpChangeAuthHref}
                dedicatedAgentSelect={requiresDedicatedAgentSelection ? {
                  agents,
                  value: draftDedicatedAgentId,
                  onChange: (agentId) => {
                    setDraftDedicatedAgentId(agentId);
                    setSignInError(null);
                  },
                } : null}
                removing={disconnectRemote.isPending}
                onSignIn={startSignInForConnection}
                onCancelWaiting={cancelPendingOAuth}
                onRemove={() => disconnectRemote.mutate()}
              />
              <div className="border-t border-border pt-6">
                <TechnicalDetails connection={connection} />
              </div>
            </div>
          : permissionsFailure
          ? <AppReadError failure={permissionsFailure} onRetry={() => {
              void catalogQuery.refetch();
              void profilesQuery.refetch();
              void policiesQuery.refetch();
              void installsQuery.refetch();
              void agentsQuery.refetch();
            }} />
          : permissionsLoading
          ? <ToolsLoading />
          : <div className="flex flex-col gap-8">
              {isAppAggregator(brandKey) && grantsQuery.data?.capabilities.canConfigure === true
                ? <ConnectedAggregatorApps key={connection.id} connection={connection} /> : null}
              {connection.config?.sourceTemplateKey === "honcho" && <HonchoWorkspaceSettings key={connection.id} connection={connection} canConfigure={grantsQuery.data?.capabilities?.canConfigure ?? false} />}
              {renderConnectionSettings?.(connection)}
              {connection.config?.sourceTemplateKey === "browser-use-cloud" && <BrowserUseSettingsPanel connection={connection} grants={grantsQuery.data} />}
              {connection.config?.sourceTemplateKey === "railway" && <RailwayAccessPanel connection={connection} grants={grantsQuery.data} />}
              {connection.config?.provider === "agentmail" && <EmailConnectionInboxes companyId={connection.companyId} connectionId={connection.id} canConfigure={grantsQuery.data?.capabilities?.canConfigure ?? false} />}
              {connection.config?.provider === "agentmail" ? <EmailConnectionAccess companyId={connection.companyId} connectionId={connection.id} agents={agents} /> : <>
              <IdentitiesSection
                appName={appName}
                credentialPolicy={connection.credentialPolicy}
                ownerUserId={connection.createdByUserId}
                connectedUser={owner}
                dedicatedAgent={managedIdentityGrant?.kind === "agent"
                  ? agents.find((agent) => agent.id === managedIdentityGrant.subjectAgentId) ?? null
                  : null}
                sharedWithAgents={dedicatedSharing.identityAgents}
                shareAgents={managedIdentityGrant?.kind === "agent" ? { agents: dedicatedSharing.shareableAgents, pending: dedicatedSharing.pending,
                  onSave: (agentIds) => dedicatedSharing.share(managedIdentityGrant.id, agentIds) } : undefined}
                grantsQuery={grantsQuery.data}
                loading={grantsPending}
                error={grantsView.kind === "error"}
                connectPending={startPersonalAuth.isPending || startOAuth.isPending}
                audiencePending={replaceAudience.isPending}
                audienceError={audienceError}
                audienceGrantId={audienceOpenGrantId}
                onOpenAudience={(grantId) => {
                  setAudienceError(null);
                  setAudienceOpenGrantId(grantId);
                }}
                onCloseAudience={() => {
                  setAudienceOpenGrantId(null);
                  setAudienceError(null);
                }}
                onConnectAsMe={() => { if (onReconnect) onReconnect(connection); else workspaceGate.run(connection, (services) => { authorization.reserve(); startPersonalAuth.mutate(services ? googleWorkspaceSelectedScopes(services) : undefined); }); }}
                onConnectOrganization={() => { if (onReconnect) onReconnect(connection); else workspaceGate.run(connection, (services) => { authorization.reserve(); startOAuth.mutate(services ? { workspaceServices: services } : undefined); }); }}
                onConnectAgent={(agentId) => workspaceGate.run(connection, (services) => { authorization.reserve(); startOAuth.mutate({ asAgentId: agentId, ...(services ? { workspaceServices: services } : {}) }); })}
                onRefreshAccess={() => refreshGitHubAccess.mutate()}
                refreshAccessPending={refreshGitHubAccess.isPending}
                onReplaceAudience={(grant, memberUserIds) =>
                  replaceAudience.mutate({ grantId: grant.id, memberUserIds })}
              />
              {connection.config?.sourceTemplateKey === "composio" ? <p className="px-4 text-sm text-muted-foreground">
                These permissions apply to all apps available through this Composio connection. Manage app accounts and sign-in in Composio.
              </p> : null}
              {connection.config?.sourceTemplateKey !== "composio" && isRemoteMcpConnectorMethod(connection.config?.sourceTemplateKey, connection.config?.connectionMethodKey) && <p className="px-4 text-sm text-muted-foreground">Paperclip controls access to the tools listed here. App and action permissions inside these tools are managed in {baseAppName}.</p>}
              <PermissionsPanel
                afterAgentAccess={<>{instructionsTemplate && <ConnectionInstructionsSettings key={connection.id} connection={connection} provider={instructionsTemplate.provider} template={instructionsTemplate.template} canConfigure={grantsQuery.data?.capabilities?.canConfigure ?? false} />}{renderAgentSettings?.(connection)}</>}
                actions={actionsContent}
                connectionId={connectionId}
                capabilities={grantsQuery.data?.capabilities}
                appName={appName}
                agents={agents}
                access={access}
                install={connection.connectionPurpose === "ai" || connection.connectionPurpose === "tool" ? installStateFrom([]) : install}
                readOnly={readOnly}
                canChange={canChange}
                quarantined={unscopedQuarantined}
                enabledIds={enabledIds}
                askFirstIds={askFirstIds}
                extraApprovalById={extraApprovalById}
                pending={pending}
                refreshPending={refreshTools.isPending}
                actionsToolbar={manageToolsets}
                actionsSummary={hasGitHubToolsets ? <>Toolsets <span className="font-label text-foreground">{gitHubToolsetsSummary(connection.config)}</span></> : undefined}
                scopedAction={scopedAdvisoryEntry ? { entryId: scopedAdvisoryEntry.id, content: scopedAdvisoryControls } : undefined}
                scopedActionReview={scopedAdvisoryEntry?.status === "quarantined" ? scopedAdvisoryReview : undefined}
                permissionChangeWarning={
                  connection.credentialPolicy === "per_agent" && managedIdentityGrant?.providerTenant?.github
                    ? "Shell Git and gh use this account for the run and are not constrained by per-tool Ask-first controls."
                    : undefined
                }
                onSaveAccess={(next) => apply({ access: connection.connectionPurpose === "ai" || connection.connectionPurpose === "tool" ? next : accessIncludingInstalls(next, install) })}
                onRefreshActions={() => refreshTools.mutate()}
                onSetActionPermission={setActionPermission}
                onReviewQuarantined={reviewQuarantined}
              />
              <AgentConnectionAccess
                connectionId={connectionId}
                profiles={profilesQuery.data?.profiles ?? []}
                policies={policiesQuery.data?.policies ?? []}
                catalog={catalog}
                agents={agents}
                canManage={grantsQuery.data?.capabilities.canConfigure === true}
                onRemove={async (profileId) => {
                  await toolsApi.deleteProfile(profileId);
                  await Promise.all([profilesQuery.refetch(), policiesQuery.refetch()]);
                  queryClient.invalidateQueries({ queryKey: queryKeys.tools.testAgentAccessesForConnection(connectionId) });
                }}
              />
              {managesRemoteMcpAccess && isRemoteMcpConnectorId(connection.config?.sourceTemplateKey) && <RemoteMcpManagement
                providerName={baseAppName} canReconnect={canReconnect} canDisconnect={grantsQuery.data?.capabilities.canConfigure === true}
                busy={disconnectRemote.isPending}
                onReconnect={() => navigate(`/apps/connect?source=${connection.config?.sourceTemplateKey}&reconnect=${connection.id}`)}
                onManage={() => window.open(remoteMcpProviders[connection.config?.sourceTemplateKey as keyof typeof remoteMcpProviders].dashboardUrl, "_blank", "noopener,noreferrer")}
                onDisconnect={() => disconnectRemote.mutateAsync()}
              />}
              {grantsQuery.data?.capabilities.canConfigure === true && connection.connectionPurpose === "tool" && (
                <section className="rounded-2xl bg-muted/50 px-4">
                  <StoredContentDeletionRow connectionId={connectionId} appName={appName} />
                </section>
              )}
              {isCustomRemoteMcp && grantsQuery.data?.capabilities.canConfigure === true && (
                <AdvancedPanel
                  connection={connection}
                  appName={appName}
                  galleryEntry={logoEntry}
                  removing={disconnectRemote.isPending}
                  onRemove={() => disconnectRemote.mutate()}
                  onReplaced={() => {
                    queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
                    queryClient.invalidateQueries({ queryKey: queryKeys.tools.catalog(connectionId) });
                    queryClient.invalidateQueries({ queryKey: queryKeys.tools.connections(selectedCompanyId) });
                    queryClient.invalidateQueries({ queryKey: queryKeys.apps.attention(selectedCompanyId) });
                  }}
                  canReplaceCredential={canReconnect}
                  credentialUnavailableMessage={reconnectUnavailableMessage}
                  appToggleDisabled={toggleConnection.isPending}
                  onToggleApp={() => toggleConnection.mutate()}
                  changeAuthHref={customMcpChangeAuthHref}
                  identityGrant={managedIdentityGrant}
                  identityCurrentUserId={grantsQuery.data?.currentUserId ?? null}
                  identityProviderName={baseAppName}
                  credentialPolicy={connection.credentialPolicy}
                  identityActionPending={startOAuth.isPending || startPersonalAuth.isPending}
                  onReconnectIdentity={connection.authKind === "oauth" ? startSignInForConnection : undefined}
                />
              )}
              </>}
            </div>
      )}
      </div>
    </div>
  );
}

export function AppDetailHeader({
  appName,
  connection,
  logoEntry,
  brandKey,
  allowRemoteLogo,
  status,
  actionCount,
  canRename = true,
  renaming,
  nameDraft,
  renamePending,
  onNameDraftChange,
  onRenameStart,
  onRenameCancel,
  onRenameSubmit,
}: {
  appName: string;
  connection: ToolConnection;
  logoEntry: AppGalleryDisplayEntry | null;
  brandKey: string | null;
  allowRemoteLogo: boolean;
  status: StatusInfo;
  actionCount: number | null;
  canRename?: boolean;
  renaming: boolean;
  nameDraft: string;
  renamePending: boolean;
  onNameDraftChange: (value: string) => void;
  onRenameStart: () => void;
  onRenameCancel: () => void;
  onRenameSubmit: (value: string) => void;
}) {
  const unverifiedHost = unverifiedRemoteHost(connection);
  const hint = connectionDisplaySecondaryHint(connection);
  const githubConfigureUrl = gitHubAppConfigureUrl(connection);
  return (
    <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
      <div className="flex min-w-0 flex-1 items-center gap-4">
        <AppLogo
          name={appName}
          brandKey={brandKey}
          logoUrl={appDefinitionLogoUrl(logoEntry)}
          darkLogoUrl={appDefinitionDarkLogoUrl(logoEntry)}
          allowRemoteFallback={allowRemoteLogo}
          size={64}
          className="shrink-0 rounded-2xl"
        />
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          {renaming ? (
            <form
              className="flex items-center gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                onRenameSubmit(nameDraft.trim());
              }}
            >
              <Input
                aria-label="App name"
                value={nameDraft}
                onChange={(event) => onNameDraftChange(event.target.value)}
                className="h-9 w-64 text-lg font-semibold"
                autoFocus
              />
              <Button type="submit" size="sm" disabled={renamePending || !nameDraft.trim()}>
                {renamePending ? <Loader2 className="size-3.5 animate-spin" /> : "Save"}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={onRenameCancel} disabled={renamePending}>
                Cancel
              </Button>
            </form>
          ) : (
            <div className="flex min-w-0 items-center gap-1.5">
              <h1 className={cn("truncate text-2xl leading-8 font-semibold tracking-tight text-foreground", ANALYTICS_MASK_CLASS)}>{appName}</h1>
              <Button
                variant="ghost"
                size="icon-sm"
                className="shrink-0 text-muted-foreground"
                aria-label="Rename app"
                disabled={!canRename}
                onClick={onRenameStart}
              >
                <Pencil aria-hidden />
              </Button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted-foreground">
            <StatusBadge status={status} />
            {connection.config?.provider !== "agentmail" && actionCount !== null && (
              <span className="tabular-nums">
                {actionCount} {actionCount === 1 ? "action" : "actions"} available
              </span>
            )}
            {hint ? <span>{hint}</span> : null}
            {unverifiedHost ? <UnverifiedServerBadge host={unverifiedHost} /> : null}
            <ConnectionProvenanceChip connection={connection} />
          </div>
        </div>
      </div>
      {githubConfigureUrl ? (
        <Button asChild variant="outline" size="sm" className="shrink-0 self-start sm:self-center">
          <a
            href={githubConfigureUrl}
            target="_blank"
            rel="noopener noreferrer"
          >
            Configure on GitHub
            <ExternalLink className="size-3.5" aria-hidden="true" />
          </a>
        </Button>
      ) : null}
    </header>
  );
}

/** Returns from a connection to the plugin it belongs to, or to the marketplace when it has none. */
export function ConnectionBackLink({ label, href }: { label: string; href: string }) {
  return (
    <Button asChild variant="ghost" size="sm" className="-ml-3 h-8 self-start text-muted-foreground">
      <Link to={href} aria-label={`Back to ${label}`}>
        <ArrowLeft aria-hidden />
        {label}
      </Link>
    </Button>
  );
}

/** Permissions and Review for one connection, with how many requests and new actions are waiting. */
function ConnectionTabs({
  connectionId,
  reviewConnectionId,
  active,
}: {
  connectionId: string;
  reviewConnectionId: string;
  active: AppTabKey;
}) {
  const { selectedCompanyId } = useCompany();
  const counts = useQuery({
    queryKey: queryKeys.apps.connectionReviewCounts(selectedCompanyId ?? "__none__", reviewConnectionId),
    queryFn: () => toolsApi.getConnectionReviewCounts(reviewConnectionId),
    enabled: !!selectedCompanyId && !!reviewConnectionId,
    refetchInterval: 30_000,
    staleTime: 15_000,
    refetchOnWindowFocus: false,
  });
  const waiting = (counts.data?.pendingActionRequestCount ?? 0) + ((counts.data?.quarantinedCatalogEntryCount ?? 0) > 0 ? 1 : 0);
  return (
    <nav aria-label="Connection sections" className="flex items-center gap-1">
      {APP_TABS.map((tab) => (
        <Link
          key={tab.key}
          to={appTabHref(connectionId, tab.key)}
          aria-current={tab.key === active ? "page" : undefined}
          className={cn(
            "inline-flex h-8 items-center gap-2 rounded-lg px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring",
            tab.key === active ? "bg-muted font-medium text-foreground" : "text-muted-foreground hover:text-foreground",
          )}
        >
          {tab.label}
          {tab.key === "review" && waiting > 0 ? (
            <span className="inline-flex h-5 items-center rounded-md bg-(--status-task-todo)/15 px-1.5 text-xs font-normal text-(--status-task-icon-todo) tabular-nums">
              {waiting}
              <span className="sr-only"> needing review</span>
            </span>
          ) : null}
        </Link>
      ))}
    </nav>
  );
}

function ToolsLoading({ mcpActions = false }: { mcpActions?: boolean }) {
  return (
    <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground" role="status">
      <Loader2 className="h-4 w-4 animate-spin" />
      {mcpActions ? "Loading MCP actions, this may take a minute." : "Loading tools…"}
    </div>
  );
}


function unverifiedRemoteHost(connection: ToolConnection): string | null {
  const sourceTemplateKey = connection.config?.sourceTemplateKey ?? connection.transportConfig.sourceTemplateKey;
  if (
    connection.transport !== "mcp_remote"
    || (typeof sourceTemplateKey === "string" && sourceTemplateKey.trim())
  ) return null;

  const value = connection.config?.url
    ?? connection.config?.endpoint
    ?? connection.config?.remoteUrl
    ?? connection.transportConfig.url
    ?? connection.transportConfig.endpoint
    ?? connection.transportConfig.remoteUrl;
  if (typeof value !== "string") return null;

  try {
    return new URL(value).host || null;
  } catch {
    return null;
  }
}

function customMcpUrlOf(connection: ToolConnection): string | null {
  const value = connection.config?.url
    ?? connection.config?.endpoint
    ?? connection.config?.remoteUrl
    ?? connection.transportConfig.url
    ?? connection.transportConfig.endpoint
    ?? connection.transportConfig.remoteUrl;
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function customMcpSetupHref(
  connection: ToolConnection,
  mode: "resume" | "reconnect",
  editAuth: boolean,
): string {
  const params = new URLSearchParams();
  params.set(mode, connection.id);
  if (connection.applicationId) params.set("applicationId", connection.applicationId);
  const url = customMcpUrlOf(connection);
  if (url) params.set("link", url);
  if (editAuth) params.set("editAuth", "1");
  return `/apps/byo?${params.toString()}`;
}

function oauthAuthorizationHost(connection: ToolConnection): string | null {
  const oauth = connection.config?.oauth;
  if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) return null;
  const record = oauth as { authorizationUrl?: unknown; issuer?: unknown };
  const candidate = typeof record.authorizationUrl === "string"
    ? record.authorizationUrl
    : typeof record.issuer === "string"
      ? record.issuer
      : null;
  if (!candidate) return null;
  try {
    return new URL(candidate).host || null;
  } catch {
    return null;
  }
}

const CATALOG_AUTH_ERROR_CODES = new Set([
  "oauth_refresh_missing",
  "oauth_reauthorization_required",
  "oauth_challenge",
  "user_authorization_required",
  "grant_credential_invalid",
  "oauth_insufficient_scope",
]);

function isCatalogAuthError(error: unknown): boolean {
  const code = readOAuthApiErrorDetails(error).code;
  return Boolean(code && CATALOG_AUTH_ERROR_CODES.has(code));
}

type StatusInfo = { label: string; tone: "connected" | "attention" | "paused" };

function statusFor(connection: ToolConnection): StatusInfo {
  if (isFirstSignInDraft(connection)) {
    return { label: "Setup incomplete", tone: "attention" };
  }
  if (connection.status === "draft") {
    return { label: "Needs attention", tone: "attention" };
  }
  if (connection.enabled === false || connection.status === "disabled") {
    return { label: "Paused", tone: "paused" };
  }
  if (isAttentionHealthStatus(connection.healthStatus) || (connection.connectionPurpose === "ai" && (connection.healthStatus !== "ok" || aiSubscriptionNeedsIsolatedLogin(connection.config)))) {
    return { label: "Needs attention", tone: "attention" };
  }
  return { label: "Connected", tone: "connected" };
}

function StatusBadge({ status }: { status: StatusInfo }) {
  const klass: Record<StatusInfo["tone"], string> = {
    connected: "bg-(--status-task-done)/15 text-(--status-task-icon-done)",
    attention: "bg-(--status-task-todo)/15 text-(--status-task-icon-todo)",
    paused: "bg-muted text-muted-foreground",
  };
  return (
    <span className={cn("inline-flex h-6 items-center gap-1 rounded-md px-2 text-xs", klass[status.tone])}>
      {status.tone === "connected" && <Check className="size-3" aria-hidden />}
      {status.label}
    </span>
  );
}
