import { costsApi } from "../api/costs";
import { queryKeys } from "./queryKeys";

export const COSTS_QUERY_STALE_TIME_MS = 30_000;

export function costsByAgentQueryOptions(
  companyId: string,
  reportFrom: string | undefined,
  reportTo: string | undefined,
  from: string | undefined,
  to: string | undefined,
) {
  return {
    queryKey: [...queryKeys.costs(companyId, reportFrom, reportTo), "by-agent"] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) => costsApi.byAgent(companyId, from, to, { signal }),
    staleTime: COSTS_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
    refetchInterval: COSTS_QUERY_STALE_TIME_MS,
  };
}

export function costsByAgentModelQueryOptions(
  companyId: string,
  reportFrom: string | undefined,
  reportTo: string | undefined,
  from: string | undefined,
  to: string | undefined,
) {
  return {
    queryKey: [...queryKeys.costs(companyId, reportFrom, reportTo), "by-agent-model"] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) => costsApi.byAgentModel(companyId, from, to, { signal }),
    staleTime: COSTS_QUERY_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
    refetchInterval: COSTS_QUERY_STALE_TIME_MS,
  };
}

export function runEfficiencyQueryOptions(
  companyId: string,
  reportFrom: string | undefined,
  reportTo: string | undefined,
  from: string | undefined,
  to: string | undefined,
) {
  return {
    queryKey: [...queryKeys.costs(companyId, reportFrom, reportTo), "efficiency"] as const,
    queryFn: ({ signal }: { signal?: AbortSignal }) => costsApi.efficiency(companyId, from, to, { signal }),
    staleTime: COSTS_QUERY_STALE_TIME_MS,
  };
}
