import { useEffect } from "react";
import { hashKey, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AttentionFeed,
  AttentionFeedView,
  AttentionSummary,
} from "@paperclipai/shared";
import { attentionApi } from "@/api/attention";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { coordinatorAttentionQueryKey, coordinatorAttentionSummaryQueryKey } from "@/lib/coordinator-attention";

export const ATTENTION_VIEW_FEED_STALE_TIME_MS = 60_000;

export interface AttentionViewFeedOptions {
  enabled?: boolean;
  refetchInterval?: number;
}

/**
 * View-independent summary counts shared between `/attention/summary` and every
 * `/attention?view=...` feed response. View-filtered totals (`totalCount` and
 * `countsBySourceKind`) are included only when the source is `view === "all"`
 * or `/attention/summary`.
 */
export type SharedAttentionSummaryCounts = Pick<
  AttentionSummary,
  "companyId" | "generatedAt" | "deskBadgeCount" | "viewCounts" | "waitingCount" | "nextSnoozeAt"
> &
  Partial<Pick<AttentionSummary, "totalCount" | "countsBySourceKind">>;

export interface AttentionSummaryQueryOptions {
  enabled?: boolean;
  refetchInterval?: number | false;
}

/**
 * Canonical TanStack Query options for the lightweight `/attention/summary`
 * endpoint shared by off-surface nav badges and Decisions History.
 */
export function attentionSummaryQueryOptions(
  companyId: string | null | undefined,
  userId: string | null | undefined,
  options: AttentionSummaryQueryOptions = {},
) {
  return {
    queryKey: coordinatorAttentionSummaryQueryKey(companyId ?? "", userId ?? null),
    queryFn: ({ signal }: { signal: AbortSignal }) => attentionApi.summary(companyId!, { signal }),
    enabled: Boolean(companyId && userId && (options.enabled ?? true) && typeof attentionApi.summary === "function"),
    staleTime: ATTENTION_VIEW_FEED_STALE_TIME_MS,
    refetchOnWindowFocus: false as const,
    refetchInterval: options.refetchInterval,
    refetchIntervalInBackground: false as const,
  };
}

/**
 * Seed the shared `/attention/summary` cache entry from another projection
 * (a `/attention?view=...` feed or `/attention/tasks` index).
 * - Rejects genuinely older out-of-order server responses (`incomingTime < existingTime`).
 * - Never un-invalidates an invalidated summary from a historical `useEffect` sync.
 * - Advances `dataUpdatedAt` when a fresher read arrives (including same-generation reads)
 *   while preserving `totalCount`/`countsBySourceKind` from the same server generation.
 */
export function seedSharedAttentionSummaryCache(
  queryClient: QueryClient,
  companyId: string,
  userId: string,
  incoming: SharedAttentionSummaryCounts,
  updatedAt?: number,
) {
  const summaryKey = coordinatorAttentionSummaryQueryKey(companyId, userId);
  const existingState = queryClient.getQueryState<SharedAttentionSummaryCounts>(summaryKey);
  const existing = existingState?.data;
  const incomingTime = Date.parse(incoming.generatedAt ?? "") || 0;
  const existingTime = Date.parse(existing?.generatedAt ?? "") || 0;
  const existingUpdatedAt = existingState?.dataUpdatedAt ?? 0;
  const targetUpdatedAt = updatedAt ?? Date.now();
  const addsTotals =
    incoming.totalCount !== undefined && existing?.totalCount === undefined;
  if (existing) {
    if (incomingTime < existingTime) {
      return;
    }
    if (existingState?.isInvalidated && updatedAt !== undefined && targetUpdatedAt <= existingUpdatedAt) {
      return;
    }
    if (
      !existingState?.isInvalidated &&
      incomingTime === existingTime &&
      existingUpdatedAt >= targetUpdatedAt &&
      !addsTotals
    ) {
      return;
    }
  }
  const mergedSummary: SharedAttentionSummaryCounts = {
    ...incoming,
    ...(existing &&
    incomingTime === existingTime &&
    incoming.totalCount === undefined &&
    existing.totalCount !== undefined
      ? { totalCount: existing.totalCount }
      : {}),
    ...(existing &&
    incomingTime === existingTime &&
    incoming.countsBySourceKind === undefined &&
    existing.countsBySourceKind !== undefined
      ? { countsBySourceKind: existing.countsBySourceKind }
      : {}),
  };
  queryClient.setQueryData<SharedAttentionSummaryCounts>(
    summaryKey,
    mergedSummary,
    { updatedAt: targetUpdatedAt },
  );
}

function seedSummaryCacheFromFeed(
  queryClient: QueryClient,
  companyId: string,
  userId: string,
  feed: AttentionFeed,
  view: AttentionFeedView,
  updatedAt?: number,
) {
  const sharedSummary: SharedAttentionSummaryCounts = {
    companyId: feed.companyId,
    generatedAt: feed.generatedAt,
    deskBadgeCount: feed.deskBadgeCount,
    viewCounts: feed.viewCounts,
    ...(feed.waitingCount !== undefined ? { waitingCount: feed.waitingCount } : {}),
    ...(feed.nextSnoozeAt !== undefined ? { nextSnoozeAt: feed.nextSnoozeAt } : {}),
    ...(view === "all"
      ? { totalCount: feed.totalCount, countsBySourceKind: feed.countsBySourceKind }
      : {}),
  };
  seedSharedAttentionSummaryCache(queryClient, companyId, userId, sharedSummary, updatedAt);
}

/**
 * The complete pending feed of one view for the signed-in person.
 * It waits for the user ID, so the cache never holds a list without its
 * owner in the key.
 */
export function useAttentionViewFeed(
  companyId: string | null | undefined,
  view: AttentionFeedView,
  options: AttentionViewFeedOptions = {},
) {
  const queryClient = useQueryClient();
  const { userId } = useCoordinatorWorkspaceEnabled();
  const enabled = !!companyId && !!userId && (options.enabled ?? true);
  const feedKey = coordinatorAttentionQueryKey(companyId ?? "", userId, view);
  const query = useQuery({
    queryKey: feedKey,
    queryFn: async ({ signal }) => {
      let invalidatedWhileInFlight = false;
      const summaryKey = companyId && userId ? coordinatorAttentionSummaryQueryKey(companyId, userId) : null;
      const feedHash = hashKey(feedKey);
      const summaryHash = summaryKey ? hashKey(summaryKey) : null;
      const unsubscribe = summaryKey
        ? queryClient.getQueryCache().subscribe((event) => {
            if (event.type !== "updated" || event.action.type !== "invalidate") return;
            if (event.query.queryHash === feedHash || event.query.queryHash === summaryHash) {
              invalidatedWhileInFlight = true;
            }
          })
        : undefined;
      try {
        const feed = await attentionApi.list(companyId!, { all: true, view }, { signal });
        if (companyId && userId) {
          seedSummaryCacheFromFeed(queryClient, companyId, userId, feed, view);
          if (invalidatedWhileInFlight && summaryKey) {
            void queryClient.invalidateQueries({ queryKey: summaryKey, exact: true, refetchType: "none" });
          }
        }
        return feed;
      } finally {
        unsubscribe?.();
      }
    },
    enabled,
    placeholderData: (previousData, previousQuery) => {
      if (!previousData || !previousQuery || !companyId || !userId) return undefined;
      if (previousData.companyId !== companyId) return undefined;
      const [, previousCompanyId, previousUserId, previousView] = previousQuery.queryKey as readonly unknown[];
      if (previousCompanyId !== companyId || previousUserId !== userId) return undefined;
      if (previousView === "waiting" || view === "waiting" || previousView === "archived" || view === "archived") {
        return undefined;
      }
      return previousData;
    },
    staleTime: ATTENTION_VIEW_FEED_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    refetchInterval: options.refetchInterval,
    refetchIntervalInBackground: false,
  });
  useEffect(() => {
    if (enabled && companyId && userId && query.data && !query.isPlaceholderData) {
      seedSummaryCacheFromFeed(queryClient, companyId, userId, query.data, view, query.dataUpdatedAt || Date.now());
    }
  }, [enabled, companyId, userId, view, query.data, query.isPlaceholderData, query.dataUpdatedAt, queryClient]);
  return query;
}

export interface CoordinatorAttentionCountsOptions {
  view?: AttentionFeedView;
  enabled?: boolean;
  enableFeed?: boolean;
  enableSummaryFallback?: boolean;
  refetchInterval?: number | false;
}

export function selectLatestAttentionCounts<
  T extends Pick<SharedAttentionSummaryCounts, "generatedAt" | "deskBadgeCount" | "viewCounts" | "waitingCount" | "nextSnoozeAt">,
>(snapshots: ReadonlyArray<{ data?: T; dataUpdatedAt: number }>): T | undefined {
  return snapshots
    .filter((snapshot): snapshot is { data: T; dataUpdatedAt: number } => snapshot.data !== undefined)
    .sort(
      (a, b) =>
        ((Date.parse(b.data.generatedAt ?? "") || 0) - (Date.parse(a.data.generatedAt ?? "") || 0)) ||
        b.dataUpdatedAt - a.dataUpdatedAt,
    )[0]?.data;
}

export function useCoordinatorAttentionCounts(
  companyId: string | null | undefined,
  options: CoordinatorAttentionCountsOptions = {},
) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const view = options.view ?? "mine";
  const feed = useAttentionViewFeed(companyId, view, {
    enabled: Boolean(options.enableFeed),
  });
  const cachedMine = useAttentionViewFeed(companyId, "mine", { enabled: false });
  const mine = view === "mine" ? feed : cachedMine;
  const feedFetching = feed.fetchStatus === "fetching" || mine.fetchStatus === "fetching";
  const summary = useQuery(attentionSummaryQueryOptions(companyId, userId, {
    enabled: (options.enabled ?? true) && (options.enableSummaryFallback ?? true) && !feedFetching,
    refetchInterval: options.refetchInterval,
  }));
  const latestCounts = selectLatestAttentionCounts([feed, mine, summary]);
  return { feed, mine, summary, latestCounts, feedFetching };
}
