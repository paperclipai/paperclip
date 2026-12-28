import { ISSUE_SUMMARY_BATCH_STALE_TIME_MS } from "@/lib/issue-summary-batch-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { ISSUE_SUMMARIES_MAX_IDS, type IssueSummary } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";

type ClientInvalidationTracker = {
  epochs: Map<string, number>;
};

const clientTrackers = new WeakMap<QueryClient, ClientInvalidationTracker>();
const NAVIGATION_SUMMARY_PREFIX = "recent-task-navigation-summary";
export const RECENT_TASK_SUMMARY_STALE_TIME_MS = ISSUE_SUMMARY_BATCH_STALE_TIME_MS;

export function navigationSummaryKey(
  companyId: string,
  scopeUserId: string,
  issueId: string,
) {
  return [NAVIGATION_SUMMARY_PREFIX, companyId, scopeUserId, issueId] as const;
}

export function ensureNavigationSummaryInvalidationSync(
  queryClient: QueryClient,
): ClientInvalidationTracker {
  const existing = clientTrackers.get(queryClient);
  if (existing) return existing;
  const tracker: ClientInvalidationTracker = { epochs: new Map() };
  clientTrackers.set(queryClient, tracker);
  queryClient.getQueryCache().subscribe((event) => {
    const isResetOrInvalidate =
      event.type === "updated" &&
      (event.action.type === "invalidate" ||
        (event.action.type === "setState" && event.query.state.dataUpdatedAt === 0));
    const isLiveOrWarmRemoval =
      event.type === "removed" &&
      (event.query.getObserversCount() > 0 ||
        event.query.state.fetchStatus === "fetching" ||
        (event.query.state.dataUpdatedAt > 0 &&
          Date.now() - event.query.state.dataUpdatedAt < RECENT_TASK_SUMMARY_STALE_TIME_MS));
    if (!isResetOrInvalidate && !isLiveOrWarmRemoval) return;
    const key = event.query.queryKey;
    if (key[0] !== "issues" || typeof key[1] !== "string" || key[2] !== "summaries") {
      return;
    }
    const companyId = key[1];
    tracker.epochs.set(companyId, (tracker.epochs.get(companyId) ?? 0) + 1);
    queryClient.removeQueries({ queryKey: [NAVIGATION_SUMMARY_PREFIX, companyId] });
  });
  return tracker;
}

export function readWarmNavigationSummaries(
  queryClient: QueryClient,
  companyId: string,
  scopeUserId: string,
  queryIds: readonly string[],
  staleTimeMs: number,
): Map<string, IssueSummary> {
  const warmById = new Map<string, IssueSummary>();
  const now = Date.now();
  for (const id of queryIds) {
    const state = queryClient.getQueryState<IssueSummary>(
      navigationSummaryKey(companyId, scopeUserId, id),
    );
    if (!state || state.status !== "success" || state.isInvalidated || state.fetchStatus === "fetching") {
      continue;
    }
    if (state.dataUpdatedAt <= 0 || now - state.dataUpdatedAt >= staleTimeMs) continue;
    const row = state.data;
    if (row && row.companyId === companyId) {
      warmById.set(id, row);
    }
  }
  return warmById;
}

async function fetchNavigationSummaryChunks(
  companyId: string,
  ids: readonly string[],
  concurrency: number,
  signal?: AbortSignal,
): Promise<IssueSummary[]> {
  const chunks: string[][] = [];
  for (let offset = 0; offset < ids.length; offset += ISSUE_SUMMARIES_MAX_IDS) {
    chunks.push(ids.slice(offset, offset + ISSUE_SUMMARIES_MAX_IDS));
  }
  const results: IssueSummary[][] = new Array(chunks.length);
  let next = 0;
  const worker = async () => {
    while (next < chunks.length) {
      const index = next++;
      results[index] = await issuesApi.summaries(companyId, chunks[index]!, { signal, navigation: true });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  return results.flat();
}

function writeWarmNavigationSummaries(
  queryClient: QueryClient,
  companyId: string,
  scopeUserId: string,
  rows: readonly IssueSummary[],
  fetchedAt: number,
) {
  for (const row of rows) {
    if (row.companyId !== companyId) continue;
    queryClient.setQueryData(
      navigationSummaryKey(companyId, scopeUserId, row.id),
      row,
      { updatedAt: fetchedAt },
    );
  }
}

export async function fetchRecentTaskSummariesWithDelta({
  queryClient,
  companyId,
  scopeUserId,
  batchQueryKey,
  queryIds,
  staleTimeMs,
  concurrency,
  signal,
}: {
  queryClient: QueryClient;
  companyId: string;
  scopeUserId: string;
  batchQueryKey: QueryKey;
  queryIds: readonly string[];
  staleTimeMs: number;
  concurrency: number;
  signal?: AbortSignal;
}): Promise<IssueSummary[]> {
  const tracker = ensureNavigationSummaryInvalidationSync(queryClient);
  const startEpoch = tracker.epochs.get(companyId) ?? 0;
  const batchState = queryClient.getQueryState(batchQueryKey);
  const isRefetch = Boolean(batchState?.isInvalidated || (batchState?.dataUpdatedAt ?? 0) > 0);
  const warmById = isRefetch
    ? new Map<string, IssueSummary>()
    : readWarmNavigationSummaries(queryClient, companyId, scopeUserId, queryIds, staleTimeMs);
  const missingIds = queryIds.filter((id) => !warmById.has(id));
  let fetched: IssueSummary[] = [];
  if (missingIds.length > 0) {
    fetched = await fetchNavigationSummaryChunks(companyId, missingIds, concurrency, signal);
    const postFetchEpoch = tracker.epochs.get(companyId) ?? 0;
    if (postFetchEpoch !== startEpoch) {
      if (signal?.aborted) return [];
      const refreshed = await fetchNavigationSummaryChunks(companyId, queryIds, concurrency, signal);
      if ((tracker.epochs.get(companyId) ?? 0) === postFetchEpoch) {
        writeWarmNavigationSummaries(queryClient, companyId, scopeUserId, refreshed, Date.now());
      }
      return refreshed;
    }
    writeWarmNavigationSummaries(queryClient, companyId, scopeUserId, fetched, Date.now());
  }
  if (warmById.size === 0) return fetched;
  const merged = new Map<string, IssueSummary>();
  for (const id of queryIds) {
    const warm = warmById.get(id);
    if (warm) merged.set(id, warm);
  }
  for (const row of fetched) {
    merged.set(row.id, row);
  }
  return [...merged.values()];
}
