import { useEffect } from "react";
import { queryKeys } from "@/lib/queryKeys";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { attentionApi } from "@/api/attention";
import { isAttentionFeedLocation, isAttentionTasksLocation } from "@/lib/live-invalidation-policy";
import { OFF_SURFACE_ATTENTION_SPACING_MS } from "@/lib/query-invalidation-batcher";
import { useCoordinatorWorkspaceEnabled } from "./useCoordinatorWorkspaceEnabled";
import type { SharedAttentionSummaryCounts } from "./useAttentionViews";
import { coordinatorAttentionQueryKey, coordinatorAttentionSummaryQueryKey, coordinatorAttentionTasksQueryKey } from "@/lib/coordinator-attention";
import { useLocation } from "@/lib/router";

/** Navigation never starts a full-feed read. Reuse it on pages that own one;
 * elsewhere (including `/decisions/queues/:key`, which uses a queue-specific
 * query) desktop and mobile navigation share the same count-only summary read. */
export function useCoordinatorAttentionCount(companyId: string | null | undefined, enabled = true) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const location = useLocation();
  const canRead = enabled && !!companyId && !!userId;
  const feedPage = isAttentionFeedLocation(location.pathname, location.search ?? "");
  const taskPage = isAttentionTasksLocation(location.pathname, location.search ?? "");
  const attention = useQuery({ queryKey: coordinatorAttentionQueryKey(companyId!, userId, "mine"),
    queryFn: () => attentionApi.list(companyId!, { all: true, view: "mine" }), enabled: false });
  const summary = useQuery<SharedAttentionSummaryCounts>({ queryKey: coordinatorAttentionSummaryQueryKey(companyId!, userId),
    queryFn: () => attentionApi.summary(companyId!), enabled: canRead && !feedPage && !taskPage,
    staleTime: OFF_SURFACE_ATTENTION_SPACING_MS });
  const tasks = useQuery({ queryKey: coordinatorAttentionTasksQueryKey(companyId!, userId),
    queryFn: () => attentionApi.taskIndex(companyId!), enabled: false });
  // These are three projections of the same company/person count. Keep the
  // newest known count during route changes, including an explicit fresh zero.
  // Server generation time wins over a delayed older response arriving later.
  const queryClient = useQueryClient();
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
    let timer: number;
    const schedule = () => {
      const remaining = due - Date.now();
      if (remaining <= 0) {
        void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) }, { cancelRefetch: false });
      } else {
        timer = window.setTimeout(schedule, Math.min(remaining, 2_147_483_647));
      }
    };
    schedule();
    return () => window.clearTimeout(timer);
  }, [canRead, companyId, nextSnoozeAt, queryClient]);
  return canRead ? latest?.deskBadgeCount ?? 0 : 0;
}
