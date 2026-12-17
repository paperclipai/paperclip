import { useCallback, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Issue, IssueDocument, IssueDocumentSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

const PLAN_DOCUMENT_STALE_TIME_MS = 30_000;

/**
 * Collect the issue's known refs (id and identifier). Direct O(1) cache key
 * lookups run first so hot renders with many cached issues never scan the
 * query cache; when the caller passes a UUID while detail is cached only under
 * the issue identifier (or vice versa), fall back to matching cached
 * `["issues", "detail"]` entries so UUID <-> identifier aliases stay in sync.
 */
function collectIssueRefs(queryClient: QueryClient, issueId: string): Set<string> {
  const refs = new Set<string>([issueId]);
  let hasDirectMatch = false;
  for (const key of [
    queryKeys.issues.detail(issueId),
    [...queryKeys.issues.detail(issueId), "core"],
  ]) {
    const state = queryClient.getQueryState<Pick<Issue, "id" | "identifier">>(key);
    if (!state) continue;
    if (state.fetchStatus === "fetching") hasDirectMatch = true;
    const data = state.data;
    if (typeof data?.id === "string" && data.id) {
      refs.add(data.id);
      hasDirectMatch = true;
    }
    if (typeof data?.identifier === "string" && data.identifier) {
      refs.add(data.identifier);
      hasDirectMatch = true;
    }
  }
  if (!hasDirectMatch) {
    for (const query of queryClient.getQueryCache().findAll({ queryKey: ["issues", "detail"] })) {
      const data = query.state.data as Pick<Issue, "id" | "identifier"> | undefined;
      if (!data || (data.id !== issueId && data.identifier !== issueId)) continue;
      if (typeof data.id === "string" && data.id) refs.add(data.id);
      if (typeof data.identifier === "string" && data.identifier) refs.add(data.identifier);
    }
  }
  return refs;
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
  const isFreshLiveRead = (key: readonly unknown[]) => {
    const state = queryClient.getQueryState(key);
    return Boolean(
      state &&
      state.data !== undefined &&
      !state.isInvalidated &&
      !isRestoredSavedRead(queryClient, key) &&
      now - state.dataUpdatedAt < PLAN_DOCUMENT_STALE_TIME_MS,
    );
  };

  let sawFreshAbsence = false;
  const refs = collectIssueRefs(queryClient, issueId);

  for (const ref of refs) {
    for (const docsKey of [
      queryKeys.issues.documents(ref),
      [...queryKeys.issues.documents(ref), "list"],
    ]) {
      if (!isFreshLiveRead(docsKey)) continue;
      const docs = queryClient.getQueryData<readonly Pick<IssueDocumentSummary, "key">[]>(docsKey);
      if (!Array.isArray(docs)) continue;
      if (docs.some((doc) => doc.key === "plan")) return false;
      sawFreshAbsence = true;
    }

    for (const detailKey of [
      queryKeys.issues.detail(ref),
      [...queryKeys.issues.detail(ref), "core"],
    ]) {
      if (!isFreshLiveRead(detailKey)) continue;
      const cached = queryClient.getQueryData<
        Pick<Issue, "documentSummaries" | "legacyPlanDocument" | "planDocument">
      >(detailKey);
      if (cached?.planDocument != null || cached?.legacyPlanDocument != null) return false;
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
  const queryKey = [...queryKeys.issues.documents(issueId ?? ""), "plan"];
  const baseEnabled = Boolean(issueId) && !issueId?.startsWith("chat:");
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
    () => (shouldDeferWhileMetadataFetching && issueId ? hasFetchingIssueMetadata(queryClient, issueId) : false),
    () => false,
  );

  const result = useQuery<IssueDocument | null>({
    queryKey,
    enabled: baseEnabled && !isWaitingForMetadata,
    staleTime: PLAN_DOCUMENT_STALE_TIME_MS,
    queryFn: () =>
      readFromIssueChatBootstrap(
        queryClient,
        queryKey,
        issueId!,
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
          if (hasLiveKnownMissingPlan(queryClient, issueId!, queryKey)) return null;
          try {
            return await issuesApi.getDocument(issueId!, "plan");
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
          }
        },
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
