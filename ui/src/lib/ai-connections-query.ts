import { queryOptions } from "@tanstack/react-query";
import { aiConnectionsApi } from "@/api/ai-connections";
import { queryKeys } from "@/lib/queryKeys";

export const AI_CONNECTIONS_STALE_TIME_MS = 60_000;

export function aiConnectionsQueryOptions(
  companyId: string | null | undefined,
  options?: {
    agentId?: string | null;
    enabled?: boolean;
    listConnections?: typeof aiConnectionsApi.list;
  },
) {
  const agentId = options?.agentId || undefined;
  const listConnections = options?.listConnections ?? aiConnectionsApi.list;
  return queryOptions({
    queryKey: agentId
      ? queryKeys.aiConnections.forAgent(companyId, agentId)
      : queryKeys.aiConnections.all(companyId),
    queryFn: () =>
      agentId !== undefined
        ? listConnections(companyId!, agentId)
        : listConnections(companyId!),
    staleTime: AI_CONNECTIONS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    enabled: Boolean(companyId) && (options?.enabled ?? true),
  });
}
