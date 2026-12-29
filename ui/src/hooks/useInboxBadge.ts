import { useCallback, useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { sidebarBadgesApi } from "../api/sidebarBadges";
import type { InboxDismissal } from "@paperclipai/shared";
import { isTransientError } from "../api/errors";
import { inboxDismissalsApi } from "../api/inboxDismissals";
import { queryKeys } from "../lib/queryKeys";
import {
  useLocalInboxArchiveIssueIds,
} from "../lib/inboxArchiveCache";
import { useChatInitialLoadSettled } from "./useChatInitialLoadSettled";
import { usePublishSharedQueryData, useSharedPollingQuery } from "./useSharedPolling";
import {
  buildInboxDismissedAtByKey,
  nextChatSharingSnoozeEnd,
  loadDismissedInboxAlerts,
  saveDismissedInboxAlerts,
  loadReadInboxItems,
  saveReadInboxItems,
  READ_ITEMS_KEY,
} from "../lib/inbox-storage";

/** The longest delay a browser timer holds; a later deadline is reached in steps. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function useDismissedInboxAlerts() {
  const [dismissed, setDismissed] = useState<Set<string>>(loadDismissedInboxAlerts);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== "paperclip:inbox:dismissed") return;
      setDismissed(loadDismissedInboxAlerts());
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const dismiss = (id: string) => {
    setDismissed((prev) => {
      const next = new Set(prev);
      next.add(id);
      saveDismissedInboxAlerts(next);
      return next;
    });
  };

  return { dismissed, dismiss };
}

const NO_DISMISSALS: InboxDismissal[] = [];

/**
 * `fallback` is a saved list for this company (see
 * `lib/inbox-mine-reveal-sources.ts`). It stands in until the server answers,
 * and after a transient failure. While it does, `isLoading` is false and
 * `hasServerData` is false.
 */
export function useInboxDismissals(
  companyId: string | null | undefined,
  options: { fallback?: InboxDismissal[] | null } = {},
) {
  const queryClient = useQueryClient();
  const queryKey = companyId
    ? queryKeys.inboxDismissals(companyId)
    : ["inbox-dismissals", "__disabled__"] as const;

  const { data, isLoading: isQueryLoading, error } = useQuery({
    queryKey,
    queryFn: () => inboxDismissalsApi.list(companyId!),
    enabled: !!companyId,
  });
  const usesFallback = data === undefined && !!options.fallback && (!error || isTransientError(error));
  const dismissals = data ?? (usesFallback ? options.fallback! : NO_DISMISSALS);
  const isLoading = isQueryLoading && !usesFallback;

  const dismissMutation = useMutation({
    mutationFn: ({ itemKey, fingerprint }: { itemKey: string; fingerprint?: string }) =>
      inboxDismissalsApi.dismiss(companyId!, itemKey, fingerprint),
    onMutate: async ({ itemKey, fingerprint }) => {
      if (!companyId) return { previous: [] as typeof dismissals };
      await queryClient.cancelQueries({ queryKey });
      // Start from what the page shows: saved dismissals stand in until the
      // first read answers, and must not be dropped by this write or its rollback.
      const previous = queryClient.getQueryData<typeof dismissals>(queryKey)
        ?? (usesFallback ? options.fallback! : NO_DISMISSALS);
      const now = new Date();
      queryClient.setQueryData(queryKey, [
        {
          id: `optimistic:${itemKey}`,
          companyId,
          userId: "me",
          itemKey,
          dismissedAt: now,
          fingerprint: fingerprint ?? null,
          createdAt: now,
          updatedAt: now,
        },
        ...previous.filter((dismissal) => dismissal.itemKey !== itemKey),
      ]);
      return { previous };
    },
    onError: (_error, _variables, context) => {
      if (!context) return;
      queryClient.setQueryData(queryKey, context.previous);
    },
    onSettled: () => {
      if (!companyId) return;
      invalidateDismissalConsumers();
    },
  });

  function invalidateDismissalConsumers() {
    if (!companyId) return;
    queryClient.invalidateQueries({ queryKey });
    queryClient.invalidateQueries({ queryKey: queryKeys.sidebarBadges(companyId) });
    // The attention feed derives its rows from server-side dismissals, so any
    // dismiss/snooze/restore must re-pull it to keep the queue and curtains in sync.
    queryClient.invalidateQueries({ queryKey: queryKeys.attention(companyId) });
  }

  const snoozeMutation = useMutation({
    mutationFn: ({ itemKey, snoozedUntil, fingerprint }: { itemKey: string; snoozedUntil: string; fingerprint?: string }) =>
      inboxDismissalsApi.snooze(companyId!, itemKey, snoozedUntil, fingerprint),
    onSettled: invalidateDismissalConsumers,
  });

  const restoreMutation = useMutation({
    mutationFn: ({ itemKey }: { itemKey: string }) => inboxDismissalsApi.restore(companyId!, itemKey),
    onSettled: invalidateDismissalConsumers,
  });

  // A snoozed share or conversation is hidden only until its snooze ends.
  // The server keeps returning the same records, so nothing else would build
  // the map again at that time: a timer does, at the next deadline.
  const [snoozeEndsSeen, setSnoozeEndsSeen] = useState(0);
  useEffect(() => {
    const next = nextChatSharingSnoozeEnd(dismissals);
    if (next === null) return;
    const timer = setTimeout(
      () => setSnoozeEndsSeen((count) => count + 1),
      Math.min(Math.max(next - Date.now(), 0) + 1, MAX_TIMER_DELAY_MS),
    );
    return () => clearTimeout(timer);
  }, [dismissals, snoozeEndsSeen]);
  const dismissedAtByKey = useMemo(
    () => buildInboxDismissedAtByKey(dismissals),
    // snoozeEndsSeen is not read: it changes when a snooze ends, to build the map again.
    [dismissals, snoozeEndsSeen],
  );

  // Stable identities (react-query keeps `mutate` referentially stable) so
  // consumers can hand these to memoized rows without breaking memoization.
  const dismissMutate = dismissMutation.mutate;
  const snoozeMutate = snoozeMutation.mutate;
  const restoreMutate = restoreMutation.mutate;
  const dismiss = useCallback(
    (itemKey: string, fingerprint?: string) => dismissMutate({ itemKey, fingerprint }),
    [dismissMutate],
  );
  const snooze = useCallback(
    (itemKey: string, snoozedUntil: string, fingerprint?: string) =>
      snoozeMutate({ itemKey, snoozedUntil, fingerprint }),
    [snoozeMutate],
  );
  const restore = useCallback((itemKey: string) => restoreMutate({ itemKey }), [restoreMutate]);

  return {
    dismissals,
    isLoading,
    hasServerData: data !== undefined,
    error,
    dismissedAtByKey,
    dismiss,
    snooze,
    restore,
    isPending: dismissMutation.isPending || snoozeMutation.isPending || restoreMutation.isPending,
  };
}

export function useReadInboxItems() {
  const [readItems, setReadItems] = useState<Set<string>>(loadReadInboxItems);

  useEffect(() => {
    const handleStorage = (event: StorageEvent) => {
      if (event.key !== READ_ITEMS_KEY) return;
      setReadItems(loadReadInboxItems());
    };
    window.addEventListener("storage", handleStorage);
    return () => window.removeEventListener("storage", handleStorage);
  }, []);

  const markRead = (id: string) => {
    setReadItems((prev) => {
      const next = new Set(prev);
      next.add(id);
      saveReadInboxItems(next);
      return next;
    });
  };

  const markUnread = (id: string) => {
    setReadItems((prev) => {
      const next = new Set(prev);
      next.delete(id);
      saveReadInboxItems(next);
      return next;
    });
  };

  return { readItems, markRead, markUnread };
}

export function useInboxBadge(companyId: string | null | undefined) {
  const locallyArchivedIssueIds = useLocalInboxArchiveIssueIds(companyId);
  const chatChromeReady = useChatInitialLoadSettled();
  const badgeQueryKey = queryKeys.sidebarBadges(companyId ?? "__disabled__");
  const sharedBadges = useSharedPollingQuery({
    companyId,
    resourceKey: "inbox-badge",
    queryKey: badgeQueryKey,
    enabled: !!companyId && chatChromeReady,
  });
  const { data: badges, dataUpdatedAt } = useQuery({
    queryKey: badgeQueryKey,
    queryFn: () => sidebarBadgesApi.get(companyId!),
    enabled: !!companyId && chatChromeReady,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });
  usePublishSharedQueryData(sharedBadges, badges, dataUpdatedAt);

  return useMemo(() => {
    const unreadIssueIds = badges?.unreadIssueIds ?? [];
    const archivedUnread = unreadIssueIds.filter((id) => locallyArchivedIssueIds.has(id)).length;
    return {
      inbox: Math.max(0, (badges?.inbox ?? 0) - archivedUnread),
      approvals: badges?.approvals ?? 0,
      failedRuns: badges?.failedRuns ?? 0,
      joinRequests: badges?.joinRequests ?? 0,
      chatShares: badges?.chatShares ?? 0,
      mineIssues: unreadIssueIds.length - archivedUnread,
      alerts: 0,
    };
  }, [badges, locallyArchivedIssueIds]);
}
