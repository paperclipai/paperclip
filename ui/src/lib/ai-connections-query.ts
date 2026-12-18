import { queryOptions } from "@tanstack/react-query";
import { aiConnectionsApi } from "@/api/ai-connections";

export const AI_CONNECTIONS_STALE_TIME_MS = 60_000;

export function aiConnectionsQueryOptions(
  companyId: string | null | undefined,
  options?: { agentId?: string | null; enabled?: boolean },
) {
  const agentId = options?.agentId || undefined;
  return queryOptions({
    queryKey: agentId
      ? (["ai-connections", companyId, agentId] as const)
      : (["ai-connections", companyId] as const),
    queryFn: () =>
      agentId !== undefined
        ? aiConnectionsApi.list(companyId!, agentId)
        : aiConnectionsApi.list(companyId!),
    staleTime: AI_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: Boolean(companyId) && (options?.enabled ?? true),
  });
}
