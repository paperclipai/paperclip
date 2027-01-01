import { useEffect, useMemo, useRef } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { InstanceGeneralSettings, Issue, IssueComment } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { getIssueRecentCommentsQueryOptions } from "./issue-comment-window-query";
import {
  chatHistoryReadKeys,
  prefetchIssueChatHistory,
  prefetchIssueCommentInputFacts,
} from "./issue-chat-history-queries";
import { readFromIssueChatBootstrap, startIssueChatBootstrap } from "./issue-chat-bootstrap";
import { collectKnownBootstrapAliases, refKey } from "./issue-alias-cache";
import {
  awaitWithSignal,
  captureQuerySessionOwner,
  createAbortError,
  findFreshAliasQueryData,
  isAbortError,
  isQueryOwnerCurrent,
  queryOwnerScopeKey,
} from "./in-flight-query";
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

interface InFlightIssueDetailEntry {
  promise: Promise<Issue>;
  startedAt: number;
}

const inFlightIssueDetails = new WeakMap<QueryClient, Map<string, InFlightIssueDetailEntry>>();
const fetchedFullIssueDetails = new WeakSet<Issue>();

function getInFlightIssueDetailMap(queryClient: QueryClient) {
  let map = inFlightIssueDetails.get(queryClient);
  if (!map) {
    map = new Map();
    inFlightIssueDetails.set(queryClient, map);
  }
  return map;
}

function createDetachedSignal(): AbortSignal {
  return new AbortController().signal;
}

function isFreshCachedQuery(
  queryClient: QueryClient,
  key: readonly unknown[],
  staleTimeMs: number,
  now: number,
): boolean {
  const state = queryClient.getQueryState(key);
  return (
    state !== undefined &&
    state.data !== undefined &&
    !state.isInvalidated &&
    !isRestoredSavedRead(queryClient, key) &&
    now - state.dataUpdatedAt < staleTimeMs
  );
}

function findInFlightIssueDetail(
  queryClient: QueryClient,
  issueRef: string,
): InFlightIssueDetailEntry | undefined {
  const map = inFlightIssueDetails.get(queryClient);
  if (!map || map.size === 0) return undefined;
  const scope = queryOwnerScopeKey(queryClient);
  const aliases = collectKnownBootstrapAliases(queryClient, issueRef, []);
  for (const alias of aliases) {
    const existing = map.get(`${scope}:${refKey(alias)}`);
    if (existing) return existing;
  }
  return undefined;
}

function findFreshFullIssueDetail(
  queryClient: QueryClient,
  issueRef: string,
  coreKey: readonly unknown[],
  now: number,
): { issue: Issue; updatedAt: number } | undefined {
  const coreState = queryClient.getQueryState<Issue>(coreKey);
  const coreHasLiveSnapshot =
    coreState?.data !== undefined && !isRestoredSavedRead(queryClient, coreKey);
  const coreUpdatedAt = coreHasLiveSnapshot ? coreState.dataUpdatedAt : 0;
  const coreInvalidated = Boolean(coreState?.isInvalidated);
  const aliases = collectKnownBootstrapAliases(queryClient, issueRef, []);
  for (const alias of aliases) {
    const detailKey = queryKeys.issues.detail(alias);
    const detailState = queryClient.getQueryState<Issue>(detailKey);
    if (
      !detailState ||
      !isCompleteIssueSnapshot(detailState.data) ||
      !fetchedFullIssueDetails.has(detailState.data) ||
      detailState.isInvalidated ||
      isRestoredSavedRead(queryClient, detailKey) ||
      now - detailState.dataUpdatedAt >= ISSUE_DETAIL_STALE_TIME_MS
    ) {
      continue;
    }
    if (coreInvalidated && detailState.dataUpdatedAt <= coreUpdatedAt) continue;
    if (coreHasLiveSnapshot && detailState.dataUpdatedAt < coreUpdatedAt) continue;
    return { issue: detailState.data, updatedAt: detailState.dataUpdatedAt };
  }
  return undefined;
}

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

export function invalidateIssueDetails(queryClient: QueryClient, issueId: string): Promise<void> {
  const [scope, detail] = queryKeys.issues.detail(issueId);
  return queryClient.invalidateQueries({
    predicate: ({ queryKey, state }) =>
      queryKey[0] === scope
      && queryKey[1] === detail
      && (queryKey[2] === issueId || (state.data as Partial<Issue> | undefined)?.id === issueId),
  });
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

  const [root, section] = ISSUE_DETAIL_QUERY_PREFIX;
  for (const { queryKey, state } of queryClient.getQueryCache().getAll()) {
    // Core reads share invalidation/mutation updates with detail, but cannot
    // stand in for its related data or suppress the enrichment request.
    if (queryKey[0] !== root || queryKey[1] !== section || queryKey.length !== 3) continue;
    const cached = state.data as Issue | undefined;
    if (isCompleteIssueSnapshot(cached) && matchesIssueRef(cached, refs)) return cached;
  }
  return undefined;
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
  const canSeedCore = (key: readonly unknown[]) => {
    const state = queryClient.getQueryState(key);
    if (!state || state.data === undefined || isRestoredSavedRead(queryClient, key)) return true;
    if (state.isInvalidated || state.fetchStatus === "fetching") return false;
    if (requestedAt !== undefined) return state.dataUpdatedAt < requestedAt;
    return false;
  };
  for (const ref of getIssueDetailCacheRefs(issue)) {
    const key = [...queryKeys.issues.detail(ref), "core"];
    if (canSeedCore(key)) {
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
      const owner = captureQuerySessionOwner(queryClient);
      const key = [...queryKeys.issues.detail(issueRef), "core"];
      const freshDetail = findFreshFullIssueDetail(queryClient, issueRef, key, requestedAt);
      if (freshDetail) {
        seedIssueDetailProjections(queryClient, freshDetail.issue, issueRef, freshDetail.updatedAt);
        return freshDetail.issue;
      }
      let coreState = queryClient.getQueryState<Issue>(key);
      let coreHasLiveSnapshot =
        coreState?.data !== undefined && !isRestoredSavedRead(queryClient, key);
      const coreUpdatedAt = coreHasLiveSnapshot ? coreState!.dataUpdatedAt : 0;
      const inFlightDetail = findInFlightIssueDetail(queryClient, issueRef);
      if (
        inFlightDetail &&
        (!coreState?.isInvalidated || inFlightDetail.startedAt > coreUpdatedAt) &&
        (!coreHasLiveSnapshot || inFlightDetail.startedAt >= coreUpdatedAt)
      ) {
        try {
          const detail = await awaitWithSignal(inFlightDetail.promise, signal);
          if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
          coreState = queryClient.getQueryState<Issue>(key);
          coreHasLiveSnapshot =
            coreState?.data !== undefined && !isRestoredSavedRead(queryClient, key);
          const detailStillCurrent =
            !coreState?.isInvalidated &&
            (!coreHasLiveSnapshot || inFlightDetail.startedAt >= coreState!.dataUpdatedAt);
          if (detailStillCurrent) {
            seedIssueDetailProjections(queryClient, detail, issueRef, inFlightDetail.startedAt);
            return detail;
          }
        } catch (error) {
          if (signal.aborted || !isAbortError(error) || !isQueryOwnerCurrent(queryClient, owner)) throw error;
          coreState = queryClient.getQueryState<Issue>(key);
          coreHasLiveSnapshot =
            coreState?.data !== undefined && !isRestoredSavedRead(queryClient, key);
        }
      }
      if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
      if (!coreState?.isInvalidated && !coreHasLiveSnapshot) {
        const freshAliasCore = findFreshAliasQueryData<Issue>(
          queryClient,
          issueRef,
          (ref) => [...queryKeys.issues.detail(ref), "core"],
          ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
          requestedAt,
        );
        if (freshAliasCore) {
          if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
          seedIssueDetailProjections(queryClient, freshAliasCore, issueRef, requestedAt);
          return freshAliasCore;
        }
      }
      const read = () => issuesApi.getCore(issueRef, { signal });
      const issue = await readFromIssueChatBootstrap(
        queryClient,
        key,
        issueRef,
        (item) => item.issue,
        read,
      );
      if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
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
  const owner = captureQuerySessionOwner(queryClient);
  const existing = findInFlightIssueDetail(queryClient, issueRef);
  if (existing) {
    try {
      const resolved = await awaitWithSignal(existing.promise, options?.signal);
      if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
      return resolved;
    } catch (error) {
      if (options?.signal?.aborted || !isAbortError(error) || !isQueryOwnerCurrent(queryClient, owner)) throw error;
    }
  }
  if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
  const requestedAt = Date.now();
  const scope = queryOwnerScopeKey(queryClient);
  const inFlightMap = getInFlightIssueDetailMap(queryClient);
  const trackingKeys = [
    ...new Set(collectKnownBootstrapAliases(queryClient, issueRef, []).map((alias) => `${scope}:${refKey(alias)}`)),
  ];
  const request = (async () => {
    const issue = options ? await issuesApi.get(issueRef, options) : await issuesApi.get(issueRef);
    if (!isQueryOwnerCurrent(queryClient, owner)) throw createAbortError();
    seedIssueDetailProjections(queryClient, issue, issueRef, requestedAt);
    const seeded = seedIssueDetailCache(queryClient, issue, { issueRef });
    fetchedFullIssueDetails.add(seeded);
    for (const ref of collectIssueRefs(issueRef, issue)) {
      const stored = queryClient.getQueryData<Issue>(queryKeys.issues.detail(ref));
      if (stored) fetchedFullIssueDetails.add(stored);
    }
    return seeded;
  })().finally(() => {
    for (const key of trackingKeys) {
      if (inFlightMap.get(key)?.promise === request) inFlightMap.delete(key);
    }
  });
  const entry: InFlightIssueDetailEntry = { promise: request, startedAt: requestedAt };
  for (const key of trackingKeys) {
    inFlightMap.set(key, entry);
  }
  return request;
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
 * True unless all five required chat-history reads hold verified in-session
 * data under at least one of `refs` (entries restored from localStorage count
 * as unverified). A partially cached task (for example after classic-history
 * mode) still uses `chat-bootstrap` to fill its missing keys in one round-trip,
 * while a fully warm-but-stale revisit refreshes only its stale per-task reads.
 */
export function isColdIssueChat(
  queryClient: QueryClient,
  refs: readonly (string | null | undefined)[],
): boolean {
  const validRefs = refs.filter((ref): ref is string => Boolean(ref));
  if (validRefs.length === 0) return false;
  const isVerifiedInSession = (key: readonly unknown[]) =>
    queryClient.getQueryData(key) !== undefined && !isRestoredSavedRead(queryClient, key);
  return !validRefs.some((ref) => chatHistoryReadKeys(ref).every(isVerifiedInSession));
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
  const fullHistory = queryClient.getQueryData(["issues", "history-expanded", issueRef]) === true;
  if (fullHistory) {
    return Promise.all([
      prefetchIssueDetail(queryClient, issueRef, options),
      prefetchIssueComments(queryClient, issueRef),
    ]);
  }
  if (isCompleteIssueSnapshot(options?.issue)) {
    seedIssueDetailCache(queryClient, options.issue, { issueRef });
  }
  // A task missing any verified in-session chat history read (including keys
  // restored from localStorage saved reads) warms it in one bootstrap request;
  // the core and recent-comments reads below share it. A task with all five
  // history reads already cached in-session refreshes and reconciles them one by one.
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
  const now = Date.now();
  const aliases = collectIssueRefs(issueRef, options?.issue);
  const targetCoreKey = [...queryKeys.issues.detail(issueRef), "core"] as const;
  const targetCoreState = queryClient.getQueryState<Issue>(targetCoreKey);
  if (
    !targetCoreState?.isInvalidated &&
    (targetCoreState?.data === undefined || isRestoredSavedRead(queryClient, targetCoreKey))
  ) {
    for (const alias of aliases) {
      if (refKey(alias) === refKey(issueRef)) continue;
      const aliasCoreKey = [...queryKeys.issues.detail(alias), "core"] as const;
      if (isFreshCachedQuery(queryClient, aliasCoreKey, ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS, now)) {
        const aliasState = queryClient.getQueryState<Issue>(aliasCoreKey);
        if (aliasState?.data !== undefined) {
          queryClient.setQueryData(targetCoreKey, aliasState.data, { updatedAt: aliasState.dataUpdatedAt });
          break;
        }
      }
    }
  }
  const targetRecentKey = [...queryKeys.issues.comments(issueRef), "recent"] as const;
  const targetRecentState = queryClient.getQueryState(targetRecentKey);
  if (
    !targetRecentState?.isInvalidated &&
    (targetRecentState?.data === undefined || isRestoredSavedRead(queryClient, targetRecentKey))
  ) {
    for (const alias of aliases) {
      if (refKey(alias) === refKey(issueRef)) continue;
      const aliasRecentKey = [...queryKeys.issues.comments(alias), "recent"] as const;
      if (isFreshCachedQuery(queryClient, aliasRecentKey, ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS, now)) {
        const aliasState = queryClient.getQueryState(aliasRecentKey);
        if (aliasState?.data !== undefined) {
          queryClient.setQueryData(targetRecentKey, aliasState.data, { updatedAt: aliasState.dataUpdatedAt });
          break;
        }
      }
    }
  }
  const prefetchOwner = captureQuerySessionOwner(queryClient);
  const coreOptions = getIssueCoreQueryOptions(queryClient, issueRef);
  const recentCommentsOptions = getIssueRecentCommentsQueryOptions(queryClient, issueRef);
  return Promise.all([
    queryClient.prefetchQuery({
      queryKey: coreOptions.queryKey,
      queryFn: async () => {
        const result = await coreOptions.queryFn({ signal: createDetachedSignal() });
        if (!isQueryOwnerCurrent(queryClient, prefetchOwner)) throw createAbortError();
        return result;
      },
      staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    }),
    queryClient.prefetchQuery({
      queryKey: recentCommentsOptions.queryKey,
      queryFn: async () => {
        const requestedAt = Date.now();
        const result = await recentCommentsOptions.queryFn({ signal: createDetachedSignal() });
        if (!isQueryOwnerCurrent(queryClient, prefetchOwner)) throw createAbortError();
        if (options?.issue) {
          for (const alias of getIssueDetailCacheRefs(options.issue)) {
            if (refKey(alias) === refKey(issueRef)) continue;
            const aliasKey = [...queryKeys.issues.comments(alias), "recent"] as const;
            const aliasState = queryClient.getQueryState(aliasKey);
            if (
              !aliasState?.isInvalidated &&
              (aliasState?.data === undefined || isRestoredSavedRead(queryClient, aliasKey))
            ) {
              queryClient.setQueryData(aliasKey, result, { updatedAt: requestedAt });
            }
          }
        }
        return result;
      },
      staleTime: ISSUE_COMMENTS_PREFETCH_STALE_TIME_MS,
    }).then(() => history && isQueryOwnerCurrent(queryClient, prefetchOwner)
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
