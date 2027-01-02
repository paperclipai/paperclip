import type { QueryClient } from "@tanstack/react-query";
import { getIssueActivityQueryOptions } from "./issue-detail-activity-query";
import { fetchIssueRuns } from "./issue-history-query";
import { queryKeys } from "./queryKeys";

/** These requests do not depend on the enriched issue detail response. Start
 * them on navigation, using the same route ref the thread will observe. */
export function prefetchIssueThread(queryClient: QueryClient, issueRef: string) {
  return Promise.all([
    queryClient.prefetchQuery(getIssueActivityQueryOptions(queryClient, issueRef)),
    queryClient.prefetchQuery({
      queryKey: queryKeys.issues.runs(issueRef),
      queryFn: ({ signal }) => fetchIssueRuns(queryClient, issueRef, { signal }),
      staleTime: 30_000,
    }),
  ]);
}
