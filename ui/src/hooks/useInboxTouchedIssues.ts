import { useCallback, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { INBOX_MINE_ISSUE_STATUS_FILTER, type Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { usePublishSharedQueryData, useSharedPollingQuery } from "./useSharedPolling";

const PAGE_SIZE = 100;
const NO_ISSUES: Issue[] = [];

function combineOlderPages(results: UseQueryResult<Issue[]>[]) {
  return {
    pages: results.map(result => result.data ?? NO_ISSUES),
    error: results.find(result => result.isError)?.error ?? null,
    isFetching: results.some(result => result.isFetching),
  };
}

export function useInboxTouchedIssues({ companyId, userId, hideArchived, enabled, paginate }: {
  companyId: string | null;
  userId: string | null;
  hideArchived: boolean;
  enabled: boolean;
  paginate: boolean;
}) {
  const client = useQueryClient();
  const key = useMemo(() => [
    ...(hideArchived ? queryKeys.issues.listUnreadTouchedByMe(companyId!) : queryKeys.issues.listTouchedByMe(companyId!)),
    "index", "with-routine-executions", "live-descendant-summary", PAGE_SIZE, userId,
  ] as const, [companyId, userId, hideArchived]);
  const fetchPage = useCallback(async (offset: number, signal: AbortSignal) =>
    await issuesApi.listCompact(companyId!, {
      touchedByUserId: "me",
      inboxArchivedByUserId: hideArchived ? "me" : undefined,
      status: INBOX_MINE_ISSUE_STATUS_FILTER,
      projection: "index",
      sortField: "updated",
      sortDir: "desc",
      includeRoutineExecutions: true,
      includeLiveDescendantSummary: true,
      limit: PAGE_SIZE,
      offset,
    }, { signal }) as Issue[], [companyId, hideArchived]);
  const query = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => fetchPage(0, signal),
    enabled,
    refetchOnWindowFocus: false,
    staleTime: 30_000,
  });
  const shared = useSharedPollingQuery<Issue[]>({
    companyId,
    resourceKey: hideArchived ? "inbox:unread-touched-issues" : "inbox:touched-issues",
    queryKey: key,
    enabled,
  });
  usePublishSharedQueryData(shared, query.data, query.dataUpdatedAt);

  const scope = JSON.stringify([key, paginate]);
  const [paging, setPaging] = useState({ scope, count: 0 });
  const count = paginate && paging.scope === scope ? paging.count : 0;
  const older = useQueries({
    queries: Array.from({ length: count }, (_, index) => ({
      queryKey: [...key, "older", (index + 1) * PAGE_SIZE],
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchPage((index + 1) * PAGE_SIZE, signal),
      enabled: enabled && query.isSuccess,
      refetchOnWindowFocus: false,
      staleTime: 30_000,
    })),
    combine: combineOlderPages,
  });
  const issues = useMemo(() => {
    const byId = new Map<string, Issue>();
    for (const page of [query.data ?? NO_ISSUES, ...older.pages]) {
      for (const issue of page) if (!byId.has(issue.id)) byId.set(issue.id, issue);
    }
    return [...byId.values()];
  }, [query.data, older.pages]);
  const lastPage = count ? older.pages.at(-1) : query.data;
  const hasMore = enabled && paginate && (older.error !== null || lastPage?.length === PAGE_SIZE);
  const loadMore = useCallback(() => {
    if (!hasMore || query.isFetching || older.isFetching) return;
    if (older.error) {
      void client.refetchQueries({ queryKey: [...key, "older"], type: "active", predicate: q => q.state.status === "error" });
      return;
    }
    setPaging(current => current.scope === scope && current.count !== count
      ? current : { scope, count: count + 1 });
  }, [client, key, scope, count, hasMore, query.isFetching, older.isFetching, older.error]);

  return { query, issues, hasMore, loadMore, isLoadingMore: older.isFetching, loadMoreError: older.error };
}
