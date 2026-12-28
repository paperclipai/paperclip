import { queryOptions } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const ISSUE_SUMMARY_BATCH_STALE_TIME_MS = 30_000;

export function issueSummaryBatchQuery(
  companyId: string | null | undefined,
  userId: string | null | undefined,
  ids: readonly string[],
) {
  return queryOptions({
    queryKey: queryKeys.issues.summaryBatch(companyId ?? "__none__", userId, ids),
    queryFn: ({ signal }) => issuesApi.summaries(companyId!, ids, { signal }),
    enabled: !!companyId && ids.length > 0,
    staleTime: ISSUE_SUMMARY_BATCH_STALE_TIME_MS,
    refetchOnWindowFocus: false,
  });
}
