import { agentsApi } from "@/api/agents";
import { queryKeys } from "@/lib/queryKeys";

export const AGENT_RUNTIME_STATE_STALE_TIME_MS = 30_000;

export function agentRuntimeStateQueryOptions(input: {
  agentId: string | null | undefined;
  fallbackAgentRef?: string;
  companyId: string | null | undefined;
  enabled: boolean;
  staleTime?: number;
  getRuntimeState?: typeof agentsApi.runtimeState;
}) {
  const getRuntimeState = input.getRuntimeState ?? agentsApi.runtimeState;
  return {
    queryKey: queryKeys.agents.runtimeState(input.agentId ?? input.fallbackAgentRef ?? ""),
    queryFn: () => getRuntimeState(input.agentId!, input.companyId ?? undefined),
    enabled: Boolean(input.agentId) && input.enabled,
    staleTime: input.staleTime ?? AGENT_RUNTIME_STATE_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
  };
}
