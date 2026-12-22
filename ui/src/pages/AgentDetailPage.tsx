import { useEffect, useMemo } from "react";
import { useBreadcrumbs } from "@/context/BreadcrumbContext";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams, Link } from "@/lib/router";
import { useCompany } from "@/context/CompanyContext";
import {
  AGENT_DETAIL_STALE_TIME_MS,
  agentDetailQueryKey,
  fetchAgentDetailWithAliases,
} from "@/lib/agent-detail-query";
import { useAgentEnvironmentSlots } from "@/plugins/useAgentEnvironmentSlots";
import { PluginSlotMount, usePluginSlots } from "@/plugins/slots";
import { AgentDetail } from "./AgentDetail";

export function AgentDetailPage() {
  const { tab } = useParams<{ tab?: string }>();
  return tab?.startsWith("plugin:") ? <AgentPluginDetail /> : <AgentDetail />;
}

function AgentPluginDetail() {
  const queryClient = useQueryClient();
  const { agentId = "", companyPrefix, tab } = useParams<{ agentId: string; companyPrefix?: string; tab: string }>();
  const { companies, selectedCompanyId } = useCompany();
  const companyId = companies.find(company => company.issuePrefix.toUpperCase() === companyPrefix?.toUpperCase())?.id ?? selectedCompanyId;
  const { data: agent, isLoading, error } = useQuery({
    queryKey: agentDetailQueryKey(agentId, companyId),
    queryFn: () => fetchAgentDetailWithAliases(queryClient, agentId, companyId),
    enabled: Boolean(agentId && companyId),
    staleTime: AGENT_DETAIL_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
  const { slots: declaredSlots, isLoading: slotsLoading, errorMessage } = usePluginSlots({ slotTypes: ["detailTab"], entityType: "agent", companyId: agent?.companyId, enabled: Boolean(agent) });
  const requestedSlots = useMemo(() => declaredSlots.filter(item => `plugin:${item.pluginKey}:${item.id}` === tab), [declaredSlots, tab]);
  const { slots: [slot], isLoading: environmentLoading } = useAgentEnvironmentSlots(requestedSlots, agent?.id, agent?.companyId);
  const { setBreadcrumbs } = useBreadcrumbs();
  useEffect(() => {
    setBreadcrumbs([
      { label: "Agents", href: "/agents" },
      { label: agent?.name ?? agentId, href: `/agents/${encodeURIComponent(agentId)}/overview` },
      { label: slot?.displayName ?? "Plugin view" },
    ]);
  }, [setBreadcrumbs, agent?.name, agentId, slot?.displayName]);
  if (error) return <p role="alert">Agent unavailable</p>;
  if (!agent || isLoading || slotsLoading || environmentLoading) return <p role="status">Loading agent view…</p>;
  return <div className="mx-auto max-w-5xl space-y-4">
    <Link to={`/agents/${encodeURIComponent(agentId)}/overview`} className="text-sm text-muted-foreground">{agent.name}</Link>
    {slot ? <PluginSlotMount slot={slot} context={{ companyId: agent.companyId, companyPrefix: companyPrefix ?? null, entityId: agent.id, entityType: "agent" }} missingBehavior="placeholder" />
      : <p role="status">{errorMessage ? "Agent view unavailable" : "This plugin view is unavailable"}</p>}
  </div>;
}
