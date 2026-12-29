import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  AttentionCloseMode,
  AttentionFeed,
  AttentionFeedView,
  AttentionItem,
  AttentionReceipt,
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
import {
  ATTENTION_VIEW_FEED_STALE_TIME_MS,
  attentionSummaryQueryOptions,
  seedSharedAttentionSummaryCache,
  selectLatestAttentionCounts,
  useAttentionViewFeed,
  useCoordinatorAttentionCounts,
  type AttentionSummaryQueryOptions,
  type AttentionViewFeedOptions,
  type CoordinatorAttentionCountsOptions,
  type SharedAttentionSummaryCounts,
} from "./useAttentionSummary";

export {
  ATTENTION_VIEW_FEED_STALE_TIME_MS,
  attentionSummaryQueryOptions,
  seedSharedAttentionSummaryCache,
  selectLatestAttentionCounts,
  useAttentionViewFeed,
  useCoordinatorAttentionCounts,
  type AttentionSummaryQueryOptions,
  type CoordinatorAttentionCountsOptions,
  type SharedAttentionSummaryCounts,
};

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
    /** Called synchronously when a close starts, for optimistic hiding. */
    onCloseStart?: (item: AttentionItem, mode: AttentionCloseMode) => void;
    /** Called after the server accepted a close, before the feed refetches. */
    onClosed?: (item: AttentionItem, mode: AttentionCloseMode) => void;
    /** Called when a close failed, so an optimistic hide can come back. */
    onCloseFailed?: (item: AttentionItem, mode: AttentionCloseMode) => void;
    /** Called synchronously when a Restore (or Undo) starts, for optimistic unhiding. */
    onRestoreStart?: (item: AttentionItem) => void;
    /** Called after a Restore (or an Undo) succeeded, before the feed refetches. */
    onRestored?: (item: AttentionItem) => void;
    /** Called when a Restore (or Undo) failed, so an optimistic restore can roll back. */
    onRestoreFailed?: (item: AttentionItem) => void;
  } = {},
) {
  const queryClient = useQueryClient();
  const toasts = useOptionalToastActions();
  const {
    userLabelMap,
    onCloseStart,
    onClosed,
    onCloseFailed,
    onRestoreStart,
    onRestored,
    onRestoreFailed,
  } = options;
  const [bulkPending, setBulkPending] = useState(false);
  const [closingCard, setClosingCard] = useState<{ key: string; companyId: string; itemId: string; seq: number } | null>(null);
  const currentCompanyIdRef = useRef(companyId);
  currentCompanyIdRef.current = companyId;
  const callbacksRef = useRef({
    onCloseStart,
    onClosed,
    onCloseFailed,
    onRestoreStart,
    onRestored,
    onRestoreFailed,
  });
  callbacksRef.current = {
    onCloseStart,
    onClosed,
    onCloseFailed,
    onRestoreStart,
    onRestored,
    onRestoreFailed,
  };
  const cardQueueRef = useRef<Map<string, Promise<{ kind: "close" | "restore"; succeeded: boolean }>>>(new Map());
  const cardSeqRef = useRef<Map<string, number>>(new Map());

  const closeKeyFor = (targetCompanyId: string, item: AttentionItem) =>
    `${targetCompanyId}:${item.sourceKind}:${item.subject.id}`;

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
  const errorBodyRef = useRef(errorBody);
  errorBodyRef.current = errorBody;
  const toastsRef = useRef(toasts);
  toastsRef.current = toasts;

  /**
   * Restore deletes your dismissal, so an archived or snoozed card shows in its
   * view again (PAP-749 plan §3). Fires `onRestoreStart` synchronously for
   * optimistic UI, serializes through the card's per-card close/restore queue
   * so overlapping archive/undo actions preserve order, suppresses superseded
   * callbacks, and resolves `false` on error.
   */
  const restoreForCompany = useCallback((
    targetCompanyId: string | null | undefined,
    item: AttentionItem,
  ): Promise<boolean> => {
    if (!targetCompanyId) return Promise.resolve(false);
    const key = closeKeyFor(targetCompanyId, item);
    const seq = (cardSeqRef.current.get(key) ?? 0) + 1;
    cardSeqRef.current.set(key, seq);
    setClosingCard((current) => (current?.key === key ? null : current));
    if (currentCompanyIdRef.current === targetCompanyId) {
      callbacksRef.current.onRestoreStart?.(item);
    }
    const previousOp = cardQueueRef.current.get(key);
    const run = (async (): Promise<{ kind: "close" | "restore"; succeeded: boolean }> => {
      try {
        const previous = previousOp ? await previousOp : null;
        if (previous?.kind === "close" && !previous.succeeded) {
          // The archive itself never landed on the server, so the card is already open.
          if (cardSeqRef.current.get(key) === seq) {
            if (currentCompanyIdRef.current === targetCompanyId) {
              callbacksRef.current.onRestored?.(item);
            }
            invalidateCompany(targetCompanyId);
          }
          return { kind: "restore", succeeded: true };
        }
        let restored = true;
        try {
          await inboxDismissalsApi.restore(targetCompanyId, item.dismissalKey);
          if (cardSeqRef.current.get(key) === seq) {
            if (currentCompanyIdRef.current === targetCompanyId) {
              callbacksRef.current.onRestored?.(item);
            }
            toastsRef.current?.pushToast({
              id: `attention-restore-${item.id}`,
              title: "Restored",
              body: item.subject.title ?? undefined,
              tone: "info",
            });
            invalidateCompany(targetCompanyId);
          }
        } catch (error) {
          restored = false;
          if (cardSeqRef.current.get(key) === seq) {
            if (currentCompanyIdRef.current === targetCompanyId) {
              callbacksRef.current.onRestoreFailed?.(item);
            }
            toastsRef.current?.pushToast({
              title: "Could not restore this card",
              body: errorBodyRef.current(error),
              tone: "error",
            });
            invalidateCompany(targetCompanyId);
          }
        }
        // If a newer action superseded this restore, return true so callers do not
        // roll back or reorder undo state for an already-superseded attempt.
        const isLatest = cardSeqRef.current.get(key) === seq;
        return { kind: "restore", succeeded: isLatest ? restored : true };
      } finally {
        if (cardSeqRef.current.get(key) === seq) {
          cardQueueRef.current.delete(key);
        }
      }
    })();
    cardQueueRef.current.set(key, run);
    return run.then((outcome) => outcome.succeeded);
  }, [invalidateCompany]);

  const restore = useCallback((item: AttentionItem): Promise<boolean> => (
    restoreForCompany(companyId, item)
  ), [companyId, restoreForCompany]);

  const enqueueClose = useCallback((
    targetCompanyId: string,
    request: AttentionCloseRequest,
    closeOptions: { notify: boolean; invalidateOnFinish: boolean; waitFor?: Promise<unknown> },
  ): Promise<{ ok: true } | { ok: false; error: unknown }> => {
    const { item, mode, reason, until } = request;
    const key = closeKeyFor(targetCompanyId, item);
    const seq = (cardSeqRef.current.get(key) ?? 0) + 1;
    cardSeqRef.current.set(key, seq);
    setClosingCard({ key, companyId: targetCompanyId, itemId: item.id, seq });
    if (currentCompanyIdRef.current === targetCompanyId) {
      callbacksRef.current.onCloseStart?.(item, mode);
    }
    if (closeOptions.notify && mode === "archive") {
      toastsRef.current?.pushToast({
        id: `attention-close-${item.id}`,
        dedupeKey: `attention-close-${item.dismissalKey}`,
        title: CLOSE_TOAST_TITLE[mode],
        body: item.subject.title ?? undefined,
        tone: "info",
        ttlMs: 8000,
        action: { label: "Undo", onClick: () => void restoreForCompany(targetCompanyId, item) },
      });
    }
    const payload: {
      mode: AttentionCloseMode;
      reason?: string;
      until?: string;
      fingerprint?: string;
    } = {
      mode,
      reason: reason?.trim() || undefined,
    };
    if (until != null) payload.until = until;
    if (mode !== "withdraw" && item.changeFingerprint) {
      // The version the person saw: the card returns only when it changes.
      payload.fingerprint = item.changeFingerprint;
    }
    const previousOp = cardQueueRef.current.get(key);
    const waitFor = closeOptions.waitFor;
    let closeOutcome: { ok: true } | { ok: false; error: unknown } = { ok: true };
    const run = (async (): Promise<{ kind: "close" | "restore"; succeeded: boolean }> => {
      try {
        if (waitFor) await waitFor;
        if (previousOp) await previousOp;
        const result = await attentionApi.close(targetCompanyId, item.sourceKind, item.subject.id, payload);
        if (cardSeqRef.current.get(key) === seq) {
          if (currentCompanyIdRef.current === targetCompanyId) {
            callbacksRef.current.onClosed?.(item, mode);
          }
          if (closeOptions.notify && mode !== "archive") {
            toastsRef.current?.pushToast({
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
          }
          if (closeOptions.invalidateOnFinish) {
            invalidateCompany(targetCompanyId);
          }
        }
        closeOutcome = { ok: true };
        return { kind: "close", succeeded: true };
      } catch (error) {
        closeOutcome = { ok: false, error };
        if (cardSeqRef.current.get(key) === seq) {
          if (currentCompanyIdRef.current === targetCompanyId) {
            callbacksRef.current.onCloseFailed?.(item, mode);
          }
          if (closeOptions.notify) {
            toastsRef.current?.pushToast({
              id: `attention-close-${item.id}`,
              title: mode === "withdraw" ? "Could not withdraw this request" : "Could not hide this card",
              body: errorBodyRef.current(error),
              tone: "error",
            });
          }
          if (closeOptions.invalidateOnFinish) {
            invalidateCompany(targetCompanyId);
          }
        }
        return { kind: "close", succeeded: false };
      } finally {
        setClosingCard((current) => (current?.key === key && current.seq === seq ? null : current));
        if (cardSeqRef.current.get(key) === seq) {
          cardQueueRef.current.delete(key);
        }
      }
    })();
    cardQueueRef.current.set(key, run);
    return run.then(() => closeOutcome);
  }, [invalidateCompany, restoreForCompany]);

  const close = useCallback((request: AttentionCloseRequest) => {
    if (!companyId) return;
    void enqueueClose(companyId, request, { notify: true, invalidateOnFinish: true });
  }, [companyId, enqueueClose]);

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
   * hide the others. Each card goes through the shared per-card close queue so
   * bulk withdraws cannot race with an in-flight archive or undo on the same
   * card. A card that a different person closed first is reported, not retried.
   */
  const withdrawAll = useCallback(async (items: AttentionItem[], reason?: string | null): Promise<AttentionWithdrawAllResult> => {
    const result: AttentionWithdrawAllResult = { withdrawn: [], alreadyClosed: [], failed: [] };
    if (!companyId || items.length === 0) return result;
    const targetCompanyId = companyId;
    setBulkPending(true);
    // Enqueue every card in the batch synchronously before awaiting any network
    // call so each card's onCloseStart captures the batch's starting view scope,
    // while waitFor keeps server requests one-at-a-time.
    let prevBatchOp: Promise<unknown> | undefined;
    const queued = items.map((item) => {
      const op = enqueueClose(
        targetCompanyId,
        { item, mode: "withdraw", reason },
        { notify: false, invalidateOnFinish: false, waitFor: prevBatchOp },
      );
      prevBatchOp = op;
      return { item, op };
    });
    try {
      for (const { item, op } of queued) {
        const outcome = await op;
        if (outcome.ok) {
          result.withdrawn.push(item);
        } else {
          (readAttentionAlreadyClosed(outcome.error) ? result.alreadyClosed : result.failed).push(item);
        }
      }
    } finally {
      setBulkPending(false);
      invalidateCompany(targetCompanyId);
    }
    const notes = [
      result.alreadyClosed.length ? `${result.alreadyClosed.length} already answered by someone else.` : null,
      result.failed.length ? `${result.failed.length} could not be withdrawn.` : null,
    ].filter(Boolean).join(" ");
    toastsRef.current?.pushToast({
      title: result.withdrawn.length === 1 ? "Withdrew 1 stale request" : `Withdrew ${result.withdrawn.length} stale requests`,
      body: notes || undefined,
      tone: result.failed.length ? "error" : "success",
    });
    return result;
  }, [companyId, enqueueClose, invalidateCompany]);

  return {
    close,
    closingItemId: closingCard && closingCard.companyId === companyId
      ? closingCard.itemId
      : null,
    transfer: transfer.mutate,
    transferringItemId: transfer.isPending ? transfer.variables?.item.id ?? null : null,
    restore,
    withdrawAll,
    bulkPending,
  };
}
