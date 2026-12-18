import { queryOptions } from "@tanstack/react-query";
import type { CompactIssue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";

export const MENTION_POOL_STALE_TIME_MS = 60_000;

export function mentionPoolIndexQuery(companyId: string | null | undefined) {
  return queryOptions<CompactIssue[]>({
    queryKey: companyId
      ? ([...queryKeys.issues.mentionPool(companyId), "index"] as const)
      : (["issues", "mention-pool", "pending", "index"] as const),
    queryFn: ({ signal }) =>
      issuesApi.listCompact(
        companyId!,
        { projection: "index", limit: 100, sortField: "updated", sortDir: "desc" },
        { signal },
      ),
    staleTime: MENTION_POOL_STALE_TIME_MS,
  });
}
