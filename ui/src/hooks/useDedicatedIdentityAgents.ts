import { useMemo } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toolsApi } from "@/api/tools";
import { queryKeys } from "@/lib/queryKeys";

export function dedicatedIdentityAgents<T extends { id: string; status?: string | null }>(
  agents: readonly T[],
  dedicatedAgentIds: readonly string[] | undefined,
): T[] {
  if (!dedicatedAgentIds?.length) return [];
  const served = new Set(dedicatedAgentIds);
  return agents.filter((agent) => served.has(agent.id) && agent.status !== "terminated");
}

export function useDedicatedIdentityAgents<T extends { id: string; status?: string | null }>(
  agents: readonly T[] | undefined,
  dedicatedAgentIds: readonly string[] | undefined,
): T[] {
  return useMemo(() => dedicatedIdentityAgents(agents ?? [], dedicatedAgentIds), [agents, dedicatedAgentIds]);
}

export function useDedicatedAccountSharing<T extends { id: string; status?: string | null }>(
  connectionId: string,
  agents: readonly T[] | undefined,
  dedicatedAgentIds: readonly string[] | undefined,
  onError: (error: Error) => void,
) {
  const queryClient = useQueryClient();
  const identityAgents = useDedicatedIdentityAgents(agents, dedicatedAgentIds);
  const shareableAgents = useMemo(() => (agents ?? []).filter((agent) => agent.status !== "terminated"), [agents]);
  const mutation = useMutation({
    mutationFn: ({ grantId, agentIds }: { grantId: string; agentIds: string[] }) =>
      toolsApi.replaceDedicatedAccountAgents(connectionId, grantId, agentIds),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connectionGrants(connectionId) });
      queryClient.invalidateQueries({ queryKey: queryKeys.tools.connection(connectionId) });
    },
    onError,
  });
  return {
    identityAgents,
    shareableAgents,
    pending: mutation.isPending,
    share: (grantId: string, agentIds: string[]) => mutation.mutate({ grantId, agentIds }),
  };
}
