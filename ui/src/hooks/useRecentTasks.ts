import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type IssueSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { recentTasksApi } from "@/api/recentTasks";
import { queryKeys } from "@/lib/queryKeys";
import {
  RECENT_TASKS_RESYNC_EVENT,
  RECENT_TASKS_UPDATED_EVENT,
  applyServerRecentTasks,
  beginRecentTasksFetch,
  getRecentTasksStorageKey,
  importLegacyRecentTasks,
  mergeRecentTaskSnapshot,
  readRecentTasks,
  updateRecentTaskSnapshots,
  type RecentTaskEntry,
} from "@/lib/recent-tasks";
import { useLiveSidebarTasks } from "./useLiveSidebarTasks";

type RecentTasksUpdatedDetail = {
  storageKey: string;
  entries: RecentTaskEntry[];
};

const RECENT_TASK_ORDER_DEBOUNCE_MS = 1_000;
const RECENT_TASK_SUMMARY_STALE_TIME_MS = 30_000;
const NO_PINNED_TASK_IDS: readonly string[] = [];
const NO_PINNED_TASKS: readonly IssueSummary[] = [];
/** Summary chunks in flight at once for a history longer than one request. */
export const RECENT_TASK_SUMMARY_CONCURRENCY = 3;
export const RECENT_TASK_INITIAL_HYDRATION_LIMIT = ISSUE_SUMMARIES_MAX_IDS;

/** Recents admits participation, tasks the viewer opened, and manual routine runs they started. */
function recentEligibility(issue: IssueSummary) {
  return issue.isRecentEligibleForMe ?? issue.isParticipantForMe;
}

export function useRecentTasks({
  companyId,
  userId,
  pinnedTaskIds = NO_PINNED_TASK_IDS,
  maxHydratedIds = RECENT_TASK_INITIAL_HYDRATION_LIMIT,
}: {
  companyId: string | null | undefined;
  userId: string | null | undefined;
  pinnedTaskIds?: readonly string[];
  maxHydratedIds?: number;
}) {
  const storageKey = useMemo(
    () => companyId ? getRecentTasksStorageKey(companyId, userId) : null,
    [companyId, userId],
  );
  const queryClient = useQueryClient();
  const [snapshot, setSnapshot] = useState(() => ({
    storageKey,
    entries: storageKey && companyId ? readRecentTasks(storageKey, companyId) : [],
  }));
  // A scope change must not request the previous account's IDs for one render.
  const entries = useMemo(() => snapshot.storageKey === storageKey
    ? snapshot.entries
    : storageKey && companyId ? readRecentTasks(storageKey, companyId) : [], [snapshot, storageKey, companyId]);
  const setEntries = (next: RecentTaskEntry[]) => setSnapshot({ storageKey, entries: next });

  useEffect(() => {
    setEntries(storageKey && companyId ? readRecentTasks(storageKey, companyId) : []);
    if (!storageKey || !companyId) return;
    const onRecentTasksUpdated = (event: Event) => {
      const detail = (event as CustomEvent<RecentTasksUpdatedDetail>).detail;
      if (detail?.storageKey === storageKey) setEntries(detail.entries);
    };
    window.addEventListener(RECENT_TASKS_UPDATED_EVENT, onRecentTasksUpdated);
    return () => window.removeEventListener(RECENT_TASKS_UPDATED_EVENT, onRecentTasksUpdated);
  }, [companyId, storageKey]);

  // The server keeps the list, so every client shows the same Recents. Live
  // `recent_tasks.*` activity for this person invalidates the query.
  const listKey = queryKeys.recentTasks.list(companyId ?? "__none__", userId);
  const listQuery = useQuery({
    queryKey: listKey,
    queryFn: async ({ signal }) => {
      const fetchToken = beginRecentTasksFetch(getRecentTasksStorageKey(companyId!, userId));
      // A browser that kept Recents locally imports them once.
      const imported = await importLegacyRecentTasks(companyId!, userId);
      const list = imported ?? await recentTasksApi.list(companyId!, { signal });
      return { ...list, fetchToken };
    },
    enabled: Boolean(companyId),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const serverList = listQuery.data;
  useEffect(() => {
    if (!storageKey || !companyId) return;
    const onResync = (event: Event) => {
      if ((event as CustomEvent<{ storageKey: string }>).detail?.storageKey !== storageKey) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.recentTasks.list(companyId, userId) });
    };
    window.addEventListener(RECENT_TASKS_RESYNC_EVENT, onResync);
    return () => window.removeEventListener(RECENT_TASKS_RESYNC_EVENT, onResync);
  }, [companyId, queryClient, storageKey, userId]);
  const [appliedServerList, setAppliedServerList] = useState<{
    storageKey: string | null;
    serverList: typeof serverList | null;
  }>({ storageKey: null, serverList: null });
  useEffect(() => {
    if (storageKey && companyId && serverList) {
      applyServerRecentTasks(storageKey, companyId, serverList.entries, serverList.fetchToken);
      setAppliedServerList({ storageKey, serverList });
    }
  }, [companyId, serverList, storageKey]);

  const initialListSettled =
    !companyId
    || listQuery.isError
    || (listQuery.isFetched && (!serverList || appliedServerList.storageKey === storageKey));

  const [hydrationExpansion, setHydrationExpansion] = useState<{ storageKey: string | null; extra: number }>({
    storageKey,
    extra: 0,
  });
  const effectiveHydrationLimit =
    maxHydratedIds + (hydrationExpansion.storageKey === storageKey ? hydrationExpansion.extra : 0);

  const uniquePinnedIds = useMemo(() => [...new Set(pinnedTaskIds)], [pinnedTaskIds]);
  const { hydratedEntries, queryIds, hasMore } = useMemo(() => {
    const pinnedSet = new Set(uniquePinnedIds);
    const recentBudget = Number.isFinite(effectiveHydrationLimit)
      ? Math.max(0, effectiveHydrationLimit - uniquePinnedIds.length)
      : entries.length;
    const selectedEntries: RecentTaskEntry[] = [];
    const recentOverflowIds: string[] = [];
    for (const entry of entries) {
      if (pinnedSet.has(entry.id)) {
        selectedEntries.push(entry);
      } else if (recentOverflowIds.length < recentBudget) {
        selectedEntries.push(entry);
        recentOverflowIds.push(entry.id);
      }
    }
    const ids = uniquePinnedIds.length > 0
      ? [...uniquePinnedIds, ...recentOverflowIds].sort()
      : recentOverflowIds.sort();
    return {
      hydratedEntries: selectedEntries,
      queryIds: ids,
      hasMore: selectedEntries.length < entries.length,
    };
  }, [entries, uniquePinnedIds, effectiveHydrationLimit]);

  const loadMore = () => {
    if (!hasMore || summaryQuery.isFetching) return;
    setHydrationExpansion((previous) => ({
      storageKey,
      extra: (previous.storageKey === storageKey ? previous.extra : 0) + ISSUE_SUMMARIES_MAX_IDS,
    }));
  };
  const summaryScopeUserId = userId ?? "__local_board__";
  const summaryKey = queryKeys.issues.summaryBatch(companyId ?? "__none__", userId, queryIds);
  const forceFreshSummaryRef = useRef(false);
  const summaryQuery = useQuery({
    queryKey: summaryKey,
    queryFn: async ({ signal }) => {
      const forceFresh = forceFreshSummaryRef.current;
      forceFreshSummaryRef.current = false;
      const warmById = new Map<string, { summary: IssueSummary; updatedAt: number }>();
      if (!forceFresh) {
        const now = Date.now();
        const cachedQueries = queryClient.getQueryCache().findAll({
          queryKey: queryKeys.issues.summaries(companyId!),
        });
        for (const query of cachedQueries) {
          const key = query.queryKey;
          if (key[1] !== companyId || key[3] !== summaryScopeUserId) continue;
          if (query.state.fetchStatus === "fetching") continue;
          if (query.state.status !== "success" || query.state.isInvalidated) continue;
          if (query.state.dataUpdatedAt <= 0 || now - query.state.dataUpdatedAt >= RECENT_TASK_SUMMARY_STALE_TIME_MS) continue;
          const rows = query.state.data as IssueSummary[] | undefined;
          if (!Array.isArray(rows)) continue;
          for (const row of rows) {
            if (row.companyId !== companyId) continue;
            const existing = warmById.get(row.id);
            if (!existing || query.state.dataUpdatedAt > existing.updatedAt) {
              warmById.set(row.id, { summary: row, updatedAt: query.state.dataUpdatedAt });
            }
          }
        }
      }
      const missingIds = queryIds.filter((id) => !warmById.has(id));
      let fetched: IssueSummary[] = [];
      if (missingIds.length > 0) {
        const chunks: string[][] = [];
        for (let offset = 0; offset < missingIds.length; offset += ISSUE_SUMMARIES_MAX_IDS) {
          chunks.push(missingIds.slice(offset, offset + ISSUE_SUMMARIES_MAX_IDS));
        }
        const results: IssueSummary[][] = new Array(chunks.length);
        let next = 0;
        const worker = async () => {
          while (next < chunks.length) {
            const index = next++;
            results[index] = await issuesApi.summaries(companyId!, chunks[index]!, { signal, navigation: true });
          }
        };
        await Promise.all(Array.from({ length: Math.min(RECENT_TASK_SUMMARY_CONCURRENCY, chunks.length) }, worker));
        fetched = results.flat();
      }
      if (warmById.size === 0) return fetched;
      const merged = new Map<string, IssueSummary>();
      for (const id of queryIds) {
        const warm = warmById.get(id);
        if (warm) merged.set(id, warm.summary);
      }
      for (const row of fetched) {
        merged.set(row.id, row);
      }
      return [...merged.values()];
    },
    enabled: Boolean(companyId && queryIds.length && initialListSettled),
    staleTime: RECENT_TASK_SUMMARY_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    // Membership changes can keep already verified personal rows visible while
    // the new candidates load. Never carry facts across account/company scopes.
    placeholderData: (previous, previousQuery) => previousQuery?.queryKey[1] === companyId
      && previousQuery?.queryKey[3] === summaryScopeUserId ? previous : undefined,
  });
  const summaries = summaryQuery.isSuccess ? summaryQuery.data : undefined;
  const [lastConfirmed, setLastConfirmed] = useState<{
    storageKey: string | null;
    summaries: IssueSummary[];
  } | null>(null);
  useEffect(() => {
    if (summaries && !summaryQuery.isPlaceholderData) setLastConfirmed({ storageKey, summaries });
  }, [summaries, summaryQuery.isPlaceholderData, storageKey]);
  // Placeholder data disappears when a new batch fails. Keep the last successful
  // authenticated batch for this scope, without admitting any new candidates.
  const confirmedRows = summaryQuery.data ?? (lastConfirmed?.storageKey === storageKey ? lastConfirmed.summaries : undefined);
  const error = summaryQuery.error;
  const denied = error instanceof ApiError && (error.status === 401 || error.status === 403);
  const visibleTasks = useLiveSidebarTasks(companyId, denied ? undefined : confirmedRows);
  const pinnedTasks = useMemo(() => denied || !pinnedTaskIds.length ? NO_PINNED_TASKS : pinnedTaskIds.flatMap((id) => {
    const issue = visibleTasks.get(id);
    return issue ? [issue] : [];
  }), [visibleTasks, denied, pinnedTaskIds]);
  // A stored entry is only a candidate. The navigation summary confirms it (participation, a read state from opening it, or a
  // manual routine run the viewer started).
  const refreshedEntries = useMemo(() => entries.flatMap((entry) => {
    const issue = visibleTasks.get(entry.id);
    if (!issue || recentEligibility(issue) !== true || issue.isArchivedForMe) return [];
    return [{ ...mergeRecentTaskSnapshot(entry, issue), isUnreadForMe: issue.isUnreadForMe }];
  }), [entries, visibleTasks]);
  useEffect(() => {
    if (!storageKey || !companyId || !summaries || summaryQuery.isPlaceholderData) return;
    updateRecentTaskSnapshots(storageKey, companyId, [...visibleTasks.values()]);
  }, [companyId, summaries, summaryQuery.isPlaceholderData, storageKey, visibleTasks]);

  // New activity on a task that the loaded batch omits or calls ineligible
  // (for example a task just opened or started again) asks for a fresh batch,
  // because the cached answer predates that activity.
  const lastActivity = useRef<{ storageKey: string | null; recordedAt: Map<string, number> }>({ storageKey, recordedAt: new Map() });
  useEffect(() => {
    const previous = lastActivity.current.storageKey === storageKey ? lastActivity.current.recordedAt : new Map<string, number>();
    lastActivity.current = { storageKey, recordedAt: new Map(hydratedEntries.map((entry) => [entry.id, entry.recordedAt])) };
    if (previous.size === 0 || !summaries || summaryQuery.isPlaceholderData || summaryQuery.isFetching) return;
    const loaded = new Map(summaries.map((issue) => [issue.id, issue]));
    const needsFreshBatch = hydratedEntries.some((entry) => {
      const before = previous.get(entry.id);
      if (before !== undefined && before >= entry.recordedAt) return false;
      const issue = loaded.get(entry.id);
      return !issue || recentEligibility(issue) !== true;
    });
    if (needsFreshBatch) {
      forceFreshSummaryRef.current = true;
      void summaryQuery.refetch({ cancelRefetch: false });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hydratedEntries, storageKey]);

  const [settledOrder, setSettledOrder] = useState(() => refreshedEntries.map((entry) => entry.id));
  const membership = JSON.stringify(refreshedEntries.map((entry) => entry.id).sort());
  const activityRevision = JSON.stringify(refreshedEntries.map((entry) => [entry.id, entry.recordedAt]));
  useEffect(() => {
    const latestOrder = (JSON.parse(activityRevision) as Array<[string, number]>).map(([id]) => id);
    // Additions and removals are immediate. Only activity-driven moves wait for quiet.
    if (JSON.stringify([...settledOrder].sort((a, b) => a.localeCompare(b))) !== membership) {
      setSettledOrder(latestOrder);
      return;
    }
    if (latestOrder.every((id, index) => id === settledOrder[index])) return;
    const timeout = window.setTimeout(() => setSettledOrder(latestOrder), RECENT_TASK_ORDER_DEBOUNCE_MS);
    return () => window.clearTimeout(timeout);
  }, [activityRevision, membership, settledOrder, storageKey]);

  const orderedEntries = useMemo(() => {
    const entryById = new Map(refreshedEntries.map((entry) => [entry.id, entry]));
    const hasSameMembership = settledOrder.length === refreshedEntries.length && settledOrder.every((id) => entryById.has(id));
    return hasSameMembership ? settledOrder.map((id) => entryById.get(id)!) : refreshedEntries;
  }, [refreshedEntries, settledOrder]);

  return {
    entries: orderedEntries,
    pinnedTasks,
    storageKey,
    hasMore,
    loadMore,
  };
}
