import type { QueryClient } from "@tanstack/react-query";
import { activityApi, type RunForIssue } from "@/api/activity";
import { captureQuerySessionOwner, isQueryOwnerCurrent } from "@/lib/in-flight-query";
import { queryKeys } from "@/lib/queryKeys";

/**
 * Shows the newest page of a long history while the same query reads the older
 * pages. The page is stored as stale, so an alias read, a remount or a failed
 * later page never takes it for the full history.
 */
export function firstHistoryPagePublisher<T>(queryClient: QueryClient, queryKey: readonly unknown[]) {
  const owner = captureQuerySessionOwner(queryClient);
  return (page: T[]) => {
    const state = queryClient.getQueryState<T[]>(queryKey);
    if (state?.fetchStatus !== "fetching" || state.data !== undefined || !isQueryOwnerCurrent(queryClient, owner)) return;
    queryClient.setQueryData<T[]>(queryKey, page, { updatedAt: 0 });
  };
}

export function fetchIssueRuns(
  queryClient: QueryClient,
  issueRef: string,
  options?: { signal?: AbortSignal },
): Promise<RunForIssue[]> {
  return activityApi.runsForIssue(
    issueRef,
    options?.signal ? { signal: options.signal } : undefined,
    firstHistoryPagePublisher<RunForIssue>(queryClient, queryKeys.issues.runs(issueRef)),
  );
}
