import { queryOptions, type QueryClient } from "@tanstack/react-query";
import { aiConnectionsApi } from "@/api/ai-connections";
import { queryKeys } from "@/lib/queryKeys";

export const AI_CONNECTIONS_STALE_TIME_MS = 60_000;

export function aiConnectionsQueryOptions(
  companyId: string | null | undefined,
  options?: {
    agentId?: string | null;
    enabled?: boolean;
  },
) {
  const agentId = options?.agentId || undefined;
  return queryOptions({
    queryKey: agentId
      ? queryKeys.aiConnections.forAgent(companyId, agentId)
      : queryKeys.aiConnections.all(companyId),
    queryFn: ({ signal }) => aiConnectionsApi.list(companyId!, agentId, { signal }),
    staleTime: AI_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: Boolean(companyId) && (options?.enabled ?? true),
  });
}

export function invalidatePluginLifecycleQueries(queryClient: QueryClient) {
  queryClient.invalidateQueries({ queryKey: queryKeys.plugins.all });
  queryClient.invalidateQueries({ queryKey: queryKeys.plugins.examples });
  queryClient.invalidateQueries({ queryKey: queryKeys.plugins.uiContributions });
  queryClient.invalidateQueries({ queryKey: queryKeys.aiConnections.prefix });
}
