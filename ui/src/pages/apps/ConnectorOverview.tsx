import type { ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink } from "lucide-react";
import { agentsApi } from "@/api/agents";
import { toolsApi } from "@/api/tools";
import { AgentAvatar } from "@/components/AgentAvatar";
import { PageTabBar } from "@/components/PageTabBar";
import { TriggersPausedBanner } from "@/components/settings/TriggersPausedBanner";
import { Button } from "@/components/ui/button";
import { Tabs } from "@/components/ui/tabs";
import { connectionTransportLabel } from "@/lib/connection-transport-label";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useSearchParams } from "@/lib/router";
import { installStateFrom } from "@/lib/tool-installs";
import type { ConnectorRowModel } from "./Browse";
import { AppLogo } from "./AppLogo";
import { PluginSkills } from "./PluginSkills";
import { PluginPermissions } from "./PluginPermissions";
import { PluginInformation, pluginHost, pluginSignIn } from "./PluginPageSections";
import { accessFrom } from "./app-detail/saved-permissions";
import type { PluginTileState } from "./PluginMarketplace";

const sections = [
  { value: "accounts", label: "Accounts" },
  { value: "tools", label: "Tools" },
  { value: "agents", label: "Agents" },
  { value: "triggers", label: "Triggers" },
  { value: "settings", label: "Settings" },
];

function ConnectorAgents({ row, companyId }: { row: ConnectorRowModel; companyId: string }) {
  const connections = row.connections.filter((connection) => connection.connectionPurpose === "tool" && connection.enabled);
  const profiles = useQueries({
    queries: connections.map((connection) => ({
      queryKey: queryKeys.tools.connectionProfileConfiguration(companyId, connection.id),
      queryFn: ({ signal }) => toolsApi.listConnectionProfileConfiguration(connection.id, { signal, fresh: true }),
    })),
  });
  const agents = useQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
  });
  if (agents.isError || profiles.some((query) => query.isError)) {
    return <p role="alert" className="text-sm text-destructive">Could not load agent access.</p>;
  }
  if (agents.isPending || profiles.some((query) => query.isPending)) {
    return <p role="status" className="text-sm text-muted-foreground">Loading agent access…</p>;
  }

  const access = connections.map((connection, index) => {
    const profile = profiles[index]?.data?.profiles.find((entry) => entry.profileKey === `app:${connection.id}`);
    return { connection, scope: accessFrom(profile, installStateFrom(connection.installs)) };
  });
  const endpointAgents = new Set(row.chatEndpoints.map((endpoint) => endpoint.assignedAgentId));
  const allowedAgents = (agents.data ?? []).filter((agent) => agent.status !== "terminated" &&
    (endpointAgents.has(agent.id) || access.some(({ scope }) => scope.mode === "all" || scope.agentIds.has(agent.id))));

  return (
    <div className="flex flex-col gap-3">
      {allowedAgents.length ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {allowedAgents.map((agent) => (
            <li key={agent.id} className="flex items-center gap-2 px-3 py-2 text-sm">
              <AgentAvatar agent={agent} size={24} />
              <Link className="underline-offset-4 hover:underline" to={`/agents/${agent.id}/runtime`}>{agent.name}</Link>
            </li>
          ))}
        </ul>
      ) : <p className="text-sm text-muted-foreground">No agents have access through these accounts.</p>}
      {access.map(({ connection }) => (
        <Link key={connection.id} to={`/apps/${connection.id}/permissions`} className="text-sm text-muted-foreground underline underline-offset-4">
          Manage access · {connection.name}
        </Link>
      ))}
    </div>
  );
}

export function ConnectorOverview({
  row, companyId, status, category, accounts, accountName, nextStep, onNavigate,
}: {
  row: ConnectorRowModel;
  companyId: string;
  status: PluginTileState;
  category: string;
  accounts: ReactNode;
  accountName: Parameters<typeof PluginPermissions>[0]["accountName"];
  nextStep: { label: string; disabled?: boolean; onSelect: () => void } | null;
  onNavigate: (href: string) => void;
}) {
  const [params, setParams] = useSearchParams();
  const tab = sections.find((section) => section.value === params.get("section"))?.value ?? "accounts";
  const changeTab = (section: string) => {
    const next = new URLSearchParams(params);
    if (section === "accounts") next.delete("section");
    else next.set("section", section);
    setParams(next);
  };
  const initialTab = params.get("from");
  const backHref = initialTab === "added" || initialTab === "channels" ? `/apps?tab=${initialTab}` : "/apps";
  const toolConnections = row.connections.filter((connection) => connection.connectionPurpose === "tool");
  const toolQueries = useQueries({ queries: toolConnections.map((connection) => ({
    queryKey: queryKeys.tools.catalog(connection.id),
    queryFn: () => toolsApi.listCatalog(connection.id),
  })) });
  const tools = new Set(toolQueries.flatMap((query) => (query.data?.catalog ?? [])
    .filter((entry) => entry.status === "active").map((entry) => entry.toolName)));
  const upstreamAccounts = row.upstreamCatalogApp ? (row.upstreamApps ?? []).reduce((sum, app) => sum + app.accounts.length, 0) : 0;
  const accountCount = row.connections.length + row.chatEndpoints.length + upstreamAccounts;
  const transports = [...new Set(row.connections.map((connection) => connectionTransportLabel(connection.transport)))];
  if (row.chatEndpoints.length) transports.push("Channel");
  const statusLabel = status === "connected" ? "Connected" : status === "attention" ? "Needs attention" : "Needs account";
  const summary = [
    ["Status", statusLabel],
    ["Provider", row.name],
    ["Runs over", transports.join(", ") || (row.aggregatorApp ? "MCP" : "—")],
    ["Accounts", accountCount],
    ["Tools", toolQueries.some((query) => query.isPending || query.isError) ? "—" : tools.size],
  ];

  return (
    <div className="flex flex-col gap-5">
      <Link to={backHref} className="inline-flex w-fit items-center gap-2 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" aria-hidden="true" /> Connectors
      </Link>
      <div className="flex items-center gap-3">
        <AppLogo name={row.name} brandKey={row.brandKey} logoUrl={row.logoUrl} darkLogoUrl={row.darkLogoUrl} size={36} />
        <h1 className="text-xl font-semibold">{row.name}</h1>
      </div>
      <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-border bg-muted/30 px-4 py-3 text-sm sm:grid-cols-5">
        {summary.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-muted-foreground">{label}</dt>
            <dd className="truncate font-medium">{value}</dd>
          </div>
        ))}
      </dl>
      {status !== "connected" && nextStep ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/40 px-4 py-3">
          <p className="text-sm font-medium">{status === "available" ? `${row.name} needs an account` : `${row.name} needs your attention`}</p>
          <Button size="sm" disabled={nextStep.disabled} onClick={nextStep.onSelect}>{nextStep.label}</Button>
        </div>
      ) : null}
      <Tabs value={tab} onValueChange={changeTab}>
        <PageTabBar items={sections} value={tab} onValueChange={changeTab} align="start" ariaLabel="Connector sections" />
      </Tabs>
      {tab === "accounts" ? accounts : null}
      {tab === "tools" ? toolConnections.length > 0 ? (
        <PluginPermissions companyId={companyId} connections={toolConnections} accountName={accountName} onNavigate={onNavigate} />
      ) : <p className="text-sm text-muted-foreground">This connector has no tool catalog yet.</p> : null}
      {tab === "agents" ? <ConnectorAgents row={row} companyId={companyId} /> : null}
      {tab === "triggers" ? (
        <div className="flex flex-col gap-3">
          <TriggersPausedBanner />
          {row.chatEndpoints.length ? (
            <ul className="divide-y divide-border rounded-lg border border-border">
              {row.chatEndpoints.map((endpoint) => (
                <li key={endpoint.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
                  <span>{endpoint.requireAtMention ? "When mentioned in a message" : "When a message arrives"}</span>
                  <span className="text-muted-foreground">{endpoint.assignedAgentName}</span>
                </li>
              ))}
            </ul>
          ) : <p className="text-sm text-muted-foreground">No triggers are linked to this connector.</p>}
          <Link to="/company/settings/triggers" className="w-fit text-sm text-muted-foreground underline underline-offset-4">View company triggers</Link>
        </div>
      ) : null}
      {tab === "settings" ? (
        <div className="flex flex-col gap-3">
          <PluginSkills companyId={companyId} slug={row.slug} name={row.name} connectionIds={row.connections.map((connection) => connection.id)} onNavigate={onNavigate} />
          <PluginInformation category={category} signIn={pluginSignIn(row.entry?.methods)} host={pluginHost(row.entry?.methods)} docsUrl={row.entry?.docsUrl} />
          {row.connections.map((connection) => (
            <Link key={connection.id} to={`/apps/${connection.id}/permissions`} className="inline-flex w-fit items-center gap-2 text-sm underline underline-offset-4">
              Manage {accountName(connection)} <ExternalLink className="size-3.5" aria-hidden="true" />
            </Link>
          ))}
        </div>
      ) : null}
    </div>
  );
}
