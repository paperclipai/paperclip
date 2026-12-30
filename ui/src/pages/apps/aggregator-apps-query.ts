import type { QueryClient } from "@tanstack/react-query";
import type { AggregatorAppsResponse } from "@paperclipai/shared/aggregator-apps";
import { toolsApi } from "@/api/tools";
import { retryTransientOnly } from "@/lib/query-client";
import { queryKeys } from "@/lib/queryKeys";

export const AGGREGATOR_ACCOUNTS_POLL_MS = 60_000;
export const AGGREGATOR_WARM_SYNC_INTERVAL_MS = 5 * 60_000;
export const AGGREGATOR_SYNCING_POLL_BACKOFF_MS = [2_500, 5_000, 10_000] as const;

const aggregatorSyncRetry = retryTransientOnly(0);
const syncingBaselineUpdateCount = new WeakMap<object, number>();

export function aggregatorAccountsRefetchInterval(
  query: { state: { data?: AggregatorAppsResponse; dataUpdateCount?: number } },
): number {
  if (query.state.data?.sync?.status !== "syncing") {
    syncingBaselineUpdateCount.delete(query);
    return AGGREGATOR_ACCOUNTS_POLL_MS;
  }
  const updateCount = query.state.dataUpdateCount ?? 0;
  let baseline = syncingBaselineUpdateCount.get(query);
  if (baseline === undefined || updateCount < baseline) {
    baseline = updateCount;
    syncingBaselineUpdateCount.set(query, baseline);
  }
  const step = Math.min(
    Math.max(0, updateCount - baseline),
    AGGREGATOR_SYNCING_POLL_BACKOFF_MS.length - 1,
  );
  return AGGREGATOR_SYNCING_POLL_BACKOFF_MS[step]!;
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

export function shouldAutoSyncAggregatorApps(
  data: AggregatorAppsResponse | undefined,
  options: { passiveBrowse: boolean },
): boolean {
  if (!data || data.discovery.availability !== "available" || data.sync.status === "syncing") {
    return false;
  }
  if (
    options.passiveBrowse
    && data.apps.length > 0
    && data.sync.status !== "error"
    && aggregatorLastCompletedAtMs(data) !== undefined
  ) {
    return false;
  }
  return true;
}

export function seedAggregatorAppsCache(
  queryClient: QueryClient,
  connectionId: string,
  viewingUserId: string | null,
  result: AggregatorAppsResponse,
): void {
  const accountsKey = queryKeys.tools.aggregatorApps(connectionId, viewingUserId);
  queryClient.setQueryData(accountsKey, result);
  queryClient.setQueryData([...accountsKey, "sync"], result);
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
    refetchIntervalInBackground: false as const,
    refetchInterval: aggregatorAccountsRefetchInterval,
  };
}

export function aggregatorAppsSyncQueryOptions(
  connectionId: string,
  viewingUserId: string | null,
  options: {
    completedAtMs: number;
    queryClient: QueryClient;
  },
) {
  const enabled = options.completedAtMs >= 0;
  const nowMs = Date.now();
  const freshCompletedAtMs = options.completedAtMs > 0 && isAggregatorSyncFresh(options.completedAtMs, nowMs)
    ? Math.min(options.completedAtMs, nowMs)
    : undefined;
  const accountsKey = queryKeys.tools.aggregatorApps(connectionId, viewingUserId);
  return {
    queryKey: [...accountsKey, "sync"] as const,
    queryFn: async () => {
      const cachedAccounts = options.queryClient.getQueryData<AggregatorAppsResponse>(accountsKey);
      const latestCompletedAtMs = aggregatorLastCompletedAtMs(cachedAccounts);
      if (cachedAccounts && isAggregatorSyncFresh(latestCompletedAtMs)) {
        return cachedAccounts;
      }
      const result = await toolsApi.syncAggregatorApps(connectionId);
      options.queryClient.setQueryData(accountsKey, result);
      return result;
    },
    enabled,
    initialData: freshCompletedAtMs !== undefined
      ? () => options.queryClient.getQueryData<AggregatorAppsResponse>(accountsKey)
      : undefined,
    initialDataUpdatedAt: freshCompletedAtMs,
    staleTime: AGGREGATOR_WARM_SYNC_INTERVAL_MS,
    refetchInterval: AGGREGATOR_WARM_SYNC_INTERVAL_MS,
    refetchIntervalInBackground: false as const,
    refetchOnWindowFocus: false as const,
    retry: aggregatorSyncRetry,
  };
}
