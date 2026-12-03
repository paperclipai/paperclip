import { useCallback, useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { INBOX_MINE_ISSUE_STATUS_FILTER, type Issue } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { usePublishSharedQueryData, useSharedPollingQuery } from "./useSharedPolling";
import { useIssueListPages } from "./useIssueListPages";

const PAGE_SIZE = 100;

export function useInboxTouchedIssues({ companyId, userId, hideArchived, enabled, unreadOnly = false }: {
  companyId: string | null;
  userId: string | null;
  hideArchived: boolean;
  enabled: boolean;
  unreadOnly?: boolean;
}) {
  const key = useMemo(() => [
    ...(hideArchived || unreadOnly ? queryKeys.issues.listUnreadTouchedByMe(companyId!) : queryKeys.issues.listTouchedByMe(companyId!)),
    "index", "with-routine-executions", "live-descendant-summary", PAGE_SIZE, userId, unreadOnly,
  ] as const, [companyId, userId, hideArchived, unreadOnly]);
  const fetchPage = useCallback(async (offset: number, signal: AbortSignal) =>
    await issuesApi.listCompact(companyId!, {
      touchedByUserId: "me",
      inboxArchivedByUserId: hideArchived ? "me" : undefined,
      unreadForUserId: unreadOnly ? "me" : undefined,
      status: INBOX_MINE_ISSUE_STATUS_FILTER,
      projection: "index",
      sortField: "updated",
      sortDir: "desc",
      includeRoutineExecutions: true,
      includeLiveDescendantSummary: true,
      limit: PAGE_SIZE,
      offset,
    }, { signal }) as Issue[], [companyId, hideArchived, unreadOnly]);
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

  const pages = useIssueListPages({ queryKey: key, query, fetchPage, enabled });
  return { query, ...pages };
}
