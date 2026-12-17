import { useEffect } from "react";
import { queryKeys } from "@/lib/queryKeys";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { attentionApi } from "@/api/attention";
import { isAttentionFeedLocation, isAttentionTasksLocation } from "@/lib/live-invalidation-policy";
import { useCoordinatorWorkspaceEnabled } from "./useCoordinatorWorkspaceEnabled";
import { ATTENTION_VIEW_FEED_STALE_TIME_MS, type SharedAttentionSummaryCounts } from "./useAttentionViews";
import { coordinatorAttentionQueryKey, coordinatorAttentionSummaryQueryKey, coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { useLocation } from "@/lib/router";

const MAX_TRACKED_FIRED_SNOOZES = 64;
const firedSnoozesByClient = new WeakMap<QueryClient, Set<string>>();

function getFiredSnoozes(queryClient: QueryClient): Set<string> {
  let set = firedSnoozesByClient.get(queryClient);
  if (!set) {
    set = new Set<string>();
    firedSnoozesByClient.set(queryClient, set);
  }
  return set;
}

function markSnoozeFired(queryClient: QueryClient, snoozeKey: string): void {
  const set = getFiredSnoozes(queryClient);
  if (set.size >= MAX_TRACKED_FIRED_SNOOZES) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(snoozeKey);
}

export interface CoordinatorAttentionCountOptions {
  refetchInterval?: number | false;
}

/** Navigation never starts a full-feed read. Reuse it on pages that own one;
 * elsewhere (including `/decisions/queues/:key`, which uses a queue-specific
 * query) desktop and mobile navigation share the same count-only summary read. */
export function useCoordinatorAttentionCount(
  companyId: string | null | undefined,
  enabled = true,
  options: CoordinatorAttentionCountOptions = {},
) {
  const { enabled: coordinatorWorkspaceEnabled, userId } = useCoordinatorWorkspaceEnabled();
  const location = useLocation();
  const canRead = enabled && !!companyId && !!userId;
  const feedPage = isAttentionFeedLocation(location.pathname, location.search ?? "");
  const taskPage = coordinatorWorkspaceEnabled !== false && isAttentionTasksLocation(location.pathname, location.search ?? "");
  const attention = useQuery({ queryKey: coordinatorAttentionQueryKey(companyId!, userId, "mine"),
    queryFn: () => attentionApi.list(companyId!, { all: true, view: "mine" }), enabled: false });
  const summary = useQuery<SharedAttentionSummaryCounts>({ queryKey: coordinatorAttentionSummaryQueryKey(companyId!, userId),
    queryFn: ({ signal }) => attentionApi.summary(companyId!, { signal }), enabled: canRead && !feedPage && !taskPage,
    staleTime: ATTENTION_VIEW_FEED_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    refetchInterval: options.refetchInterval,
    refetchIntervalInBackground: false });
  const tasks = useQuery({ queryKey: coordinatorAttentionTasksQueryKey(companyId!, userId),
    queryFn: () => attentionApi.taskIndex(companyId!), enabled: false });
  // These are three projections of the same company/person count. Keep the
  // newest known count during route changes, including an explicit fresh zero.
  // Server generation time wins over a delayed older response arriving later.
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!canRead || !companyId || !userId || !tasks.data) return;
    const summaryKey = coordinatorAttentionSummaryQueryKey(companyId, userId);
    const existingState = queryClient.getQueryState<SharedAttentionSummaryCounts>(summaryKey);
    const existing = existingState?.data;
    const incomingTime = Date.parse(tasks.data.generatedAt ?? "") || 0;
    const existingTime = Date.parse(existing?.generatedAt ?? "") || 0;
    const existingUpdatedAt = existingState?.dataUpdatedAt ?? 0;
    const targetUpdatedAt = tasks.dataUpdatedAt || Date.now();
    if (existing) {
      if (incomingTime < existingTime) return;
      if (existingState?.isInvalidated && targetUpdatedAt <= existingUpdatedAt) return;
      if (!existingState?.isInvalidated && incomingTime === existingTime && existingUpdatedAt >= targetUpdatedAt) return;
    }
    const { taskIds: _taskIds, ...sharedSummary } = tasks.data;
    queryClient.setQueryData<SharedAttentionSummaryCounts>(
      summaryKey,
      sharedSummary,
      { updatedAt: targetUpdatedAt },
    );
  }, [canRead, companyId, userId, tasks.data, tasks.dataUpdatedAt, queryClient]);

  const snapshots = feedPage ? [attention, tasks, summary] : taskPage ? [tasks, attention, summary] : [summary, attention, tasks];
  const latest = snapshots.filter(snapshot => snapshot.data !== undefined)
    .sort((a, b) => ((Date.parse(b.data?.generatedAt ?? "") || 0) - (Date.parse(a.data?.generatedAt ?? "") || 0))
      || b.dataUpdatedAt - a.dataUpdatedAt)[0]?.data;
  const nextSnoozeAt = latest?.nextSnoozeAt;
  useEffect(() => {
    if (!canRead || !companyId || !nextSnoozeAt) return;
    // One deadline per viewer. A hidden tab catches up on focus.
    const due = Date.parse(nextSnoozeAt);
    if (!Number.isFinite(due)) return;
    const snoozeKey = `${companyId}:${userId}:${nextSnoozeAt}`;
    // Allow at most one refresh per elapsed snooze deadline across remounts and
    // concurrent nav instances so a snooze expiring mid-read still refreshes
    // once without looping on remount or clock skew.
    if (getFiredSnoozes(queryClient).has(snoozeKey)) return;
    let timer: number;
    const schedule = () => {
      const remaining = due - Date.now();
      if (remaining <= 0) {
        if (getFiredSnoozes(queryClient).has(snoozeKey)) return;
        markSnoozeFired(queryClient, snoozeKey);
        void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) }, { cancelRefetch: false });
      } else {
        timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      }
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [canRead, companyId, userId, nextSnoozeAt, queryClient]);
  return canRead ? latest?.deskBadgeCount ?? 0 : 0;
}
