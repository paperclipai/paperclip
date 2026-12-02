import { useMemo } from "react";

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
