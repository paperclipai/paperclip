import { useCallback, useMemo, useState } from "react";
import { useQueries, useQueryClient, type QueryKey, type UseQueryResult } from "@tanstack/react-query";
import type { Issue } from "@paperclipai/shared";
import { issueListOlderPageKey, issueListOlderPagesPrefix } from "../lib/queryKeys";

const NO_ISSUES: Issue[] = [];

function combineOlderPages(results: UseQueryResult<Issue[]>[]) {
  return {
    pages: results.map(result => result.data ?? NO_ISSUES),
    error: results.find(result => result.isError)?.error ?? null,
    isFetching: results.some(result => result.isFetching),
  };
}

export function useIssueListPages({ queryKey, query, fetchPage, enabled = true, pageSize = 100 }: {
  queryKey: QueryKey;
  query: Pick<UseQueryResult<Issue[]>, "data" | "isSuccess" | "isFetching">;
  fetchPage: (offset: number, signal: AbortSignal) => Promise<Issue[]>;
  enabled?: boolean;
  pageSize?: number;
}) {
  const client = useQueryClient();
  const serializedKey = JSON.stringify(queryKey);
  const key = useMemo(() => JSON.parse(serializedKey) as QueryKey, [serializedKey]);
  const scope = JSON.stringify([key, pageSize]);
  const [paging, setPaging] = useState({ scope, count: 0 });
  const count = paging.scope === scope ? paging.count : 0;
  const older = useQueries({
    queries: Array.from({ length: count }, (_, index) => ({
      queryKey: issueListOlderPageKey(key, (index + 1) * pageSize),
      queryFn: ({ signal }: { signal: AbortSignal }) => fetchPage((index + 1) * pageSize, signal),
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
  const hasMore = enabled && (older.error !== null || lastPage?.length === pageSize);
  const loadMore = useCallback(() => {
    if (!hasMore || query.isFetching || older.isFetching) return;
    if (older.error) {
      void client.refetchQueries({ queryKey: issueListOlderPagesPrefix(key), type: "active", predicate: q => q.state.status === "error" });
      return;
    }
    setPaging(current => current.scope === scope && current.count !== count
      ? current : { scope, count: count + 1 });
  }, [client, key, scope, count, hasMore, query.isFetching, older.isFetching, older.error]);

  return { issues, hasMore, loadMore, isLoadingMore: older.isFetching, loadMoreError: older.error };
}
