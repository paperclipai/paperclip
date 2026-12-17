import { useEffect, useMemo, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { InstanceExperimentalSettings, InstanceGeneralSettings, Issue, IssueComment } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { getIssueRecentCommentsQueryOptions } from "./issue-comment-window-query";
import {
  prefetchIssueChatHistory,
  prefetchIssueCommentInputFacts,
  recentIssueActivityQueryKey,
  recentIssueRunWindowQueryKey,
} from "./issue-chat-history-queries";
import { readFromIssueChatBootstrap, startIssueChatBootstrap } from "./issue-chat-bootstrap";
import { isRestoredSavedRead } from "./persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { getNextIssueCommentPageParam, ISSUE_COMMENT_PAGE_SIZE } from "@/lib/optimistic-issue-comments";

const ISSUE_DETAIL_QUERY_PREFIX = ["issues", "detail"] as const;
export const ISSUE_DETAIL_STALE_TIME_MS = 60_000;
/**
 * Freshness window for a prefetched first comments page. Matches the global
 * query staleTime so a warm navigation that arrives within the window renders
 * the seeded comments without an immediate refetch (no loading state), while a
 * later revisit still revalidates in the background.
 */
export const ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS = 30_000;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function collectIssueRefs(
  issueRef: string | null | undefined,
  issue?: Pick<Issue, "id" | "identifier"> | null,
): string[] {
  const refs = new Set<string>();
  if (isNonEmptyString(issueRef)) refs.add(issueRef);
  if (isNonEmptyString(issue?.id)) refs.add(issue.id);
  if (isNonEmptyString(issue?.identifier)) refs.add(issue.identifier);
  return Array.from(refs);
}

function matchesIssueRef(issue: Pick<Issue, "id" | "identifier">, refs: Iterable<string>) {
  const refSet = refs instanceof Set ? refs : new Set(refs);
  return refSet.has(issue.id) || (!!issue.identifier && refSet.has(issue.identifier));
}

function isCompleteIssueSnapshot(value: unknown): value is Issue {
  if (typeof value !== "object" || value === null) return false;
  const issue = value as Partial<Issue>;
  return (
    issue.listProjection === undefined
    && isNonEmptyString(issue.id)
    && isNonEmptyString(issue.companyId)
    && typeof issue.title === "string"
    && typeof issue.status === "string"
    && typeof issue.workMode === "string"
    && typeof issue.priority === "string"
    && (issue.projectId === null || typeof issue.projectId === "string")
    && (issue.parentId === null || typeof issue.parentId === "string")
    && (issue.identifier === null || typeof issue.identifier === "string")
    && (issue.description === null || typeof issue.description === "string")
    && (issue.assigneeAgentId === null || typeof issue.assigneeAgentId === "string")
    && (issue.assigneeUserId === null || typeof issue.assigneeUserId === "string")
    && (issue.executionRunId === null || typeof issue.executionRunId === "string")
    && (issue.issueNumber === null || typeof issue.issueNumber === "number")
    && typeof issue.requestDepth === "number"
    && issue.createdAt != null
    && issue.updatedAt != null
  );
}

function mergeIssueSnapshots(existing: Issue | undefined, incoming: Issue): Issue {
  if (!existing) return incoming;
  return {
    ...existing,
    ...incoming,
  };
}

export function getIssueDetailCacheRefs(issue: Pick<Issue, "id" | "identifier">): string[] {
  return collectIssueRefs(null, issue);
}

export function getCachedIssueDetail(
  queryClient: QueryClient,
  issueRef: string | null | undefined,
  issue?: Pick<Issue, "id" | "identifier"> | null,
): Issue | undefined {
  const refs = collectIssueRefs(issueRef, issue);

  for (const ref of refs) {
    const cached = queryClient.getQueryData<Issue>(queryKeys.issues.detail(ref));
    if (isCompleteIssueSnapshot(cached)) return cached;
  }

  const cachedEntries = queryClient.getQueriesData<Issue>({ queryKey: ISSUE_DETAIL_QUERY_PREFIX });
  return cachedEntries
    // Core reads share invalidation/mutation updates with detail, but cannot
    // stand in for its related data or suppress the enrichment request.
    .filter(([key]) => key.length === ISSUE_DETAIL_QUERY_PREFIX.length + 1)
    .map(([, cachedIssue]) => cachedIssue)
    .find((cachedIssue): cachedIssue is Issue =>
      isCompleteIssueSnapshot(cachedIssue) && matchesIssueRef(cachedIssue, refs)
    );
}

export function seedIssueDetailCache(
  queryClient: QueryClient,
  issue: Issue,
  options?: {
    issueRef?: string | null;
  },
): Issue {
  if (!isCompleteIssueSnapshot(issue)) return issue;

  const refs = collectIssueRefs(options?.issueRef, issue);
  const merged = mergeIssueSnapshots(getCachedIssueDetail(queryClient, options?.issueRef, issue), issue);

  for (const ref of refs) {
    queryClient.setQueryData<Issue>(
      queryKeys.issues.detail(ref),
      (existing) => mergeIssueSnapshots(existing, merged),
    );
  }

  return merged;
}

/** Retain authenticated core aliases and saved projections without replacing
 * data already read or refreshed. Core entries never fill full-detail keys. */
export function seedIssueDetailProjections(
  queryClient: QueryClient,
  issue: Issue,
  issueRef?: string | null,
  requestedAt?: number,
) {
  const now = Date.now();
  const effectiveRequestedAt = requestedAt ?? now;
  const setOptions = { updatedAt: effectiveRequestedAt };
  // Canonical navigation must not discard metadata just fetched through a UUID.
  // Only the response's own refs are aliases; an arbitrary requested ref is not.
  for (const ref of getIssueDetailCacheRefs(issue)) {
    const key = [...queryKeys.issues.detail(ref), "core"];
    if (queryClient.getQueryData(key) === undefined || isRestoredSavedRead(queryClient, key)) {
      queryClient.setQueryData(key, issue, setOptions);
    }
  }
  const canSeedProjection = (key: readonly unknown[]) => {
    const state = queryClient.getQueryState(key);
    if (!state || state.data === undefined || isRestoredSavedRead(queryClient, key)) return true;
    if (state.isInvalidated || state.fetchStatus === "fetching") return false;
    if (requestedAt !== undefined) return state.dataUpdatedAt < requestedAt;
    return state.data === null || now - state.dataUpdatedAt >= ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS;
  };
  const planKey = [...queryKeys.issues.documents(issue.id), "plan"];
  const seededPlan =
    issue.planDocument !== undefined
      ? issue.planDocument
      : Array.isArray(issue.documentSummaries) && !issue.documentSummaries.some((doc) => doc.key === "plan")
        ? null
        : undefined;
  if (seededPlan !== undefined && canSeedProjection(planKey)) {
    queryClient.setQueryData(planKey, seededPlan, setOptions);
  }
  if (issue.workProducts !== undefined) {
    for (const ref of collectIssueRefs(issueRef, issue)) {
      const key = queryKeys.issues.workProducts(ref);
      if (canSeedProjection(key)) {
        queryClient.setQueryData(key, issue.workProducts, setOptions);
      }
    }
  }
  if (issue.externalChannelBinding != null && issue.companyId && issue.id) {
    const bindingKey = ["issue-chat-binding", issue.companyId, issue.id] as const;
    if (canSeedProjection(bindingKey)) {
      queryClient.setQueryData(bindingKey, issue.externalChannelBinding, setOptions);
    }
  }
}

export function getIssueCoreQueryOptions(queryClient: QueryClient, issueRef: string) {
  return {
    queryKey: [...queryKeys.issues.detail(issueRef), "core"] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const requestedAt = Date.now();
      const key = [...queryKeys.issues.detail(issueRef), "core"];
      const read = () => issuesApi.getCore(issueRef, { signal });
      const issue = await readFromIssueChatBootstrap(
        queryClient,
        key,
        issueRef,
        (item) => item.issue,
        read,
      );
      seedIssueDetailProjections(queryClient, issue, issueRef, requestedAt);
      return issue;
    },
  };
}

export async function fetchIssueDetail(
  queryClient: QueryClient,
  issueRef: string,
  options?: { signal?: AbortSignal },
): Promise<Issue> {
  const requestedAt = Date.now();
  const issue = options ? await issuesApi.get(issueRef, options) : await issuesApi.get(issueRef);
  seedIssueDetailProjections(queryClient, issue, issueRef, requestedAt);
  return seedIssueDetailCache(queryClient, issue, { issueRef });
}

export function getIssueDetailQueryOptions(
  queryClient: QueryClient,
  issueRef: string,
  options?: {
    placeholderIssue?: Pick<Issue, "id" | "identifier"> | null;
  },
) {
  return {
    queryKey: queryKeys.issues.detail(issueRef),
    queryFn: ({ signal }: { signal?: AbortSignal }) => fetchIssueDetail(queryClient, issueRef, { signal }),
    placeholderData: getCachedIssueDetail(queryClient, issueRef, options?.placeholderIssue ?? undefined),
  };
}

export function prefetchIssueDetail(
  queryClient: QueryClient,
  issueRef: string,
  options?: {
    issue?: Issue | null;
  },
) {
  if (isCompleteIssueSnapshot(options?.issue)) {
    seedIssueDetailCache(queryClient, options.issue, { issueRef });
  }

  return queryClient.prefetchQuery({
    queryKey: queryKeys.issues.detail(issueRef),
    queryFn: () => fetchIssueDetail(queryClient, issueRef),
    staleTime: ISSUE_DETAIL_STALE_TIME_MS,
  });
}

/**
 * Warm the first page of the issue-detail comment feed under the exact infinite
 * query key IssueDetail mounts, so a subsequent navigation paints comments from
 * cache instead of waiting on a fetch. Keyed by issue ref and always background
 * revalidated by the mounted query, so it never surfaces stale cross-issue data.
 */
export function prefetchIssueComments(queryClient: QueryClient, issueRef: string) {
  return queryClient.prefetchInfiniteQuery({
    queryKey: queryKeys.issues.comments(issueRef),
    queryFn: ({ pageParam }: { pageParam: string | null }) =>
      issuesApi.listComments(issueRef, {
        order: "desc",
        limit: ISSUE_COMMENT_PAGE_SIZE,
        ...(pageParam ? { after: pageParam } : {}),
      }),
    initialPageParam: null as string | null,
    getNextPageParam: (lastPage: IssueComment[]) =>
      getNextIssueCommentPageParam(lastPage, ISSUE_COMMENT_PAGE_SIZE),
    staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    pages: 1,
  });
}

/**
 * True when none of the task's verified in-session chat history reads are
 * cached yet under any of `refs` (entries restored from localStorage count as
 * unverified). Because `readFromIssueChatBootstrap` refuses to share a
 * bootstrap for keys that already hold in-session data, warm-but-stale
 * revisits should refresh only their stale per-task reads instead of firing a
 * redundant `chat-bootstrap` alongside them.
 */
export function isColdIssueChat(
  queryClient: QueryClient,
  refs: readonly (string | null | undefined)[],
): boolean {
  const validRefs = refs.filter((ref): ref is string => Boolean(ref));
  if (validRefs.length === 0) return false;
  const isUnverifiedOrMissing = (key: readonly unknown[]) =>
    queryClient.getQueryData(key) === undefined || isRestoredSavedRead(queryClient, key);
  return validRefs.every((ref) =>
    [
      recentIssueActivityQueryKey(ref),
      recentIssueRunWindowQueryKey(ref),
      queryKeys.issues.interactions(ref),
      queryKeys.issues.attachments(ref),
      queryKeys.issues.liveRuns(ref),
    ].every(isUnverifiedOrMissing),
  );
}

/**
 * Warm what a task's first frame needs before the person opens it.
 *
 * `history: true` also warms every other read that gates the compact chat's
 * first reveal (activity, runs, comment input facts, interactions,
 * attachments, live runs), in one chat-bootstrap request when none of them
 * is cached yet. Callers
 * pass it when an open is likely: a mouse or pen press, a click, keyboard
 * selection, or a hover or focus that rests on the link. A pointer, touch or
 * focus passing over rows warms only the issue and its recent comments.
 */
export function prefetchIssueDetailForNavigation(
  queryClient: QueryClient,
  issueRef: string,
  options?: { issue?: Issue | null; history?: boolean },
) {
  const fullHistory = queryClient.getQueryData(["issues", "history-expanded", issueRef]) === true
    || queryClient.getQueryData<InstanceExperimentalSettings>(queryKeys.instance.experimentalSettings)?.enableClassicTaskInterface === true;
  if (fullHistory) {
    return Promise.all([
      prefetchIssueDetail(queryClient, issueRef, options),
      prefetchIssueComments(queryClient, issueRef),
    ]);
  }
  if (isCompleteIssueSnapshot(options?.issue)) {
    seedIssueDetailCache(queryClient, options.issue, { issueRef });
  }
  // A task with none of its verified in-session chat history cached (including
  // keys restored from localStorage saved reads) warms it in one bootstrap
  // request; the core and recent-comments reads below share it. A task seen
  // earlier in this session refreshes and reconciles its cached reads one by one.
  const coldChat = !!options?.history && isColdIssueChat(queryClient, [
    issueRef,
    options?.issue?.id,
    options?.issue?.identifier,
  ]);
  const bootstrap = coldChat
    ? startIssueChatBootstrap(queryClient, options?.issue?.companyId, issueRef, [
        options?.issue?.id,
        options?.issue?.identifier,
      ])
    : null;
  const history = !!options?.history && !coldChat;
  return Promise.all([
    queryClient.prefetchQuery({
      ...getIssueCoreQueryOptions(queryClient, issueRef),
      staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    }),
    queryClient.prefetchQuery({
      ...getIssueRecentCommentsQueryOptions(queryClient, issueRef),
      staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    }).then(() => history
      // The chat also waits for the input facts of the comments it shows.
      ? prefetchIssueCommentInputFacts(queryClient, issueRef, ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS)
      : undefined),
    ...(bootstrap ? [bootstrap] : []),
    ...(history
      ? [prefetchIssueChatHistory(queryClient, issueRef, {
          issue: options.issue ?? getCachedIssueDetail(queryClient, issueRef),
          staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
        })]
      : []),
  ]);
}

const MAX_SETTLED_LEGACY_TRANSCRIPTS = 64;
const settledLegacyTranscriptsByClient = new WeakMap<
  QueryClient,
  Map<string, { entries: unknown[]; truncated: boolean }>
>();

function getSettledLegacyTranscriptStore(queryClient: QueryClient) {
  let store = settledLegacyTranscriptsByClient.get(queryClient);
  if (!store) {
    store = new Map();
    settledLegacyTranscriptsByClient.set(queryClient, store);
  }
  return store;
}

export interface SettledLegacyTranscriptRunDescriptor {
  id: string;
  status: string;
  runtimeMode?: string | null;
  logBytes?: number | null;
  lastOutputBytes?: number | null;
  hasStoredOutput?: boolean;
}

/**
 * Bounded per-QueryClient LRU cache for already-terminal legacy run log
 * transcripts so warm task reopen renders on frame 1 without flashing
 * TaskChatLoadingShell or re-fetching `/heartbeat-runs/:id/log`.
 *
 * Runs observed non-terminal during the current component mount stay owned by
 * `useLiveRunTranscripts` so their final terminal log read is never skipped,
 * and `censorUsernameInLogs` is part of the cache key so display-privacy
 * toggles never serve stale entries.
 */
export function useSettledLegacyRunTranscriptCache<TEntry>(options: {
  companyId: string | null | undefined;
  runs: readonly SettledLegacyTranscriptRunDescriptor[];
  compactHistory: boolean;
  isTerminalStatus: (status: string) => boolean;
  finishedAtByRunId: ReadonlyMap<string, { finishedAt?: string | Date | null }>;
}) {
  const { companyId, runs, compactHistory, isTerminalStatus, finishedAtByRunId } = options;
  const queryClient = useQueryClient();
  const censorUsernameInLogs =
    queryClient.getQueryData<InstanceGeneralSettings>(queryKeys.instance.generalSettings)
      ?.censorUsernameInLogs === true;
  const observedLiveRunIdsRef = useRef(new Set<string>());
  for (const run of runs) {
    if (!isTerminalStatus(run.status) || run.status === "scheduled_retry") {
      observedLiveRunIdsRef.current.add(run.id);
    }
  }

  const keyForRun = (run: SettledLegacyTranscriptRunDescriptor) => {
    const finishedAt = finishedAtByRunId.get(run.id)?.finishedAt ?? "";
    return [
      companyId ?? "",
      run.id,
      run.status,
      String(finishedAt),
      compactHistory ? "compact" : "full",
      run.logBytes ?? "",
      run.lastOutputBytes ?? "",
      Boolean(run.hasStoredOutput),
      censorUsernameInLogs ? "censored" : "raw",
    ].join("|");
  };

  const cachedByRunId = useMemo(() => {
    const hits = new Map<string, { entries: TEntry[]; truncated: boolean }>();
    if (!companyId) return hits;
    const store = getSettledLegacyTranscriptStore(queryClient);
    for (const run of runs) {
      if (run.runtimeMode === "native") continue;
      if (!isTerminalStatus(run.status) || run.status === "scheduled_retry") continue;
      if (observedLiveRunIdsRef.current.has(run.id)) continue;
      const key = keyForRun(run);
      const hit = store.get(key);
      if (hit) {
        // Refresh LRU position on read
        store.delete(key);
        store.set(key, hit);
        hits.set(run.id, { entries: hit.entries as TEntry[], truncated: hit.truncated });
      }
    }
    return hits;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [companyId, queryClient, runs, compactHistory, censorUsernameInLogs, finishedAtByRunId]);

  const recordHydrated = (params: {
    transcriptByRun: ReadonlyMap<string, TEntry[]>;
    hydratedLogRunIds: ReadonlySet<string> | undefined;
    truncatedRunIds: ReadonlySet<string> | undefined;
    logErrorsByRun: ReadonlyMap<string, unknown> | undefined;
  }) => {
    if (!companyId || !params.hydratedLogRunIds) return;
    const store = getSettledLegacyTranscriptStore(queryClient);
    for (const run of runs) {
      if (run.runtimeMode === "native") continue;
      if (!isTerminalStatus(run.status) || run.status === "scheduled_retry") continue;
      if (observedLiveRunIdsRef.current.has(run.id)) continue;
      if (cachedByRunId.has(run.id)) continue;
      if (!params.hydratedLogRunIds.has(run.id) || params.logErrorsByRun?.has(run.id)) continue;
      const key = keyForRun(run);
      store.delete(key);
      store.set(key, {
        entries: params.transcriptByRun.get(run.id) ?? [],
        truncated: Boolean(params.truncatedRunIds?.has(run.id)),
      });
      while (store.size > MAX_SETTLED_LEGACY_TRANSCRIPTS) {
        const oldestKey = store.keys().next().value;
        if (oldestKey === undefined) break;
        store.delete(oldestKey);
      }
    }
  };

  return {
    cachedByRunId,
    useRecordEffect: (params: Parameters<typeof recordHydrated>[0]) => {
      useEffect(() => {
        recordHydrated(params);
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [
        companyId,
        queryClient,
        runs,
        compactHistory,
        censorUsernameInLogs,
        finishedAtByRunId,
        params.transcriptByRun,
        params.hydratedLogRunIds,
        params.truncatedRunIds,
        params.logErrorsByRun,
      ]);
    },
  };
}
