import { useMemo } from "react";
import { ArrowUpRight } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import {
  getAppDefinitionForApplicationKey,
  getCatalogAppStoreDefinition,
  getCatalogConnectableAppDefinition,
  type ToolConnection,
} from "@paperclipai/shared";
import { toolsApi } from "@/api/tools";
import { AgentPanel } from "@/components/agent-detail/AgentPanels";
import { Button } from "@/components/ui/button";
import { Link } from "@/lib/router";
import { queryKeys } from "@/lib/queryKeys";
import { effectiveAgentConnectionsQuery, toolApplicationsQuery } from "@/lib/tools-queries";
import {
  appApplicationSourceSlug,
  appConnectionSourceSlug,
  appDefinitionDarkLogoUrl,
  appDefinitionLogoUrl,
} from "../apps/app-definition-display";
import { AppLogo } from "../apps/AppLogo";

const SHOWN_LOGOS = 3;

export function AgentAllowedConnectors({
  agentId,
  agentUrlKey,
  companyId,
}: {
  agentId: string;
  agentUrlKey?: string;
  companyId: string;
}) {
  const effective = useQuery(effectiveAgentConnectionsQuery(companyId, agentId));
  const connections = useQuery({
    queryKey: [...queryKeys.tools.connections(companyId), "permissions"],
    queryFn: ({ signal }) => toolsApi.listConnections(companyId, { view: "permissions", signal }),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const applications = useQuery(toolApplicationsQuery(companyId));

  const apps = useMemo(() => {
    const connectionById = new Map((connections.data?.connections ?? []).map((connection) => [connection.id, connection]));
    const appById = new Map((applications.data?.applications ?? []).map((application) => [application.id, application]));
    const seen = new Map<
      string,
      { id: string; name: string; brandKey: string; logoUrl?: string; darkLogoUrl?: string }
    >();
    for (const connectionId of effective.data?.allowedConnectionIds ?? []) {
      const connection = connectionById.get(connectionId);
      const application = connection ? appById.get(connection.applicationId) : undefined;
      if (!application || seen.has(application.id)) continue;
      const connectionSlug = appConnectionSourceSlug(connection as ToolConnection);
      const applicationSlug = appApplicationSourceSlug(application);
      const definition =
        getAppDefinitionForApplicationKey(application.applicationKey) ??
        getCatalogConnectableAppDefinition(connectionSlug ?? applicationSlug) ??
        getCatalogAppStoreDefinition(connectionSlug ?? applicationSlug);
      const brandKey = definition?.slug ?? connectionSlug ?? applicationSlug ?? application.name;
      seen.set(application.id, {
        id: application.id,
        name: application.name,
        brandKey,
        logoUrl: appDefinitionLogoUrl(definition),
        darkLogoUrl: appDefinitionDarkLogoUrl(definition),
      });
    }
    return [...seen.values()];
  }, [applications.data?.applications, connections.data?.connections, effective.data?.allowedConnectionIds]);

  const loading = effective.isLoading || connections.isLoading || applications.isLoading;
  const failed = effective.error || connections.error || applications.error;
  const appsHref = `/apps?source=installed&agent=${encodeURIComponent(agentUrlKey ?? agentId)}`;

  return (
    <AgentPanel
      title="Allowed connectors"
      aria-label="Allowed connectors"
      action={
        <Button variant="ghost" size="icon-xs" asChild>
          <Link to={appsHref} aria-label="Manage connectors" title="Manage connectors">
            <ArrowUpRight className="size-4" />
          </Link>
        </Button>
      }
    >
      <div className="flex min-w-0 flex-1 flex-col justify-center px-(--agent-detail-module-inset) pb-(--agent-detail-module-inset)">
        {loading ? (
          <p role="status" className="text-xs text-muted-foreground">Resolving access…</p>
        ) : failed ? (
          <p role="alert" className="text-xs text-destructive">Couldn’t load this agent’s connectors.</p>
        ) : apps.length === 0 ? (
          <p className="text-xs text-muted-foreground">No connectors are allowed yet.</p>
        ) : (
          <ul aria-label="Connectors" className="flex max-h-(--agent-detail-logo-rows-h) flex-wrap gap-3 overflow-hidden">
            {apps.slice(0, SHOWN_LOGOS).map((app) => (
              <li key={app.id} className="flex shrink-0" title={app.name}>
                <AppLogo
                  name={app.name}
                  brandKey={app.brandKey}
                  logoUrl={app.logoUrl}
                  darkLogoUrl={app.darkLogoUrl}
                  size={24}
                  compact
                />
              </li>
            ))}
          </ul>
        )}
      </div>
    </AgentPanel>
  );
}
