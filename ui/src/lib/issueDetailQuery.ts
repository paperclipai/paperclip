import { queryOptions } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

/**
 * The one definition for reading a task by id under `queryKeys.issues.detail`.
 * It sets no freshness of its own, so every reader of the key agrees with the
 * app default.
 */
export function issueDetailQueryOptions(issueId: string) {
  return queryOptions({
    queryKey: queryKeys.issues.detail(issueId),
    queryFn: ({ signal }) => issuesApi.get(issueId, { signal }),
  });
}
