import { describeError } from "@/api/errors";
import { useQuery } from "@tanstack/react-query";
import { aiConnectionsApi } from "@/api/ai-connections";
import { aiConnectionsQueryOptions } from "@/lib/ai-connections-query";
import { AiConnectionCredentialStep } from "@/components/ai-connections/AiConnectionCredentialStep";
import { AiProviderSetup } from "@/components/ai-connections/AiProviderSetup";
import { AiConnectionPoolConnector } from "@/components/ai-connections/AiConnectionPoolConnector";
import { useEffect } from "react";
import { isPluginAppSlug, isRetiredComposioConnection } from "@paperclipai/shared";
import { findComposioCatalogApp } from "@paperclipai/shared/aggregator-app-catalog";
import { toolsApi } from "@/api/tools";
import { queryKeys } from "@/lib/queryKeys";
import { toolConnectionsQuery } from "@/lib/tools-queries";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { ConnectionSetupFlow } from "@/features/connections/ConnectionSetupFlow";
import { aiProviderSetupPreset, getConnectableAppDefinition, normalizeCatalogAppSlug, type ToolConnectionCredentialSource } from "@paperclipai/shared";
import { useConnectorAvailability } from "@/hooks/useConnectorAvailability";
import { useCompany } from "@/context/CompanyContext";
import { Link, useNavigate, useParams, useSearchParams } from "@/lib/router";
import { consumeSkillSourceReturn, skillSourceReturnPath } from "@/lib/skill-source-connect-return";

export { AccessStep, OAuthConnectStateScreen, type OAuthConnectPhase } from "@/features/connections/ConnectionSetupFlow";

export function microsoftTeamsChatConnectHref(
  source: string | null | undefined,
  searchParams: URLSearchParams,
): string | null {
  if (normalizeCatalogAppSlug(source) !== "microsoft-teams-bot") return null;
  const params = new URLSearchParams(searchParams);
  params.delete("source");
  params.delete("appKey");
  params.set("provider", "microsoft-teams");
  if (!params.has("purpose")) params.set("purpose", "chat");
  return `/apps/chat/connect?${params.toString()}`;
}

/** Full-page host for the same setup used by inline connection requests. */
export function AppsConnect({ byoOnly = false, credentialSource = "paperclip_vault" }: {
  byoOnly?: boolean;
  credentialSource?: ToolConnectionCredentialSource;
} = {}) {
  const { selectedCompanyId } = useCompany();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const { appKey } = useParams<{ appKey?: string }>();
  const source = searchParams.get("source") ?? appKey ?? searchParams.get("appKey");
  const reconnectId = searchParams.get("reconnect");
  const aiLoginId = searchParams.get("aiLogin");
  const login = useQuery({ queryKey: ["ai-login-setup", selectedCompanyId, aiLoginId],
    queryFn: () => aiConnectionsApi.loginSetup(selectedCompanyId!, aiLoginId!), enabled: Boolean(selectedCompanyId && aiLoginId) });
  const loginView = useQueryView(login);
  const routedPreset = aiProviderSetupPreset(source);
  const preset = routedPreset?.provider === "google" ? undefined : routedPreset;
  const requestedDefinition = getConnectableAppDefinition(source ?? "");
  const connectorAvailability = useConnectorAvailability();
  const pluginProviderRequested = Boolean(source?.startsWith("ai-provider-"));
  const aiReconnectRequested = Boolean(reconnectId && (preset || pluginProviderRequested || ["openai", "anthropic", "xai", "antigravity"].includes(source ?? "")));
  const aiAccounts = useQuery(
    aiConnectionsQueryOptions(selectedCompanyId, {
      enabled: aiReconnectRequested || pluginProviderRequested,
    }),
  );
  const aiAccountsView = useQueryView(aiAccounts);
  const aiReconnect = aiAccounts.data?.connections.find(c => c.id === reconnectId);
  const pluginProvider = pluginProviderRequested ? aiAccounts.data?.pluginProviders?.find((p) => p.slug === source) : undefined;
  const pluginApp = isPluginAppSlug(source);
  const gallery = useQuery({ queryKey: queryKeys.apps.gallery(selectedCompanyId ?? "__none__"), queryFn: () => toolsApi.listGallery(selectedCompanyId!), enabled: !!selectedCompanyId && (!!source?.startsWith("ai-router-") || pluginApp) });
  const galleryView = useQueryView(gallery);
  const router = gallery.data?.apps.find(app => app.slug === source)?.aiConnectionRouter;
  const toolkit = searchParams.get("targetToolkit");
  const reuseComposio = source === "composio" && Boolean(toolkit && findComposioCatalogApp(toolkit))
    && searchParams.get("new") !== "1" && !searchParams.get("resume") && !searchParams.get("reconnect")
    && !byoOnly && credentialSource === "paperclip_vault";
  const saved = useQuery({
    ...toolConnectionsQuery(selectedCompanyId ?? "__none__"),
    enabled: reuseComposio && Boolean(selectedCompanyId),
  });
  const savedView = useQueryView(saved);
  const hasSavedComposio = reuseComposio && saved.data?.connections.some(connection =>
    connection.config?.sourceTemplateKey === "composio" && connection.transport === "mcp_remote"
    && connection.status === "active" && connection.enabled && !isRetiredComposioConnection(connection));
  useEffect(() => {
    if (hasSavedComposio) navigate(`/apps?source=composio&targetToolkit=${encodeURIComponent(toolkit!)}`, { replace: true });
  }, [hasSavedComposio, toolkit, navigate]);
  const legacyCopilotLink = source === "github" && searchParams.get("method") === "copilot-token";
  const legacyAntigravityLink = source === "google" || source === "google-ai";
  const teamsChatConnectHref = microsoftTeamsChatConnectHref(source, searchParams);
  useEffect(() => {
    if (teamsChatConnectHref) {
      navigate(teamsChatConnectHref, { replace: true });
      return;
    }
    if (!legacyCopilotLink && !legacyAntigravityLink) return;
    const params = new URLSearchParams(searchParams);
    params.delete("appKey");
    params.set("source", legacyCopilotLink ? "github-copilot" : "antigravity");
    navigate(`/apps/connect?${params.toString()}`, { replace: true });
  }, [legacyCopilotLink, legacyAntigravityLink, teamsChatConnectHref, searchParams, navigate]);
  if (legacyCopilotLink || legacyAntigravityLink || teamsChatConnectHref) return null;
  if (reuseComposio && selectedCompanyId && (saved.isPending || savedView.kind === "reconnecting" || hasSavedComposio)) return <p role="status" className="text-sm text-muted-foreground">Checking saved Composio accounts…</p>;
  if (reuseComposio && savedView.kind === "error") return <div className="space-y-3">
    <QueryErrorState error={saved.error} action="load your Composio accounts" onRetry={savedView.retry} retrying={savedView.isFetching} />
    <Button variant="ghost" onClick={() => navigate("/apps")}>Cancel</Button>
  </div>;
  const returningToSkills = source === "github" && selectedCompanyId && skillSourceReturnPath(selectedCompanyId);
  function returnToSkills() {
    const path = selectedCompanyId && consumeSkillSourceReturn(selectedCompanyId);
    if (path) navigate(path);
  }
  if (aiLoginId && selectedCompanyId) {
    if (loginView.kind === "loading" || loginView.kind === "reconnecting") return <p role="status">Loading saved sign-in…</p>;
    if (!login.data) return <p role="alert">{login.error ? describeError(login.error).body : "This sign-in is unavailable."}</p>;
    const { intent, environmentId, connectionId, grantId } = login.data;
    if (connectionId && grantId) return <div className="space-y-4"><p role="status">This account is connected.</p><Button onClick={() => navigate(`/apps/${connectionId}/permissions`)}>View connection</Button></div>;
    return <AiConnectionCredentialStep key={aiLoginId} companyId={selectedCompanyId} {...intent}
      agentIds={intent.agentIds ?? []} allAgents={intent.allAgents ?? false} initialMethod={intent.method} fixedMethod
      environmentId={environmentId} hideName onCancel={() => navigate("/apps")}
      onComplete={binding => navigate(`/apps/${binding.connectionId}/permissions`)} />;
  }
  if ((aiReconnectRequested || pluginProviderRequested) && (aiAccountsView.kind === "loading" || aiAccountsView.kind === "reconnecting")) return <p role="status">Loading connection…</p>;
  if ((aiReconnectRequested || pluginProviderRequested) && aiAccountsView.kind === "error") return <p role="alert">Could not load this connection. Refresh to try again.</p>;
  if (aiReconnectRequested && !aiReconnect) return <p role="alert">This connection is unavailable. Return to Connectors to choose an account.</p>;
  if (pluginProviderRequested && !aiReconnect && (!pluginProvider || !pluginProvider.available)) {
    return <div className="space-y-3">
      <p role="alert">{pluginProvider?.reason || "This AI provider plugin is currently unavailable."}</p>
      <Button asChild variant="ghost"><Link to="/apps">Back to Connectors</Link></Button>
    </div>;
  }
  if (!aiReconnect && requestedDefinition?.experimentalFeatureKey) {
    if (!connectorAvailability.loaded) return <p role="status" className="p-6 text-sm text-muted-foreground">Loading connection settings…</p>;
    if (connectorAvailability.failed) return <p role="alert" className="p-6 text-destructive text-sm">Could not load connector availability. Refresh to try again.</p>;
    if (!connectorAvailability.enabled(requestedDefinition)) {
      return <div className="space-y-3 p-6">
        <p role="status" className="text-sm text-muted-foreground">{requestedDefinition.name} is not available on this instance.</p>
        <Button asChild variant="ghost"><Link to="/apps">Back to Connectors</Link></Button>
      </div>;
    }
  }
  if (selectedCompanyId && (preset || pluginProvider || aiReconnect?.routing)) return (
    <AiProviderSetup
      key={reconnectId ?? source}
      companyId={selectedCompanyId}
      reconnect={aiReconnect}
      initialProvider={preset?.provider}
      initialProtocol={preset?.protocol ?? pluginProvider?.protocol}
      initialPluginKey={pluginProvider?.pluginKey}
      providerLabel={preset?.label ?? pluginProvider?.name}
      onCancel={() => navigate("/apps")}
      onComplete={binding => navigate(`/apps/${binding.connectionId}/permissions`)}
    />
  );
  if (source?.startsWith("ai-router-")) {
    if (gallery.isPending || galleryView.kind === "reconnecting") return <p role="status">Loading connector…</p>;
    if (galleryView.kind === "error") return <QueryErrorState error={gallery.error} action="load the connector" onRetry={galleryView.retry} retrying={galleryView.isFetching} />;
    if (!router) return <p role="alert">This connection pool plugin is unavailable. Enable it in Plugins.</p>;
    return <AiConnectionPoolConnector pluginKey={router.pluginKey} />;
  }
  // A plugin-provided connector is known only from the host gallery, which
  // also registers it for the setup flow's catalog lookups.
  if (pluginApp) {
    if (gallery.isPending || galleryView.kind === "reconnecting") return <p role="status">Loading connector…</p>;
    if (galleryView.kind === "error") return <QueryErrorState error={gallery.error} action="load the connector" onRetry={galleryView.retry} retrying={galleryView.isFetching} />;
    if (!gallery.data?.apps.some(app => app.slug === source)) return <div className="space-y-3">
      <p role="alert">This connector is unavailable. Ask an instance admin to enable its plugin.</p>
      <Button variant="ghost" onClick={() => navigate("/apps")}>Back to Connectors</Button>
    </div>;
  }
  return <ConnectionSetupFlow byoOnly={byoOnly} credentialSource={credentialSource} host="page"
    onComplete={returningToSkills ? returnToSkills : undefined}
    onCancel={returningToSkills ? returnToSkills : undefined} />;
}
