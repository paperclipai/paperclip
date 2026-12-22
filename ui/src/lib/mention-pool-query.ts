import { queryOptions } from "@tanstack/react-query";
import type { CompactIssue } from "@paperclipai/shared";
import { classifyError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { buildIssueMentionOptions } from "@/lib/company-members";
import { keepPreviousDataForSameQueryTail } from "@/lib/query-placeholder-data";
import { queryKeys } from "@/lib/queryKeys";

export const MENTION_POOL_STALE_TIME_MS = 60_000;

// Unlike the recent pool (which can just reorder on activity), a preview
// needs changes to status and assignee. Use the live issue-list prefix.
export function taskMentionQuery(companyId: string, identifier: string) {
  return queryOptions({
    queryKey: [...queryKeys.issues.list(companyId), "mention-reference", identifier] as const,
    queryFn: async ({ signal }) => {
      try {
        const rows = await issuesApi.listCompact(companyId, {
          projection: "index", q: identifier, limit: 20, includeRoutineExecutions: true,
        }, { signal });
        const exact = rows.find(row => row.identifier === identifier);
        return exact ? buildIssueMentionOptions([exact])[0] ?? null : null;
      } catch (error) {
        // Replace cached details on access loss so a later outage cannot
        // restore them from the last successful read or the recent pool.
        const kind = classifyError(error);
        if (kind === "auth" || kind === "forbidden" || kind === "not_found") return null;
        throw error;
      }
    },
  });
}

export function mentionPoolIndexQuery(companyId: string | null | undefined) {
  return queryOptions<CompactIssue[]>({
    queryKey: companyId
      ? ([...queryKeys.issues.mentionPool(companyId), "index"] as const)
      : (["issues", "mention-pool", "pending", "index"] as const),
    queryFn: () =>
      issuesApi.listCompact(companyId!, {
        projection: "index",
        limit: 100,
        sortField: "updated",
        sortDir: "desc",
      }),
    staleTime: MENTION_POOL_STALE_TIME_MS,
    placeholderData: keepPreviousDataForSameQueryTail<CompactIssue[]>(companyId ?? "pending"),
  });
}
