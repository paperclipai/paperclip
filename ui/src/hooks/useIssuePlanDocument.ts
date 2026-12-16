import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { IssueDocument, IssueDocumentSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { issuesApi } from "@/api/issues";
import { readFromIssueChatBootstrap } from "@/lib/issue-chat-bootstrap";
import { queryKeys } from "@/lib/queryKeys";

const PLAN_DOCUMENT_STALE_TIME_MS = 30_000;

export interface UseIssuePlanDocumentOptions {
  enabled?: boolean;
  /**
   * When document summaries are already loaded (for example from issue detail
   * or chat bootstrap), skip the fallback `GET /issues/:id/documents/plan` 404
   * whenever no `"plan"` summary is present. Live document events invalidate
   * issue detail so creating a plan later re-enables the query automatically.
   */
  documentSummaries?: readonly Pick<IssueDocumentSummary, "key">[] | null;
}

/**
 * The issue's `plan` document, or null when none exists (a 404 is the normal
 * "no plan yet" answer, not an error). Shared by the redesigned thread (its
 * "Plan updated" marker) and the properties pane's Plan tab, so both consume
 * one cached fetch. Keyed under queryKeys.issues.documents so document-scope
 * invalidations refresh it. A first read while the task's chat bootstrap is
 * loading uses the plan projection of its task instead of another request.
 */
export function useIssuePlanDocument(
  issueId: string | null | undefined,
  options?: UseIssuePlanDocumentOptions,
) {
  const queryClient = useQueryClient();
  const queryKey = [...queryKeys.issues.documents(issueId ?? ""), "plan"];
  const knownMissingPlan =
    Array.isArray(options?.documentSummaries) &&
    !options.documentSummaries.some((doc) => doc.key === "plan");
  const enabled =
    (options?.enabled ?? true) &&
    Boolean(issueId) &&
    !issueId?.startsWith("chat:") &&
    !knownMissingPlan;
  const query = useQuery<IssueDocument | null>({
    queryKey,
    enabled,
    staleTime: PLAN_DOCUMENT_STALE_TIME_MS,
    queryFn: () => readFromIssueChatBootstrap(queryClient, queryKey, issueId!, (item) => item.issue.planDocument, async () => {
      try {
        return await issuesApi.getDocument(issueId!, "plan");
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    }),
  });
  if (knownMissingPlan) {
    return { ...query, data: null as IssueDocument | null };
  }
  return query;
}
