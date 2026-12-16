import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Issue, IssueDocument, IssueDocumentSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";

const PLAN_DOCUMENT_STALE_TIME_MS = 30_000;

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

  for (const docsKey of [
    queryKeys.issues.documents(issueId),
    [...queryKeys.issues.documents(issueId), "list"],
  ]) {
    if (!isFreshLiveRead(docsKey)) continue;
    const docs = queryClient.getQueryData<readonly Pick<IssueDocumentSummary, "key">[]>(docsKey);
    if (!Array.isArray(docs)) continue;
    if (docs.some((doc) => doc.key === "plan")) return false;
    sawFreshAbsence = true;
  }

  for (const detailKey of [
    queryKeys.issues.detail(issueId),
    [...queryKeys.issues.detail(issueId), "core"],
  ]) {
    if (!isFreshLiveRead(detailKey)) continue;
    const cached = queryClient.getQueryData<Pick<Issue, "documentSummaries">>(detailKey);
    if (!Array.isArray(cached?.documentSummaries)) continue;
    if (cached.documentSummaries.some((doc) => doc.key === "plan")) return false;
    sawFreshAbsence = true;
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
  return useQuery<IssueDocument | null>({
    queryKey,
    enabled: Boolean(issueId) && !issueId?.startsWith("chat:"),
    staleTime: PLAN_DOCUMENT_STALE_TIME_MS,
    queryFn: () => readFromIssueChatBootstrap(queryClient, queryKey, issueId!, (item) => item.issue.planDocument, async () => {
      if (hasLiveKnownMissingPlan(queryClient, issueId!, queryKey)) return null;
      try {
        return await issuesApi.getDocument(issueId!, "plan");
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    }),
  });
}
