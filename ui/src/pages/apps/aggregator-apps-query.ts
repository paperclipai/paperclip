import type { QueryClient } from "@tanstack/react-query";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import { toolsApi } from "@/api/tools";
import { queryKeys } from "@/lib/queryKeys";

export const AGGREGATOR_ACCOUNTS_POLL_MS = 60_000;
export const AGGREGATOR_WARM_SYNC_INTERVAL_MS = 5 * 60_000;

export function aggregatorAccountsRefetchInterval(
  query: { state: { data?: AggregatorAppsResponse } },
): number {
  return query.state.data?.sync?.status === "syncing" ? 1500 : AGGREGATOR_ACCOUNTS_POLL_MS;
}

export function aggregatorLastCompletedAtMs(
  data: AggregatorAppsResponse | undefined,
): number | undefined {
  if (!data?.sync.lastCompletedAt) return undefined;
  const parsed = Date.parse(data.sync.lastCompletedAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function isAggregatorSyncFresh(
  completedAtMs: number | undefined,
  nowMs = Date.now(),
): boolean {
  if (completedAtMs === undefined) return false;
  const elapsed = nowMs - completedAtMs;
  return elapsed >= 0 && elapsed < AGGREGATOR_WARM_SYNC_INTERVAL_MS;
}

export function aggregatorAppsQueryOptions(
  connectionId: string,
  viewingUserId: string | null,
  options: {
    enabled: boolean;
    queryClient?: QueryClient;
  },
) {
  const queryKey = queryKeys.tools.aggregatorApps(connectionId, viewingUserId);
  const syncKey = [...queryKey, "sync"] as const;
  return {
    queryKey,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const data = await toolsApi.listAggregatorApps(connectionId, { signal });
      if (options.queryClient) {
        const completedAtMs = aggregatorLastCompletedAtMs(data);
        const nowMs = Date.now();
        if (completedAtMs !== undefined && isAggregatorSyncFresh(completedAtMs, nowMs)) {
          const clampedUpdatedAt = Math.min(completedAtMs, nowMs);
          const existingSyncState = options.queryClient.getQueryState(syncKey);
          if (!existingSyncState || existingSyncState.dataUpdatedAt < clampedUpdatedAt) {
            options.queryClient.setQueryData(syncKey, data, { updatedAt: clampedUpdatedAt });
          }
        }
      }
      return data;
    },
    enabled: options.enabled,
    staleTime: AGGREGATOR_ACCOUNTS_POLL_MS,
    refetchOnWindowFocus: false as const,
    refetchInterval: aggregatorAccountsRefetchInterval,
  };
}
