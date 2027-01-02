import { useCallback, useMemo } from "react";
import { useQuery, type UseQueryResult } from "@tanstack/react-query";
import type { Agent, ToolConnection } from "@paperclipai/shared";
import type { ChatEndpoint } from "@/api/chatEndpoints";
import { useQueryView } from "@/components/QueryView";
import { effectiveAgentConnectionsQuery } from "@/lib/tools-queries";

export interface AgentFilterableRow {
  connections: readonly Pick<ToolConnection, "id">[];
  chatEndpoints: readonly Pick<ChatEndpoint, "assignedAgentId">[];
  upstreamApps?: readonly { connectionId: string; accounts: readonly unknown[] }[];
}

export function resolveAgentByParam(agents: readonly Agent[] | undefined, agentParam: string | null): Agent | null {
  if (!agentParam || !agents) return null;
  const normalized = agentParam.toLocaleLowerCase();
  return (
    agents.find((agent) => agent.id === agentParam || agent.urlKey === agentParam) ??
    agents.find((agent) => agent.urlKey.toLocaleLowerCase() === normalized) ??
    null
  );
}

export function useAgentAppsFilter({
  companyId,
  locationSearch,
  agentsQuery,
}: {
  companyId: string | null;
  locationSearch: string;
  agentsQuery: UseQueryResult<Agent[]>;
}) {
  const agentParam = useMemo(
    () => new URLSearchParams(locationSearch).get("agent")?.trim() || null,
    [locationSearch],
  );
  const selectedAgent = useMemo(
    () => resolveAgentByParam(agentsQuery.data, agentParam),
    [agentParam, agentsQuery.data],
  );
  const agentConnectionsQuery = useQuery({
    ...effectiveAgentConnectionsQuery(companyId ?? "__none__", selectedAgent?.id ?? "__none__"),
    enabled: Boolean(companyId) && Boolean(selectedAgent?.id),
  });
  const agentsView = useQueryView(agentsQuery);
  const agentConnectionsView = useQueryView(agentConnectionsQuery);
  const allowedConnectionIds = useMemo(
    () => new Set(agentConnectionsQuery.data?.allowedConnectionIds ?? []),
    [agentConnectionsQuery.data?.allowedConnectionIds],
  );

  const matchesAgentRow = useCallback(
    (row: AgentFilterableRow): boolean => {
      if (!selectedAgent) return false;
      return (
        row.connections.some((connection) => allowedConnectionIds.has(connection.id)) ||
        row.chatEndpoints.some((endpoint) => endpoint.assignedAgentId === selectedAgent.id) ||
        Boolean(
          row.upstreamApps?.some(
            (snapshot) => snapshot.accounts.length > 0 && allowedConnectionIds.has(snapshot.connectionId),
          ),
        )
      );
    },
    [allowedConnectionIds, selectedAgent],
  );

  const isLoading =
    Boolean(agentParam) &&
    (agentsQuery.isLoading ||
      agentsView.kind === "reconnecting" ||
      (Boolean(selectedAgent) && (agentConnectionsQuery.isLoading || agentConnectionsView.kind === "reconnecting")));

  const missingAgentConfirmed = Boolean(agentParam) && agentsQuery.isSuccess && !selectedAgent;

  const refetch = useCallback(() => {
    if (agentParam) void agentsQuery.refetch();
    if (selectedAgent?.id) void agentConnectionsQuery.refetch();
  }, [agentConnectionsQuery, agentParam, agentsQuery, selectedAgent?.id]);

  return {
    agentParam,
    selectedAgent,
    agentsView,
    agentConnectionsView,
    isLoading,
    missingAgentConfirmed,
    matchesAgentRow,
    refetch,
  };
}
