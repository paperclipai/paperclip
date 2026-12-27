import { useQuery } from "@tanstack/react-query";
import { heartbeatsApi } from "../api/heartbeats";
import { queryKeys } from "../lib/queryKeys";
import { useChatInitialLoadSettled } from "./useChatInitialLoadSettled";
import { usePublishSharedQueryData, useSharedPollingQuery } from "./useSharedPolling";

export const COMPANY_LIVE_RUNS_STALE_TIME_MS = 30_000;
export const COMPANY_LIVE_RUNS_RESOURCE_KEY = "live-runs";

export function companyLiveRunsQueryOptions(companyId: string) {
  return {
    queryKey: queryKeys.liveRuns(companyId),
    queryFn: () => heartbeatsApi.liveRunsForCompany(companyId),
    staleTime: COMPANY_LIVE_RUNS_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  } as const;
}

/**
 * Subscribe to the shared company live-runs cache entry and cross-tab leader
 * channel (`"live-runs"`). Updates are event-sourced via LiveUpdatesProvider.
 */
export function useCompanyLiveRunsQuery(companyId: string | null) {
  const chatChromeReady = useChatInitialLoadSettled();
  const liveRunsQueryKey = queryKeys.liveRuns(companyId!);
  const sharedRuns = useSharedPollingQuery({
    companyId,
    resourceKey: COMPANY_LIVE_RUNS_RESOURCE_KEY,
    queryKey: liveRunsQueryKey,
    enabled: !!companyId && chatChromeReady,
    refetchInterval: false,
    leaderOnly: true,
  });
  const query = useQuery({
    ...companyLiveRunsQueryOptions(companyId!),
    enabled: sharedRuns.enabled,
    refetchInterval: sharedRuns.refetchInterval,
  });
  usePublishSharedQueryData(sharedRuns, query.data, query.dataUpdatedAt);
  return query;
}
