import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type Query, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { isUuidLike, type Issue, type IssueDocument, type IssueDocumentSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import {
  collectKnownBootstrapAliases,
  refKey,
  resolveCanonicalIssueId,
} from "@/lib/issue-alias-cache";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

const PLAN_DOCUMENT_STALE_TIME_MS = 30_000;
const MAX_CACHED_ISSUE_ALIASES = 512;

const knownIssueAliasesByClient = new WeakMap<QueryClient, Map<string, string>>();

type AgentChatIndexState = {
  byRef: Map<string, Map<string, Query>>;
  queryRefs: Map<string, Set<string>>;
};

const agentChatIndexes = new WeakMap<QueryClient, AgentChatIndexState>();

function isAgentChatKey(queryKey: QueryKey): boolean {
  return queryKey.length >= 1 && queryKey[0] === "agent-chat";
}

function removeAgentChatQuery(state: AgentChatIndexState, queryHash: string): void {
  const ownedRefs = state.queryRefs.get(queryHash);
  if (!ownedRefs) return;
  state.queryRefs.delete(queryHash);
  for (const normalizedKey of ownedRefs) {
    const queries = state.byRef.get(normalizedKey);
    if (!queries) continue;
    queries.delete(queryHash);
    if (queries.size === 0) state.byRef.delete(normalizedKey);
  }
}

function indexAgentChatQuery(state: AgentChatIndexState, query: Query): void {
  if (!isAgentChatKey(query.queryKey)) return;
  removeAgentChatQuery(state, query.queryHash);
  const parsed = readIssueRefs(query.state.data);
  if (!parsed) return;
  const ownedRefs = new Set<string>();
  for (const rawRef of [parsed.id, parsed.identifier]) {
    if (!rawRef) continue;
    const normalized = refKey(rawRef);
    ownedRefs.add(normalized);
    let queries = state.byRef.get(normalized);
    if (!queries) {
      queries = new Map();
      state.byRef.set(normalized, queries);
    }
    queries.set(query.queryHash, query);
  }
  if (ownedRefs.size > 0) state.queryRefs.set(query.queryHash, ownedRefs);
}

function getAgentChatIndex(queryClient: QueryClient): AgentChatIndexState {
  const existing = agentChatIndexes.get(queryClient);
  if (existing) return existing;

  const state: AgentChatIndexState = {
    byRef: new Map(),
    queryRefs: new Map(),
  };
  agentChatIndexes.set(queryClient, state);

  const cache = queryClient.getQueryCache();
  for (const query of cache.getAll()) {
    indexAgentChatQuery(state, query);
  }

  cache.subscribe((event) => {
    if (event.type === "removed") {
      removeAgentChatQuery(state, event.query.queryHash);
      return;
    }
    if (event.type === "added" || event.type === "updated") {
      indexAgentChatQuery(state, event.query);
    }
  });

  return state;
}

function getAgentChatQueriesForRefs(queryClient: QueryClient, refs: Iterable<string>): Query[] {
  const index = getAgentChatIndex(queryClient);
  const matched = new Map<string, Query>();
  for (const ref of refs) {
    const queries = index.byRef.get(refKey(ref));
    if (!queries) continue;
    for (const [hash, query] of queries) matched.set(hash, query);
  }
  return Array.from(matched.values());
}

function getAliasMap(queryClient: QueryClient): Map<string, string> {
  let map = knownIssueAliasesByClient.get(queryClient);
  if (!map) {
    map = new Map();
    knownIssueAliasesByClient.set(queryClient, map);
  }
  return map;
}

function recordIssueAlias(queryClient: QueryClient, id?: string, identifier?: string) {
  if (!id || !identifier || id === identifier) return;
  const map = getAliasMap(queryClient);
  map.delete(id);
  map.set(id, identifier);
  map.delete(identifier);
  map.set(identifier, id);
  while (map.size > MAX_CACHED_ISSUE_ALIASES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function readIssueRefs(value: unknown): { id?: string; identifier?: string } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const id = typeof record.id === "string" && record.id ? record.id : undefined;
  const identifier = typeof record.identifier === "string" && record.identifier ? record.identifier : undefined;
  return id || identifier ? { id, identifier } : null;
}

/**
 * Resolve `issueId` to its canonical UUID when known in cache (`issues.detail`,
 * `agent-chat`, or `agent-chats`) while avoiding any cache scan when a direct
 * `issues.detail` entry is already cached or in flight.
 */
function resolvePlanIssueId(
  queryClient: QueryClient,
  issueId: string | null | undefined,
): string | null {
  if (!issueId) return null;
  const trimmed = issueId.trim();
  if (!trimmed) return null;
  if (isUuidLike(trimmed) || trimmed.startsWith("chat:")) return trimmed;

  const cachedAlias = knownIssueAliasesByClient.get(queryClient)?.get(trimmed);
  if (cachedAlias && isUuidLike(cachedAlias)) return cachedAlias;

  let hasDirectInFlight = false;
  for (const key of [
    queryKeys.issues.detail(trimmed),
    [...queryKeys.issues.detail(trimmed), "core"],
  ]) {
    const state = queryClient.getQueryState(key);
    if (!state) continue;
    const parsed = readIssueRefs(state.data);
    if (parsed?.id && isUuidLike(parsed.id)) {
      recordIssueAlias(queryClient, parsed.id, parsed.identifier);
      return parsed.id;
    }
    if (state.fetchStatus === "fetching") hasDirectInFlight = true;
  }
  if (hasDirectInFlight) return trimmed;

  const resolved = resolveCanonicalIssueId(queryClient, trimmed);
  if (resolved && resolved !== trimmed) {
    recordIssueAlias(queryClient, resolved, trimmed);
  }
  return resolved;
}

/**
 * Collect the issue's known refs (id and identifier). Direct O(1) cache key
 * and per-client alias lookups run first so hot renders and cache notifications
 * with many cached issues never repeat full-cache scans. When a caller passes a
 * UUID while detail is cached only under the issue identifier (or via
 * `agent-chat` / `agent-chats`), the shared O(1) alias index resolves the pair.
 */
function collectIssueRefs(queryClient: QueryClient, issueId: string): Set<string> {
  const refs = new Set<string>([issueId]);
  const cachedAlias = knownIssueAliasesByClient.get(queryClient)?.get(issueId);
  if (cachedAlias) refs.add(cachedAlias);

  let hasDirectMatch = Boolean(cachedAlias);
  for (const ref of Array.from(refs)) {
    for (const key of [
      queryKeys.issues.detail(ref),
      [...queryKeys.issues.detail(ref), "core"],
    ]) {
      const state = queryClient.getQueryState(key);
      if (!state) continue;
      if (state.fetchStatus === "fetching") hasDirectMatch = true;
      const parsed = readIssueRefs(state.data);
      if (!parsed) continue;
      if (parsed.id) {
        refs.add(parsed.id);
        hasDirectMatch = true;
      }
      if (parsed.identifier) {
        refs.add(parsed.identifier);
        hasDirectMatch = true;
      }
      recordIssueAlias(queryClient, parsed.id, parsed.identifier);
    }
  }
  if (!hasDirectMatch) {
    const aliases = collectKnownBootstrapAliases(queryClient, issueId, []);
    for (const alias of aliases) {
      refs.add(alias);
      if (alias !== issueId) recordIssueAlias(queryClient, issueId, alias);
    }
  }
  return refs;
}

function isFreshLiveQuery(queryClient: QueryClient, key: readonly unknown[], now: number): boolean {
  const state = queryClient.getQueryState(key);
  return Boolean(
    state &&
    state.data !== undefined &&
    !state.isInvalidated &&
    !isRestoredSavedRead(queryClient, key) &&
    now - state.dataUpdatedAt < PLAN_DOCUMENT_STALE_TIME_MS,
  );
}

function hasFreshDirectPlanMetadata(queryClient: QueryClient, refs: Iterable<string>, now: number): boolean {
  for (const ref of refs) {
    for (const docsKey of [
      queryKeys.issues.documents(ref),
      [...queryKeys.issues.documents(ref), "list"],
    ]) {
      if (!isFreshLiveQuery(queryClient, docsKey, now)) continue;
      const docs = queryClient.getQueryData<readonly Pick<IssueDocumentSummary, "key">[]>(docsKey);
      if (Array.isArray(docs)) return true;
    }
    for (const detailKey of [
      queryKeys.issues.detail(ref),
      [...queryKeys.issues.detail(ref), "core"],
    ]) {
      if (!isFreshLiveQuery(queryClient, detailKey, now)) continue;
      const status = checkCachedIssuePlanAbsence(
        queryClient.getQueryData<Pick<Issue, "documentSummaries" | "planDocument">>(detailKey),
        false,
      );
      if (status !== "unknown") return true;
    }
  }
  return false;
}

function hasFetchingIssueMetadata(queryClient: QueryClient, issueId: string): boolean {
  const isFetching = (key: readonly unknown[]) =>
    queryClient.getQueryState(key)?.fetchStatus === "fetching";

  const refs = collectIssueRefs(queryClient, issueId);
  for (const ref of refs) {
    if (
      isFetching(queryKeys.issues.detail(ref)) ||
      isFetching([...queryKeys.issues.detail(ref), "core"]) ||
      isFetching(queryKeys.issues.documents(ref)) ||
      isFetching([...queryKeys.issues.documents(ref), "list"])
    ) {
      return true;
    }
  }

  // If a fresh direct detail/documents entry already answers plan presence or
  // absence, avoid lazily scanning the full query cache for agent-chat entries.
  // When direct detail is absent, stale, or lacks plan metadata (e.g. a list
  // snapshot), always inspect matching agent-chat queries.
  if (!hasFreshDirectPlanMetadata(queryClient, refs, Date.now())) {
    for (const query of getAgentChatQueriesForRefs(queryClient, refs)) {
      if (query.state.fetchStatus === "fetching") return true;
    }
  }
  return false;
}

function checkCachedIssuePlanAbsence(
  cached: Pick<Issue, "documentSummaries" | "planDocument"> | undefined,
  allowNullPlanDocument: boolean,
): "has_plan" | "known_absent" | "unknown" {
  if (!cached) return "unknown";
  if (cached.planDocument != null) return "has_plan";
  if (Array.isArray(cached.documentSummaries)) {
    return cached.documentSummaries.some((doc) => doc.key === "plan") ? "has_plan" : "known_absent";
  }
  if (allowNullPlanDocument && cached.planDocument === null) return "known_absent";
  return "unknown";
}

/**
 * True when a fresh, non-invalidated live query for this issue already proves
 * no `"plan"` document exists, so a cold first read does not need a 404 round
 * trip to `GET /issues/:id/documents/plan`. Explicit invalidations (such as
 * live document events) and stale revalidations always hit the server.
 */
function hasLiveKnownMissingPlan(
  queryClient: QueryClient,
  issueId: string,
  planKey: readonly unknown[],
): boolean {
  const planState = queryClient.getQueryState(planKey);
  if (planState?.isInvalidated) return false;
  if (planState?.data !== undefined && !isRestoredSavedRead(queryClient, planKey)) return false;

  const now = Date.now();
  let sawFreshAbsence = false;
  const refs = collectIssueRefs(queryClient, issueId);

  for (const ref of refs) {
    for (const docsKey of [
      queryKeys.issues.documents(ref),
      [...queryKeys.issues.documents(ref), "list"],
    ]) {
      if (!isFreshLiveQuery(queryClient, docsKey, now)) continue;
      const docs = queryClient.getQueryData<readonly Pick<IssueDocumentSummary, "key">[]>(docsKey);
      if (!Array.isArray(docs)) continue;
      if (docs.some((doc) => doc.key === "plan")) return false;
      sawFreshAbsence = true;
    }

    for (const detailKey of [
      queryKeys.issues.detail(ref),
      [...queryKeys.issues.detail(ref), "core"],
    ]) {
      if (!isFreshLiveQuery(queryClient, detailKey, now)) continue;
      const status = checkCachedIssuePlanAbsence(
        queryClient.getQueryData<Pick<Issue, "documentSummaries" | "planDocument">>(detailKey),
        false,
      );
      if (status === "has_plan") return false;
      if (status === "known_absent") sawFreshAbsence = true;
    }
  }

  if (sawFreshAbsence) return true;

  for (const query of getAgentChatQueriesForRefs(queryClient, refs)) {
    if (!isFreshLiveQuery(queryClient, query.queryKey, now)) continue;
    const status = checkCachedIssuePlanAbsence(
      query.state.data as Pick<Issue, "documentSummaries" | "planDocument"> | undefined,
      true,
    );
    if (status === "has_plan") return false;
    if (status === "known_absent") sawFreshAbsence = true;
  }

  return sawFreshAbsence;
}

/**
 * The issue's `plan` document, or null when none exists (a 404 is the normal
 * "no plan yet" answer, not an error). Shared by the redesigned thread (its
 * "Plan updated" marker) and the properties pane's Plan tab, so both consume
 * one cached fetch. Keyed under queryKeys.issues.documents so document-scope
 * invalidations refresh it. A first read while the task's chat bootstrap is
 * loading uses the plan projection of its task instead of another request.
 */
export function useIssuePlanDocument(issueId: string | null | undefined) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolvePlanIssueId(queryClient, issueId);
  const queryKey = [...queryKeys.issues.documents(canonicalIssueId ?? ""), "plan"];
  const baseEnabled = Boolean(canonicalIssueId) && !canonicalIssueId?.startsWith("chat:");
  const planState = baseEnabled ? queryClient.getQueryState(queryKey) : undefined;
  const shouldDeferWhileMetadataFetching =
    baseEnabled &&
    !planState?.isInvalidated &&
    (planState?.data === undefined || isRestoredSavedRead(queryClient, queryKey));

  const subscribe = useCallback(
    (onStoreChange: () => void) => {
      if (!shouldDeferWhileMetadataFetching) return () => {};
      return queryClient.getQueryCache().subscribe(onStoreChange);
    },
    [queryClient, shouldDeferWhileMetadataFetching],
  );
  const isWaitingForMetadata = useSyncExternalStore(
    subscribe,
    () =>
      shouldDeferWhileMetadataFetching && canonicalIssueId
        ? hasFetchingIssueMetadata(queryClient, canonicalIssueId)
        : false,
    () => false,
  );

  const result = useQuery<IssueDocument | null>({
    queryKey,
    enabled: baseEnabled && !isWaitingForMetadata,
    staleTime: PLAN_DOCUMENT_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) =>
      readFromIssueChatBootstrap(
        queryClient,
        queryKey,
        canonicalIssueId!,
        (item) => {
          if (item.issue.planDocument !== undefined) return item.issue.planDocument;
          if (
            Array.isArray(item.issue.documentSummaries) &&
            !item.issue.documentSummaries.some((doc) => doc.key === "plan")
          ) {
            return null;
          }
          return undefined;
        },
        async () => {
          if (hasLiveKnownMissingPlan(queryClient, canonicalIssueId!, queryKey)) return null;
          try {
            return await issuesApi.getDocument(canonicalIssueId!, "plan");
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
          }
        },
        { signal },
      ),
  });

  if (isWaitingForMetadata && result.data === undefined) {
    return {
      ...result,
      isLoading: true,
      isFetching: true,
    } as typeof result;
  }

  return result;
}
