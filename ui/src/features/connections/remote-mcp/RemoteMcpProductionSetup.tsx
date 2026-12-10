import { bindAccount } from "@/lib/account-scope";
import { connectionIntentsApi } from "@/api/connection-intents";
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isAppAggregator, aggregatorManagementUrl } from "@paperclipai/shared/aggregator-apps";
import { REMOTE_MCP_CONNECTOR_METHODS, type ConnectionIntentSetupOptions, type ToolConnection } from "@paperclipai/shared";
import { askFirstCatalogEntryIdsFor } from "../connection-defaults";
import { RemoteMcpAccountChoice } from "./RemoteMcpAccountChoice";
import { readConnectionIntentOAuthOutcome, type ConnectionSetupFlowProps } from "../ConnectionSetupFlow";
import { agentsApi } from "@/api/agents";
import { assignConnectionToGroups } from "@/api/agentGroups";
import { useCompanyAdminAccess } from "@/pages/agent-groups/agent-group-identity";
import { toolsApi } from "@/api/tools";
import { resolveAccountUserId } from "@/api/companies-query";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { useCompany } from "@/context/CompanyContext";
import { findAggregatorApp } from "@paperclipai/shared/aggregator-app-catalog";
import { useNavigate, useSearchParams } from "@/lib/router";
import { resolveAuthorizationTarget } from "@/lib/authorizationUrl";
import { readOAuthWindowOutcome } from "@/lib/oauthWindowOutcome";
import { queryKeys } from "@/lib/queryKeys";
import { RemoteMcpConnectionSetup } from "./RemoteMcpConnectionSetup";
import { remoteMcpProviders, type RemoteMcpProviderId } from "./providers";
import type { RemoteMcpSetupActions, RemoteMcpSetupState } from "./types";
import { describeError } from "@/api/errors";

function readAccessDraft(key: string): Partial<RemoteMcpSetupState> {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (!value || !["organization", "user"].includes(value.grantKind) || typeof value.allAgents !== "boolean" || !Array.isArray(value.agentIds)) return {};
    const groupIds = Array.isArray(value.groupIds) ? value.groupIds.filter((id: unknown) => typeof id === "string") : [];
    return { grantKind: value.grantKind, allAgents: value.allAgents, agentIds: value.agentIds.filter((id: unknown) => typeof id === "string"), byGroups: value.byGroups === true, groupIds };
  } catch { return {}; }
}

export function RemoteMcpProductionSetup({ providerId, connection, host = "page", interactionId,
  upstreamServiceName, requestedAgentId, requiredAgentId, setupAccess, existingConnections = [], forceNewConnection, onUseExisting, onComplete, onCancel, onPhaseChange,
}: ConnectionSetupFlowProps & { providerId: RemoteMcpProviderId; connection?: ToolConnection }) {
  const provider = remoteMcpProviders[providerId];
  const { selectedCompanyId } = useCompany();
  const companyAdminAccess = useCompanyAdminAccess(selectedCompanyId);
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  let targetToolkit = searchParams.get("targetToolkit");
  if (!targetToolkit && connection && host === "page") {
    try { targetToolkit = sessionStorage.getItem(`paperclip:mcp-upstream-app:${selectedCompanyId}:${connection.id}`); } catch { /* Storage may be disabled. */ }
  }
  const targetApp = findAggregatorApp(providerId, targetToolkit);
  const targetRoute = targetApp?.routes.find((route) => route.provider === providerId);
  upstreamServiceName ??= targetApp?.name;
  const oauthOutcome = connection ? searchParams.get("oauth") : null;
  const queries = useQueryClient();
  const accessDraftKey = `paperclip:mcp-access-draft:${selectedCompanyId}:${interactionId || providerId}`;
  const intentDraftKey = `paperclip:mcp-intent-draft:${selectedCompanyId}:${interactionId}`;
  const popup = useRef<Window | null>(null);
  useEffect(() => () => {
    popup.current?.close();
    popup.current = null;
  }, []);
  const [showChoices, setShowChoices] = useState(!connection && !forceNewConnection && existingConnections.length > 0 && Boolean(onUseExisting));
  const [choicePending, setChoicePending] = useState<string | null>(null);
  const [choiceError, setChoiceError] = useState<string | null>(null);
  const savedConnection = useRef(connection);
  const busy = useRef(false);
  const authorizationUrl = useRef<string | undefined>(undefined);
  const savedAudience = connection?.status === "draft" && setupAccess?.connectionId === connection.id
    ? setupAccess.access : undefined;
  const hydratedAudience = useRef<string | null>(null);
  const [state, setState] = useState<RemoteMcpSetupState>(() => ({
    // PAP-659 C0: there is no Access step on the way in. The resolved default
    // is stated on the connect screen and changed in its Advanced disclosure;
    // `access` survives only as a management screen reached after connecting.
    step: "connect", grantKind: connection ? connection.credentialPolicy === "per_user" ? "user" : "organization" : requestedAgentId ? "user" : "organization",
    setupComplete: Boolean(connection && connection.status !== "draft"),
    url: typeof connection?.config?.url === "string" ? connection.config?.url : provider.defaultUrl,
    managementUrl: typeof connection?.config?.managementUrl === "string" ? connection.config.managementUrl : "",
    auth: connection?.config?.mcpAuthMode === "bearer" ? "bearer" : connection?.authKind === "api_key" ? "headers" : provider.supportsBrowserAuth ? "auto" : "none",
    token: "", headers: [], connectStatus: oauthOutcome === "denied" ? "cancelled" : oauthOutcome === "failed" ? "oauth_failed" : "idle", connected: false,
    identity: null, allAgents: true, agentIds: [], permissions: {}, tools: [], notice: connection?.authKind === "api_key" ? "Saved credentials are retained when these fields are left blank. Enter a replacement only to change them." : null, refreshing: false,
    ...(!connection ? readAccessDraft(accessDraftKey) : {}),
    ...(savedAudience ? { allAgents: savedAudience === "all_agents", agentIds: savedAudience === "all_agents" ? [] : savedAudience.agentIds } : {}),
    ...(requestedAgentId ? { allAgents: false, agentIds: [requestedAgentId] } : {}),
  }));
  const installs = useQuery({ queryKey: queryKeys.tools.connectionInstalls(connection?.id ?? "__new__"), queryFn: () => toolsApi.getConnectionInstalls(connection!.id), enabled: !!connection });
  const installsView = useQueryView(installs);
  const agents = useQuery({
    queryKey: queryKeys.agents.list(selectedCompanyId!), queryFn: () => agentsApi.list(selectedCompanyId!), enabled: !!selectedCompanyId,
  });
  useEffect(() => {
    const savedInstalls = installs.data?.installs;
    if (!savedInstalls || requestedAgentId) return;
    if (savedAudience) {
      const key = JSON.stringify(savedAudience);
      if (hydratedAudience.current === key) return;
      hydratedAudience.current = key;
    }
    setState((s) => ({ ...s,
      allAgents: savedAudience ? savedAudience === "all_agents" : savedInstalls.some((i) => i.targetType === "company"),
      agentIds: savedAudience ? savedAudience === "all_agents" ? [] : savedAudience.agentIds : savedInstalls.filter((i) => i.targetType === "agent").map((i) => i.targetId),
    }));
  }, [installs.data, requestedAgentId, savedAudience]);
  useEffect(() => {
    if (connection) return;
    try { sessionStorage.setItem(accessDraftKey, JSON.stringify({ grantKind: state.grantKind, allAgents: state.allAgents, agentIds: state.agentIds, byGroups: state.byGroups, groupIds: state.groupIds })); } catch { /* Storage can be disabled. */ }
  }, [connection, accessDraftKey, state.grantKind, state.allAgents, state.agentIds, state.byGroups, state.groupIds]);
  useEffect(() => {
    if (!companyAdminAccess.loaded || companyAdminAccess.isAdmin || requestedAgentId || state.setupComplete || state.byGroups) return;
    setState((s) => ({ ...s, byGroups: true, allAgents: false, agentIds: [] }));
  }, [companyAdminAccess.isAdmin, companyAdminAccess.loaded, requestedAgentId, state.byGroups, state.setupComplete]);
  useEffect(() => {
    if (!interactionId) return;
    let disposed = false;
    const receive = async (event: MessageEvent) => {
      const outcome = readConnectionIntentOAuthOutcome(event, window.location.origin, interactionId);
      if (!outcome) return;
      if (outcome === "connected") {
        // The host verifies durable acceptance; a postMessage is never proof.
        if (onComplete) onComplete({ resolvedByCallback: true });
        else if (host === "page") {
          const account = bindAccount(queries);
          try {
            const verified = await connectionIntentsApi.setupOptions(interactionId);
            if (disposed || !account.isCurrentScope()) return;
            if (verified.interaction.status !== "accepted") throw new Error("Authorization has not been confirmed yet. Try again.");
            navigate(`/issues/${verified.interaction.issueId}`);
          } catch {
            if (disposed || !account.isCurrentScope()) return;
            setState((s) => ({ ...s, connectStatus: "oauth_failed" }));
          }
        }
      } else {
        setState((s) => ({ ...s, connectStatus: outcome === "declined" ? "cancelled" : "oauth_failed" }));
        onPhaseChange?.("needs_retry");
      }
    };
    window.addEventListener("message", receive);
    return () => { disposed = true; window.removeEventListener("message", receive); };
  }, [host, interactionId, onComplete, onPhaseChange, navigate, queries, selectedCompanyId]);
  const edit = (patch: Partial<RemoteMcpSetupState>) => setState((s) => ({ ...s, ...patch }));
  const finish = async (id: string) => {
    try { sessionStorage.removeItem(accessDraftKey); } catch { /* Storage can be disabled. */ }
    await queries.invalidateQueries({ queryKey: ["tools"] });
    if (isAppAggregator(providerId)) {
      // Account inventory is an observation through this human's gateway, not a setup task.
      void resolveAccountUserId(queries).then(userId => {
        const key = queryKeys.tools.aggregatorApps(id, userId);
        return queries.fetchQuery({ queryKey: [...key, "sync"], queryFn: () => toolsApi.syncAggregatorApps(id), staleTime: 0 })
          .then(result => queries.setQueryData(key, result));
      }).catch(() => undefined);
    }
    if (onComplete) onComplete({ connectionId: id });
    else if (providerId === "composio") {
      try { sessionStorage.removeItem(`paperclip:mcp-upstream-app:${selectedCompanyId}:${id}`); } catch { /* Storage may be disabled. */ }
      navigate(`/apps/${id}/permissions`);
    }
    else if (host === "page" && targetApp && targetRoute) {
      try { sessionStorage.removeItem(`paperclip:mcp-upstream-app:${selectedCompanyId}:${id}`); } catch { /* Storage may be disabled. */ }
      navigate("/apps");
    } else if (isAppAggregator(providerId)) navigate("/apps");
    else navigate(`/apps/${id}/permissions`);
  };
  useEffect(() => {
    if (state.connectStatus !== "sign_in" || !savedConnection.current) return;
    const id = savedConnection.current.id;
    let cancelled = false;
    let checking = false;
    const check = async () => {
      if (checking || cancelled) return;
      // Reconnect can begin with an already-active row. Wait for this attempt’s callback.
      const outcome = readOAuthWindowOutcome(popup.current, id);
      if (outcome === "waiting") return;
      if (outcome !== "connected") {
        popup.current?.close();
        popup.current = null;
        setState((s) => ({ ...s, connectStatus: outcome === "failed" ? "oauth_failed" : "cancelled" }));
        onPhaseChange?.("needs_retry");
        return;
      }
      if (interactionId) return; // The intent callback and host own durable acceptance.
      checking = true;
      try {
        const saved = await toolsApi.getConnection(id);
        if (!cancelled && saved.status === "active") {
          cancelled = true;
          popup.current?.close();
          popup.current = null;
          await finish(id);
        }
      } catch { /* Keep the saved sign-in and allow a later focus or poll to retry. */ }
      finally { checking = false; }
    };
    const timer = window.setInterval(() => void check(), 2000);
    window.addEventListener("focus", check);
    return () => { cancelled = true; window.clearInterval(timer); window.removeEventListener("focus", check); };
  }, [state.connectStatus, interactionId]);
  const submit = async (saveDraft = false) => {
    if (busy.current || !selectedCompanyId || (connection && !installs.data)) return;
    if (!saveDraft && (!connection || connection.status === "draft") && requiredAgentId && !state.allAgents && !state.agentIds.includes(requiredAgentId)) {
      edit({ notice: "Include the requesting agent or choose all agents to continue this task." });
      return;
    }
    try {
      const url = new URL(state.url.trim());
      if (!["http:", "https:"].includes(url.protocol)) throw new Error();
    } catch { edit({ connectStatus: "invalid_url" }); return; }
    // Reserve the window while handling the click so popup blockers do not
    // discard the later OAuth response. URL/token-only providers never need it.
    if (!saveDraft && state.auth === "auto" && (!popup.current || popup.current.closed)) {
      try {
        popup.current = window.open("about:blank", "_blank", "popup,width=720,height=760,resizable=yes,scrollbars=yes");
        // Task-bound callbacks must work in both page and dialog hosts.
        if (popup.current && !interactionId) popup.current.opener = null;
      } catch { popup.current = null; }
    }
    busy.current = true;
    edit({ connectStatus: "connecting", notice: null });
    try {
      const credentials: Record<string, string> = {};
      if (state.auth === "bearer" && state.token.trim()) credentials["credentials.authorization"] = state.token.trim();
      if (state.auth === "headers" || state.auth === "bearer") {
        for (const header of state.headers) {
          if (!header.name.trim() && !header.value) continue;
          if (!header.name.trim() || !header.value) throw new Error("Enter both a name and value for each header.");
          credentials[`headers.${header.name.trim()}`] = header.value;
        }
      }
      const managementUrl = providerId === "executor" && state.managementUrl?.trim()
        ? aggregatorManagementUrl("executor", state.managementUrl.trim()) : null;
      if (providerId === "executor" && state.managementUrl?.trim() && !managementUrl) throw new Error("Use an HTTPS console URL without credentials.");
      const prior = savedConnection.current;
      const result = await toolsApi.connectApp(selectedCompanyId, {
        galleryKey: providerId, connectionMethodKey: REMOTE_MCP_CONNECTOR_METHODS[providerId],
        name: provider.name, link: state.url.trim(), grantKind: state.grantKind,
        authMode: state.auth === "headers" ? "custom_headers" : state.auth,
        credentialValues: credentials, saveDraft,
        ...(prior ? prior.status === "draft" ? { resumeConnectionId: prior.id } : { reconnectConnectionId: prior.id } : {}),
      });
      if (managementUrl) {
        result.connection = await toolsApi.updateConnection(result.connectionId, { config: { ...result.connection.config, managementUrl } });
      }
      savedConnection.current = result.connection;
      if (host === "page" && targetRoute) {
        try { sessionStorage.setItem(`paperclip:mcp-upstream-app:${selectedCompanyId}:${result.connectionId}`, targetRoute.toolkit); } catch { /* Storage may be disabled. */ }
      }
      if (interactionId) {
        try { sessionStorage.setItem(intentDraftKey, result.connectionId); } catch { /* Storage may be disabled. */ }
      }
      // Persist the Access step before leaving for OAuth. Reconnect retains its existing installs.
      if (!interactionId && !requestedAgentId && (!prior || prior.status === "draft") && state.byGroups) {
        await assignConnectionToGroups(result.connectionId, state.groupIds ?? []);
      } else if (!interactionId && !requestedAgentId && (!prior || prior.status === "draft")) {
        await toolsApi.putConnectionInstalls(result.connectionId, state.allAgents
          ? [{ targetType: "company", targetId: selectedCompanyId }]
          : state.agentIds.map((targetId) => ({ targetType: "agent", targetId })));
      }
      if (interactionId && (!connection || connection.status === "draft") && (saveDraft || result.auth?.kind === "oauth")) {
        const interaction = await connectionIntentsApi.setPhase(interactionId, saveDraft ? "requested" : "authorizing", {
          connectionId: result.connectionId,
          access: state.allAgents ? "all_agents" : { agentIds: state.agentIds },
        });
        queries.setQueryData<ConnectionIntentSetupOptions>(["connection-intent", interactionId, "setup-options"],
          current => current ? { ...current, interaction } : current);
      }
      if (saveDraft) { if (onCancel) onCancel(); else navigate("/apps"); return; }
      if (result.auth?.kind === "oauth") {
        onPhaseChange?.("authorizing");
        const oauth = await toolsApi.startOAuth(result.connectionId, { asCurrentUser: result.connection.credentialPolicy === "per_user", ...(interactionId ? { interactionId } : {}) });
        const target = resolveAuthorizationTarget(oauth.authorizationUrl);
        if (!target.ok) throw new Error(target.message);
        authorizationUrl.current = target.url;
        edit({ connectStatus: "sign_in", token: "", headers: [] });
        try {
          if (!popup.current || popup.current.closed) throw new Error("Sign-in window unavailable");
          popup.current.location.assign(target.url);
          popup.current.focus();
        } catch {
          // The connection and OAuth session already exist. Preserve them and
          // let the native sign-in link recover a blocked browser handoff.
          edit({ notice: "Paperclip couldn’t open sign-in. Use the sign-in link below to continue." });
          onPhaseChange?.("needs_retry");
        }
        return;
      }
      popup.current?.close();
      popup.current = null;
      // The server retains existing permissions when reconnecting. Only a fresh setup enables everything.
      {
        const enabled = new Set(result.catalog.filter((tool) => tool.status === "active").map((tool) => tool.id));
        await toolsApi.finishApp(selectedCompanyId, result.connectionId, {
          enabledCatalogEntryIds: [...enabled],
          // PAP-659 C6a/C7: this path used to send an empty list, so the four
          // gateway connectors were the one place the armed write gate did not
          // apply. The policy now comes from the same helper as the catalog flow.
          askFirstCatalogEntryIds: askFirstCatalogEntryIdsFor(result, (id) => enabled.has(id)),
          access: requestedAgentId ? { agentIds: companyAdminAccess.isAdmin ? [requestedAgentId] : [] } : state.byGroups ? { agentIds: [] } : state.allAgents ? "all_agents" : { agentIds: state.agentIds },
          ...(requestedAgentId ? { preserveExistingAccess: true } : {}),
        });
      }
      await finish(result.connectionId);
    } catch (error) {
      popup.current?.close();
      popup.current = null;
      onPhaseChange?.("needs_retry");
      edit({ connectStatus: "idle", notice: describeError(error).body });
    } finally { busy.current = false; }
  };
  const actions: RemoteMcpSetupActions = {
    edit, navigate: (step) => edit({ step }), connect: () => { void submit(); },
    cancelConnect: () => { if (!busy.current) { popup.current?.close(); popup.current = null; edit({ connectStatus: "cancelled" }); onPhaseChange?.("needs_retry"); } },
    openProvider: (purpose) => {
      if (purpose === "sign_in" && authorizationUrl.current) {
        // The real anchor owns navigation, including in embedded browsers.
        // Do not also redirect the board or open a second scripted window.
        popup.current = null;
        edit({ connectStatus: "sign_in", notice: null });
        onPhaseChange?.("authorizing");
      }
      else window.open(provider.setupUrl, "_blank", "noopener,noreferrer");
    },
    saveExit: () => {
      if (busy.current) return;
      if (state.url.trim()) void submit(true);
      else if (onCancel) onCancel();
      else navigate("/apps");
    },
    resumeDraft: () => edit({ step: "connect" }), finish: () => { if (savedConnection.current) void finish(savedConnection.current.id); },
    refresh: () => {}, reconnect: () => edit({ step: "connect" }), disconnect: () => {},
  };
  if (showChoices && onUseExisting) return <RemoteMcpAccountChoice
    providerName={provider.name} upstreamServiceName={upstreamServiceName}
    connections={existingConnections} pendingId={choicePending} error={choiceError}
    onCancel={onCancel} onConnectNew={() => setShowChoices(false)} onSelect={(id) => {
      setChoicePending(id); setChoiceError(null);
      void onUseExisting(id).catch((error) => { setChoiceError(describeError(error).body); setChoicePending(null); });
    }} />;
  // Saved access already loaded stays in place through a transient refetch failure.
  if (connection && !installs.data) return <div className="space-y-3 p-8">{installsView.kind === "error"
    ? <QueryErrorState error={installs.error} action="load saved access" onRetry={installsView.retry} retrying={installsView.isFetching} />
    : <p>Loading saved access…</p>}</div>;
  // Header Cancel abandons unsaved input, including invalid URLs. The separate
  // Save & exit action persists a resumable draft through actions.saveExit.
  return <RemoteMcpConnectionSetup companyId={selectedCompanyId!} onCancel={onCancel ?? (() => navigate("/apps"))} upstreamServiceName={upstreamServiceName} host={host} lockedAgentId={requestedAgentId} authorizationUrl={authorizationUrl.current} provider={provider} connectionId={savedConnection.current?.id ?? ""} fixedGrantKind={savedConnection.current ? savedConnection.current.credentialPolicy === "per_user" ? "user" : "organization" : undefined} state={state} actions={actions} agents={agents.data ?? []} canChooseAgents={companyAdminAccess.isAdmin} />;
}
