import type { QueryClient } from "@tanstack/react-query";
import type { ActivityEvent, Issue, IssueComment, IssueRecentComments } from "@paperclipai/shared";
import { activityApi, type RunForIssue } from "@/api/activity";
import { heartbeatsApi } from "@/api/heartbeats";
import { issuesApi } from "@/api/issues";
import { prefetchIssueIdBatches } from "@/hooks/useIssueIdBatches";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import {
  fetchWithAliasInFlightDedupe,
  captureQuerySessionOwner,
  createAbortError,
  findFreshAliasQueryData,
  findFreshAliasQueryEntry,
  isQueryOwnerCurrent,
} from "@/lib/in-flight-query";
import { ISSUE_CHAT_BOOTSTRAP_FRESH_MS } from "@/lib/issueChatBootstrapCache";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

// The compact task chat reveals its first frame only after these reads settle
// (see `initialHistoryPending` in IssueDetail). The page and navigation prefetch
// both build them here, so a prefetch fills exactly the keys the page reads.

const MAX_OMITTED_RECENT_RUNS = 4;

const inFlightRecentRuns = new WeakMap<QueryClient, Map<string, Promise<RunForIssue[]>>>();
const inFlightRecentActivity = new WeakMap<QueryClient, Map<string, Promise<ActivityEvent[]>>>();

function getInFlightRecentRunsMap(queryClient: QueryClient) {
  let map = inFlightRecentRuns.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightRecentRuns.set(queryClient, map);
  }
  return map;
}

function getInFlightRecentActivityMap(queryClient: QueryClient) {
  let map = inFlightRecentActivity.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightRecentActivity.set(queryClient, map);
  }
  return map;
}

export interface RecentIssueRunWindow {
  runs: RunForIssue[];
  recentRuns?: RunForIssue[];
  /**
   * Bounded list of full `RunForIssue` records returned by `/runs?view=recent`
   * or `chat-bootstrap` that are omitted from `runs` for the disclosure UI.
   * Stored without duplicating `runs` so TanStack Query structural sharing
   * preserves them without bloating persisted query storage.
   */
  omittedRecentRuns?: RunForIssue[];
  hasEarlierRuns: boolean;
  earlierRun?: Pick<RunForIssue, "runId" | "status" | "resultJson"> | null;
}

/**
 * Every full `RunForIssue` already returned by `/runs?view=recent` or
 * `chat-bootstrap` for `window`, including runs omitted from `window.runs`
 * for the disclosure UI. Callers that only need run metadata for observed
 * comments can read from here without firing `/runs?runIds=...`.
 */
export function knownRecentIssueRuns(window: RecentIssueRunWindow | undefined): readonly RunForIssue[] {
  if (!window) return [];
  return window.omittedRecentRuns?.length
    ? [...window.runs, ...window.omittedRecentRuns]
    : window.runs;
}

export function recentIssueActivityQueryKey(issueRef: string) {
  return [...queryKeys.issues.activity(issueRef), "recent"] as const;
}

export function recentIssueRunWindowQueryKey(issueRef: string) {
  return [...queryKeys.issues.runs(issueRef), "recent-window"] as const;
}

/**
 * The five per-task chat-history reads that `chat-bootstrap` seeds alongside
 * core issue and recent comments. Shared across bootstrap freshness, cold-chat
 * gating, and navigation prefetch so they never drift.
 */
export function chatHistoryReadKeys(issueRef: string) {
  return [
    recentIssueActivityQueryKey(issueRef),
    recentIssueRunWindowQueryKey(issueRef),
    queryKeys.issues.interactions(issueRef),
    queryKeys.issues.attachments(issueRef),
    queryKeys.issues.liveRuns(issueRef),
  ] as const;
}

/** Base key of the batched input facts for the comments in the chat window. */
export function issueCommentInputFactsQueryKey(issueRef: string) {
  return ["issues", "comment-inputs", issueRef] as const;
}

/** New IDs get their first read from useIssueIdBatches. A later receipt refreshes its existing batch. */
export function invalidateCommentInputFacts(client: QueryClient, ref: string, commentId: string | null) {
  const key = issueCommentInputFactsQueryKey(ref);
  const batches = client.getQueryData<string[][]>([...key, "batch-ids"]);
  const batch = commentId && batches?.find(ids => ids.includes(commentId));
  if (commentId && !batch) return;
  const filters = batch ? { queryKey: [...key, "batch", batch], exact: true } : { queryKey: [...key, "batch"] };
  // An initial read already in flight can predate this receipt. Invalidation alone would join it.
  void client.cancelQueries(filters);
  void client.invalidateQueries(filters);
}

/** The saved (not optimistic) comment ids whose input facts the chat reads, sorted. */
export function issueInputCommentIds(comments: readonly IssueComment[]) {
  return comments
    .filter((comment) => !("clientStatus" in comment) || !comment.clientStatus)
    .map((comment) => comment.id)
    .sort();
}

/**
 * Warm the input facts of the recent comments already in cache, under the
 * batch keys that `useIssueIdBatches` reads in the chat.
 */
export function prefetchIssueCommentInputFacts(queryClient: QueryClient, issueRef: string, staleTime: number) {
  const recent = queryClient.getQueryData<IssueRecentComments>([...queryKeys.issues.comments(issueRef), "recent"]);
  return prefetchIssueIdBatches(
    queryClient,
    issueCommentInputFactsQueryKey(issueRef),
    issueInputCommentIds(recent?.comments ?? []),
    (ids) => activityApi.inputFactsForIssue(issueRef, ids),
    staleTime,
  );
}

/** Recent activity, merged with events already observed while the task is open. */
export async function fetchRecentIssueActivity(
  queryClient: QueryClient,
  issueRef: string,
  options?: { signal?: AbortSignal; extraAliases?: readonly (string | null | undefined)[] },
) {
  const owner = captureQuerySessionOwner(queryClient);
  const key = recentIssueActivityQueryKey(issueRef);
  const state = queryClient.getQueryState<ActivityEvent[]>(key);
  const cached = isRestoredSavedRead(queryClient, key) ? undefined : state?.data;
  if (!cached && !state?.isInvalidated) {
    const freshAlias = findFreshAliasQueryEntry<ActivityEvent[]>(
      queryClient,
      issueRef,
      recentIssueActivityQueryKey,
      ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
      Date.now(),
      { extraAliases: options?.extraAliases },
    );
    if (freshAlias) {
      const priorDataUpdateCount = state?.dataUpdateCount ?? 0;
      setTimeout(() => {
        const current = queryClient.getQueryState<ActivityEvent[]>(key);
        if (
          isQueryOwnerCurrent(queryClient, owner) &&
          current?.status === "success" &&
          current.fetchStatus === "idle" &&
          !current.isInvalidated &&
          current.dataUpdateCount === priorDataUpdateCount + 1
        ) {
          queryClient.setQueryData(key, freshAlias.data, { updatedAt: freshAlias.updatedAt });
        }
      }, 0);
      return freshAlias.data;
    }
  }
  const requestOptions = options?.signal ? { signal: options.signal } : undefined;
  const recent = await fetchWithAliasInFlightDedupe(
    queryClient,
    getInFlightRecentActivityMap(queryClient),
    issueRef,
    async () =>
      cached
        ? await (requestOptions ? activityApi.recentForIssue(issueRef, requestOptions) : activityApi.recentForIssue(issueRef))
        : await readFromIssueChatBootstrap(
            queryClient,
            key,
            issueRef,
            (item) => item.recentActivity,
            (readOptions) =>
              requestOptions && readOptions
                ? activityApi.recentForIssue(issueRef, readOptions)
                : activityApi.recentForIssue(issueRef),
            requestOptions,
          ),
    {
      signal: options?.signal,
      extraAliases: options?.extraAliases,
      skipJoin: Boolean(state?.isInvalidated),
    },
  );
  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  const previous = cached ?? [];
  return [...new Map([...previous, ...recent].map((event) => [event.id, event])).values()];
}

export async function fetchRecentIssueRunWindow(
  queryClient: QueryClient,
  issueRef: string,
  options: { conversationMode?: boolean; signal?: AbortSignal } = {},
): Promise<RecentIssueRunWindow> {
  const owner = captureQuerySessionOwner(queryClient);
  const key = recentIssueRunWindowQueryKey(issueRef);
  const state = queryClient.getQueryState<RecentIssueRunWindow>(key);
  const previousWindow = isRestoredSavedRead(queryClient, key) ? undefined : state?.data;
  if (!previousWindow && !state?.isInvalidated) {
    const freshAlias = findFreshAliasQueryData<RecentIssueRunWindow>(
      queryClient,
      issueRef,
      recentIssueRunWindowQueryKey,
      ISSUE_CHAT_BOOTSTRAP_FRESH_MS,
      Date.now(),
    );
    if (freshAlias) return freshAlias;
  }
  const requestOptions = options.signal ? { signal: options.signal } : undefined;
  const recentAnswer: RunForIssue[] = await fetchWithAliasInFlightDedupe(
    queryClient,
    getInFlightRecentRunsMap(queryClient),
    issueRef,
    async () =>
      previousWindow
        ? await (requestOptions ? activityApi.recentRunsForIssue(issueRef, requestOptions) : activityApi.recentRunsForIssue(issueRef))
        : await readFromIssueChatBootstrap(
            queryClient,
            key,
            issueRef,
            (item) => item.recentRuns,
            (readOptions) =>
              requestOptions && readOptions
                ? activityApi.recentRunsForIssue(issueRef, readOptions)
                : activityApi.recentRunsForIssue(issueRef),
            requestOptions,
          ),
    { signal: options.signal, skipJoin: Boolean(state?.isInvalidated) },
  );
  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  let recent = recentAnswer;
  let previous = previousWindow?.runs ?? [];
  let previousOmitted = previousWindow?.omittedRecentRuns ?? [];
  const previousKnown = [...previous, ...previousOmitted];
  let reconciledFullHistory = false;
  if (previousKnown.some((run) =>
    (run.status === "running" || run.status === "queued") && !recent.some((next) => next.runId === run.runId),
  )) {
    const reconciledIds = [...new Set([...previousKnown.map(run => run.runId), ...recent.map(run => run.runId)])];
    recent = options.conversationMode
      ? await (requestOptions
          ? activityApi.runsByIdsForIssue(issueRef, reconciledIds, requestOptions)
          : activityApi.runsByIdsForIssue(issueRef, reconciledIds))
      : await (requestOptions ? activityApi.runsForIssue(issueRef, requestOptions) : activityApi.runsForIssue(issueRef));
    reconciledFullHistory = true;
    if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
    const existingRunIds = new Set(recent.map((run) => run.runId));
    previous = previous.filter((run) => existingRunIds.has(run.runId));
    previousOmitted = previousOmitted.filter((run) => existingRunIds.has(run.runId));
  }
  return buildRecentIssueRunWindow(
    recent,
    previous,
    reconciledFullHistory ? false : previousWindow?.hasEarlierRuns === true,
    reconciledFullHistory ? null : previousWindow?.earlierRun,
    recentAnswer,
    previousOmitted,
  );
}

/**
 * The run window for a `/runs?view=recent` answer. `previous` holds runs
 * already observed while the task is open; a cold open passes none.
 */
export function buildRecentIssueRunWindow(
  recent: RunForIssue[],
  previous: RunForIssue[] = [],
  previouslyHadEarlierRuns = false,
  previousEarlierRun?: RecentIssueRunWindow["earlierRun"],
  recentAnswer: RunForIssue[] | null = recent,
  previousOmitted: readonly RunForIssue[] = [],
): RecentIssueRunWindow {
  // The second row refreshes a just-finished predecessor. Start with only
  // the latest run, then keep every run observed while this task is open.
  const visible = new Set([...previous.map((run) => run.runId), ...recent.slice(0, 1).map((run) => run.runId)]);
  const omitted = recent.find((run) => !visible.has(run.runId));
  const retained = recent.length >= 2 && previouslyHadEarlierRuns;
  const runs = [...new Map([...previous, ...recent].filter((run) => visible.has(run.runId)).map((run) => [run.runId, run])).values()];
  const omittedById = new Map<string, RunForIssue>();
  for (const run of recent) {
    if (!visible.has(run.runId) && !omittedById.has(run.runId)) omittedById.set(run.runId, run);
  }
  for (const run of previousOmitted) {
    if (!visible.has(run.runId) && !omittedById.has(run.runId)) omittedById.set(run.runId, run);
  }
  const omittedRecentRuns = [...omittedById.values()].slice(0, MAX_OMITTED_RECENT_RUNS);
  const window: RecentIssueRunWindow = {
    runs,
    ...(recentAnswer && recentAnswer.length <= 2 ? { recentRuns: recentAnswer } : {}),
    ...(omittedRecentRuns.length > 0 ? { omittedRecentRuns } : {}),
    // A first run is already visible. The disclosure needs evidence of an
    // omitted run, and must retain that evidence as later turns arrive.
    hasEarlierRuns: !!omitted || retained,
  };
  const earlierRun = omitted ? { runId: omitted.runId, status: omitted.status, resultJson: omitted.resultJson } : retained ? previousEarlierRun : undefined;
  if (earlierRun) window.earlierRun = earlierRun;
  return window;
}

/**
 * Warm the reads that gate the compact chat's first frame, so a task the person
 * is about to open renders from cache. Comments and the core issue are warmed by
 * `prefetchIssueDetailForNavigation`; this adds the rest of the gate.
 */
export function prefetchIssueChatHistory(
  queryClient: QueryClient,
  issueRef: string,
  options: {
    issue?: Pick<Issue, "status" | "executionRunId" | "conversationAgentId"> | null;
    staleTime: number;
  },
) {
  const { staleTime } = options;
  const liveStateStaleTime = ISSUE_CHAT_BOOTSTRAP_FRESH_MS;
  // Same mode as the page, so a reconnect reconciles only the watched runs.
  const conversationMode = !!options.issue?.conversationAgentId;
  const reads: Promise<unknown>[] = [
    queryClient.prefetchQuery({
      queryKey: recentIssueActivityQueryKey(issueRef),
      queryFn: ({ signal }) => fetchRecentIssueActivity(queryClient, issueRef, { signal }),
      staleTime,
    }),
    queryClient.prefetchQuery({
      queryKey: recentIssueRunWindowQueryKey(issueRef),
      queryFn: ({ signal }) => fetchRecentIssueRunWindow(queryClient, issueRef, { conversationMode, signal }),
      staleTime,
    }),
    queryClient.prefetchQuery({
      queryKey: queryKeys.issues.interactions(issueRef),
      queryFn: () => issuesApi.listInteractions(issueRef),
      staleTime,
    }),
    queryClient.prefetchQuery({
      queryKey: queryKeys.issues.attachments(issueRef),
      queryFn: () => issuesApi.listAttachments(issueRef),
      staleTime,
    }),
    queryClient.prefetchQuery({
      queryKey: queryKeys.issues.liveRuns(issueRef),
      queryFn: ({ signal }) =>
        readFromIssueChatBootstrap(
          queryClient,
          queryKeys.issues.liveRuns(issueRef),
          issueRef,
          (item) => item.liveRuns,
          (readOptions) => heartbeatsApi.liveRunsForIssue(issueRef, readOptions),
          { signal },
        ),
      staleTime: liveStateStaleTime,
    }),
  ];
  // The page reads the active run only for work that is running.
  if (options.issue && (options.issue.executionRunId || options.issue.status === "in_progress")) {
    reads.push(queryClient.prefetchQuery({
      queryKey: queryKeys.issues.activeRun(issueRef),
      queryFn: ({ signal }) =>
        readFromIssueChatBootstrap(
          queryClient,
          queryKeys.issues.activeRun(issueRef),
          issueRef,
          (item) => item.activeRun,
          (readOptions) => heartbeatsApi.activeRunForIssue(issueRef, readOptions),
          { signal },
        ),
      staleTime: liveStateStaleTime,
    }));
  }
  return Promise.all(reads);
}
