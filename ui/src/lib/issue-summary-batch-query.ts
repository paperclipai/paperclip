import { queryOptions } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export function issueSummaryBatchQuery(
  companyId: string | null | undefined,
  userId: string | null | undefined,
  ids: readonly string[],
) {
  return queryOptions({
    queryKey: [...queryKeys.issues.summaryBatch(companyId ?? "__none__", userId, ids), "status"] as const,
    queryFn: ({ signal }) => issuesApi.summaries(companyId!, ids, { signal }),
    enabled: !!companyId && ids.length > 0,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
