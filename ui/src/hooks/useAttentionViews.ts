import { useCallback, useEffect, useRef, useState } from "react";
import { hashKey, useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AttentionCloseMode,
  AttentionFeed,
  AttentionFeedView,
  AttentionItem,
  AttentionReceipt,
  AttentionSummary,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { attentionApi } from "@/api/attention";
import { inboxDismissalsApi } from "@/api/inboxDismissals";
import { useOptionalToastActions } from "@/context/ToastContext";
import { useCoordinatorWorkspaceEnabled } from "@/hooks/useCoordinatorWorkspaceEnabled";
import { attentionAlreadyClosedText, attentionUserLabel, readAttentionAlreadyClosed } from "@/lib/attention-close";
import { EMPTY_ATTENTION_VIEW_COUNTS, attentionEveryoneViewAllowed } from "@/lib/attention-views";
import { invalidateAttentionRecordViews } from "@/lib/attention-record-views";
import { coordinatorAttentionQueryKey, coordinatorAttentionSummaryQueryKey } from "@/lib/coordinator-attention";
import { queryKeys } from "@/lib/queryKeys";

export const ATTENTION_VIEW_FEED_STALE_TIME_MS = 60_000;

interface AttentionViewFeedOptions {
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
 * The complete pending feed of one view for the signed-in person (PAP-749 plan
 * §1). It waits for the user ID, so the cache never holds a list without its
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

/**
 * The one badge (PAP-749 plan §1, Rule 5) plus the per-view counts. Every
 * surface reads the "For you" feed under the same key, so the sidebar, the
 * mobile navigation and both Decisions pages show the same numbers.
 */
export function useAttentionBadge(companyId: string | null | undefined, options: AttentionViewFeedOptions = {}) {
  const feed = useAttentionViewFeed(companyId, "mine", options);
  return {
    count: feed.data?.deskBadgeCount ?? 0,
    viewCounts: feed.data?.viewCounts ?? EMPTY_ATTENTION_VIEW_COUNTS,
  };
}

/**
 * Whether the signed-in person may open Everyone (PAP-768): board members
 * only. Reads the shared board access snapshot; false until it loads.
 */
export function useAttentionEveryoneView(companyId: string | null | undefined) {
  return useAttentionEveryoneAccess(companyId).everyone;
}

export function useAttentionEveryoneAccess(companyId: string | null | undefined) {
  const { userId } = useCoordinatorWorkspaceEnabled();
  const boardAccess = useQuery({
    queryKey: queryKeys.access.currentBoardAccess,
    queryFn: () => accessApi.getCurrentBoardAccess(),
    enabled: !!companyId && !!userId,
    staleTime: 30_000,
  });
  return {
    everyone: boardAccess.data?.userId === userId && attentionEveryoneViewAllowed(companyId, boardAccess.data),
    settled: boardAccess.isSuccess || boardAccess.isError || boardAccess.failureCount > 0,
  };
}

/**
 * Claim an ownerless card. Every attention list refetches afterwards, and so
 * do task detail and chat, whose audience line names the new owner.
 */
export function useClaimAttentionItem(companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  return useMutation({
    mutationFn: (item: AttentionItem) => attentionApi.claim(companyId!, item.sourceKind, item.subject.id),
    onSuccess: (_result, item) => {
      toasts?.pushToast({
        title: "Claimed",
        body: item.subject.title ? `${item.subject.title} is now in For you.` : "The card is now in For you.",
        tone: "success",
      });
    },
    onError: (error) => {
      toasts?.pushToast({
        title: "Could not claim this card",
        body: error instanceof Error ? error.message : undefined,
        tone: "error",
      });
    },
    onSettled: (_result, _error, item) => {
      if (companyId) invalidateAttentionRecordViews(queryClient, companyId, item);
    },
  });
}

/**
 * Dismiss a receipt at the top of For you (PAP-749 plan §6). It is personal
 * presentation state, stored like an archived card under the receipt's key.
 */
export function useDismissAttentionReceipt(companyId: string | null | undefined) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const mutation = useMutation({
    mutationFn: (receipt: AttentionReceipt) => inboxDismissalsApi.dismiss(companyId!, receipt.dismissalKey),
    onError: (error) => {
      toasts?.pushToast({
        title: "Could not dismiss this receipt",
        body: error instanceof Error ? error.message : undefined,
        tone: "error",
      });
    },
    onSettled: () => {
      if (companyId) void queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
    },
  });
  return {
    dismiss: mutation.mutate,
    dismissingId: mutation.isPending ? mutation.variables?.id ?? null : null,
  };
}

export interface AttentionCloseRequest {
  item: AttentionItem;
  mode: AttentionCloseMode;
  reason?: string | null;
  until?: string | null;
}

export interface AttentionWithdrawAllResult {
  withdrawn: AttentionItem[];
  alreadyClosed: AttentionItem[];
  failed: AttentionItem[];
}

const CLOSE_TOAST_TITLE: Record<AttentionCloseMode, string> = {
  withdraw: "Request withdrawn",
  archive: "Archived for you",
  snooze: "Snoozed for you",
};

/**
 * The Close… menu verbs and "Withdraw all stale" (PAP-749 plan §2, Rule 6;
 * §3). Every verb goes through the one close endpoint, which writes the
 * `attention.closed` audit entry. Archive and snooze can be undone (Restore
 * deletes the dismissal); withdraw cannot, because the agent is already awake.
 * A 409 from a person who was first shows "Already answered by @x".
 */
export function useAttentionCloseActions(
  companyId: string | null | undefined,
  options: {
    userLabelMap?: ReadonlyMap<string, string> | null;
    /** Called after the server accepted a close, before the feed refetches. */
    onClosed?: (item: AttentionItem, mode: AttentionCloseMode) => void;
    /** Called when a close failed, so an optimistic hide can come back. */
    onCloseFailed?: (item: AttentionItem, mode: AttentionCloseMode) => void;
    /** Called after a Restore (or an Undo) succeeded, before the feed refetches. */
    onRestored?: (item: AttentionItem) => void;
  } = {},
) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const { userLabelMap, onClosed, onCloseFailed, onRestored } = options;
  const [bulkPending, setBulkPending] = useState(false);
  const currentCompanyIdRef = useRef(companyId);
  currentCompanyIdRef.current = companyId;

  const invalidateCompany = useCallback((targetCompanyId: string | null | undefined) => {
    if (!targetCompanyId) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.attention(targetCompanyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.inboxDismissals(targetCompanyId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(targetCompanyId) });
  }, [queryClient]);

  const invalidate = useCallback(() => {
    invalidateCompany(companyId);
  }, [companyId, invalidateCompany]);

  const errorBody = useCallback((error: unknown) => {
    const details = readAttentionAlreadyClosed(error);
    if (details) return attentionAlreadyClosedText(details, userLabelMap);
    return error instanceof Error ? error.message : undefined;
  }, [userLabelMap]);

  /**
   * Restore deletes your dismissal, so an archived or snoozed card shows in its
   * view again (PAP-749 plan §3). Resolves `false` when the server refused, so
   * a page can bring back a card it hid optimistically.
   */
  const restoreForCompany = useCallback(async (
    targetCompanyId: string | null | undefined,
    item: AttentionItem,
  ): Promise<boolean> => {
    if (!targetCompanyId) return false;
    let restored = true;
    try {
      await inboxDismissalsApi.restore(targetCompanyId, item.dismissalKey);
      if (currentCompanyIdRef.current === targetCompanyId) {
        onRestored?.(item);
      }
      toasts?.pushToast({
        id: `attention-restore-${item.id}`,
        title: "Restored",
        body: item.subject.title ?? undefined,
        tone: "info",
      });
    } catch (error) {
      restored = false;
      toasts?.pushToast({ title: "Could not restore this card", body: errorBody(error), tone: "error" });
    }
    invalidateCompany(targetCompanyId);
    return restored;
  }, [errorBody, invalidateCompany, onRestored, toasts]);

  const restore = useCallback((item: AttentionItem): Promise<boolean> => (
    restoreForCompany(companyId, item)
  ), [companyId, restoreForCompany]);

  const closeMutation = useMutation({
    mutationFn: ({ companyId: targetCompanyId, item, mode, reason, until }: AttentionCloseRequest & { companyId: string }) =>
      attentionApi.close(targetCompanyId, item.sourceKind, item.subject.id, {
        mode,
        reason: reason?.trim() || undefined,
        until: until ?? undefined,
        // The version the person saw: the card returns only when it changes.
        fingerprint: mode === "withdraw" ? undefined : item.changeFingerprint || undefined,
      }),
    onSuccess: (result, { companyId: targetCompanyId, item, mode }) => {
      if (currentCompanyIdRef.current === targetCompanyId) {
        onClosed?.(item, mode);
      }
      toasts?.pushToast({
        id: `attention-close-${item.id}`,
        dedupeKey: `attention-close-${item.dismissalKey}`,
        title: CLOSE_TOAST_TITLE[mode],
        body: mode === "snooze" && result.until
          ? `Back ${new Date(result.until).toLocaleString()}.`
          : item.subject.title ?? undefined,
        tone: mode === "withdraw" ? "success" : "info",
        ...(mode === "withdraw"
          ? {}
          : { ttlMs: 8000, action: { label: "Undo", onClick: () => void restoreForCompany(targetCompanyId, item) } }),
      });
    },
    onError: (error, { companyId: targetCompanyId, item, mode }) => {
      if (currentCompanyIdRef.current === targetCompanyId) {
        onCloseFailed?.(item, mode);
      }
      toasts?.pushToast({
        title: mode === "withdraw" ? "Could not withdraw this request" : "Could not hide this card",
        body: errorBody(error),
        tone: "error",
      });
    },
    onSettled: (_result, _error, { companyId: targetCompanyId }) => {
      invalidateCompany(targetCompanyId);
    },
  });

  const close = useCallback((request: AttentionCloseRequest) => {
    if (!companyId) return;
    closeMutation.mutate({ ...request, companyId });
  }, [closeMutation.mutate, companyId]);

  const transfer = useMutation({
    mutationFn: ({ item, userId, reason }: { item: AttentionItem; userId: string; reason?: string | null }) =>
      attentionApi.transfer(companyId!, item.sourceKind, item.subject.id, { userId, reason: reason?.trim() || undefined }),
    onSuccess: (_result, { item, userId }) => {
      toasts?.pushToast({
        title: `Transferred to @${attentionUserLabel(userId, userLabelMap)}`,
        body: item.subject.title ?? undefined,
        tone: "success",
      });
    },
    onError: (error) => {
      toasts?.pushToast({ title: "Could not transfer this card", body: errorBody(error), tone: "error" });
    },
    onSettled: (_result, _error, { item }) => {
      invalidate();
      // Task detail and chat name the new owner too.
      if (companyId) invalidateAttentionRecordViews(queryClient, companyId, item);
    },
  });

  /**
   * Withdraw each confirmed stale card, one at a time so one failure does not
   * hide the others. A card that a different person closed first is reported,
   * not retried.
   */
  const withdrawAll = useCallback(async (items: AttentionItem[], reason?: string | null): Promise<AttentionWithdrawAllResult> => {
    const result: AttentionWithdrawAllResult = { withdrawn: [], alreadyClosed: [], failed: [] };
    if (!companyId || items.length === 0) return result;
    setBulkPending(true);
    try {
      for (const item of items) {
        try {
          await attentionApi.close(companyId, item.sourceKind, item.subject.id, { mode: "withdraw", reason: reason?.trim() || undefined });
          result.withdrawn.push(item);
          onClosed?.(item, "withdraw");
        } catch (error) {
          (readAttentionAlreadyClosed(error) ? result.alreadyClosed : result.failed).push(item);
        }
      }
    } finally {
      setBulkPending(false);
      invalidate();
    }
    const notes = [
      result.alreadyClosed.length ? `${result.alreadyClosed.length} already answered by someone else.` : null,
      result.failed.length ? `${result.failed.length} could not be withdrawn.` : null,
    ].filter(Boolean).join(" ");
    toasts?.pushToast({
      title: result.withdrawn.length === 1 ? "Withdrew 1 stale request" : `Withdrew ${result.withdrawn.length} stale requests`,
      body: notes || undefined,
      tone: result.failed.length ? "error" : "success",
    });
    return result;
  }, [companyId, invalidate, onClosed, toasts]);

  return {
    close,
    closingItemId: closeMutation.isPending && closeMutation.variables?.companyId === companyId
      ? closeMutation.variables.item.id ?? null
      : null,
    transfer: transfer.mutate,
    transferringItemId: transfer.isPending ? transfer.variables?.item.id ?? null : null,
    restore,
    withdrawAll,
    bulkPending,
  };
}
