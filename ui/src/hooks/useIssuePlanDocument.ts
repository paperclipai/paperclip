import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { isUuidLike, type Issue, type IssueDocument, type IssueDocumentSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import {
  collectKnownBootstrapAliases,
  resolveCanonicalIssueId,
} from "@/lib/issue-alias-cache";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

const PLAN_DOCUMENT_STALE_TIME_MS = 30_000;
const MAX_CACHED_ISSUE_ALIASES = 512;

const knownIssueAliasesByClient = new WeakMap<QueryClient, Map<string, string>>();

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

function hasFetchingIssueMetadata(queryClient: QueryClient, issueId: string): boolean {
  const isFetching = (key: readonly unknown[]) =>
    queryClient.getQueryState(key)?.fetchStatus === "fetching";

  for (const ref of collectIssueRefs(queryClient, issueId)) {
    if (
      isFetching(queryKeys.issues.detail(ref)) ||
      isFetching([...queryKeys.issues.detail(ref), "core"]) ||
      isFetching(queryKeys.issues.documents(ref)) ||
      isFetching([...queryKeys.issues.documents(ref), "list"])
    ) {
      return true;
    }
  }
  return false;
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
      const cached = queryClient.getQueryData<
        Pick<Issue, "documentSummaries" | "planDocument">
      >(detailKey);
      if (cached?.planDocument != null) return false;
      if (!Array.isArray(cached?.documentSummaries)) continue;
      if (cached.documentSummaries.some((doc) => doc.key === "plan")) return false;
      sawFreshAbsence = true;
    }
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
