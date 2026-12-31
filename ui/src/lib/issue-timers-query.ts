import { queryOptions } from "@tanstack/react-query";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export function issueTimersQueryOptions(
  issueId: string | undefined,
  opts?: { includeCompleted?: boolean; enabled?: boolean },
) {
  const includeCompleted = opts?.includeCompleted ?? false;
  return queryOptions({
    queryKey: includeCompleted
      ? ([...queryKeys.issues.timers(issueId ?? ""), "all"] as const)
      : queryKeys.issues.timers(issueId ?? ""),
    queryFn: () => issuesApi.listTimers(issueId!, { includeCompleted }),
    enabled: Boolean(issueId) && (opts?.enabled ?? true),
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
}
