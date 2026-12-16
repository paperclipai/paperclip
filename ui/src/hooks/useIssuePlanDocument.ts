import { useIsFetching, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Issue, IssueDocument, IssueDocumentSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

const PLAN_DOCUMENT_STALE_TIME_MS = 30_000;

function collectIssueRefs(queryClient: QueryClient, issueId: string): Set<string> {
  const refs = new Set<string>([issueId]);
  const detailQueries = queryClient.getQueryCache().findAll({ queryKey: ["issues", "detail"] });
  for (const query of detailQueries) {
    const key = query.queryKey;
    if (key.length !== 3 && !(key.length === 4 && key[3] === "core")) continue;
    const keyRef = typeof key[2] === "string" ? key[2] : null;
    const data = query.state.data as Pick<Issue, "id" | "identifier"> | undefined;
    const matches =
      keyRef === issueId ||
      data?.id === issueId ||
      (typeof data?.identifier === "string" && data.identifier === issueId);
    if (!matches) continue;
    if (keyRef) refs.add(keyRef);
    if (typeof data?.id === "string" && data.id) refs.add(data.id);
    if (typeof data?.identifier === "string" && data.identifier) refs.add(data.identifier);
  }
  return refs;
}

function isIssueMetadataQuery(queryKey: readonly unknown[], refs: ReadonlySet<string>): boolean {
  if (queryKey[0] !== "issues" || typeof queryKey[2] !== "string" || !refs.has(queryKey[2])) {
    return false;
  }
  if (queryKey[1] === "detail") {
    return queryKey.length === 3 || (queryKey.length === 4 && queryKey[3] === "core");
  }
  if (queryKey[1] === "documents") {
    return queryKey.length === 3 || (queryKey.length === 4 && queryKey[3] === "list");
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
      const cached = queryClient.getQueryData<Pick<Issue, "documentSummaries">>(detailKey);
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

  const fetchingMetadataCount = useIsFetching({
    predicate: (query) => {
      if (!shouldDeferWhileMetadataFetching || !issueId) return false;
      const key = query.queryKey;
      if (key[0] !== "issues" || (key[1] !== "detail" && key[1] !== "documents")) {
        return false;
      }
      return isIssueMetadataQuery(key, collectIssueRefs(queryClient, issueId));
    },
  });

  return useQuery<IssueDocument | null>({
    queryKey,
    enabled: baseEnabled && fetchingMetadataCount === 0,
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
}
