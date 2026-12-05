import { useCallback, useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { INBOX_MINE_ISSUE_STATUS_FILTER, type InboxMineSnapshot, type Issue } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { isTransientError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import { useIssueListPages } from "./useIssueListPages";

export function useInboxMineIssues({ companyId, userId, enabled }: {
  companyId: string | null;
  userId: string | null;
  enabled: boolean;
}) {
  const client = useQueryClient();
  const contextKey = useMemo(() => [...queryKeys.issues.list(companyId!), "mine-context", userId], [companyId, userId]);
  const queryKey = useMemo(() => [...queryKeys.issues.listMineByMe(companyId!), "index", "with-routine-executions", "live-descendant-summary", 100, userId], [companyId, userId]);
  const { data: snapshot } = useQuery<InboxMineSnapshot>({ queryKey: contextKey, enabled: false });
  const active = enabled && !!companyId && !!userId;
  const query = useQuery({
    queryKey,
    queryFn: async ({ signal }) => {
      const next = await issuesApi.inboxMine(companyId!, { signal });
      if (next.userId !== userId) {
        void client.invalidateQueries({ queryKey: queryKeys.auth.session });
        throw new ApiError("Your account changed. Refresh the inbox.", 409, { error: "account_changed" });
      }
      client.setQueryData(contextKey, next);
      return next.issues as Issue[];
    },
    enabled: active,
    refetchOnMount: snapshot ? undefined : "always",
    refetchOnWindowFocus: false,
    staleTime: snapshot ? 30_000 : 0,
    refetchInterval: () => {
      const current = client.getQueryData<InboxMineSnapshot>(contextKey);
      return [current?.failureError, current?.contextError].some(error =>
        error && isTransientError(new ApiError(error.message, error.status, null))) ? 5_000 : false;
    },
  });
  const fetchPage = useCallback(async (offset: number, signal: AbortSignal) => await issuesApi.listCompact(companyId!, {
    touchedByUserId: "me", inboxArchivedByUserId: "me", status: INBOX_MINE_ISSUE_STATUS_FILTER,
    projection: "index", sortField: "updated", sortDir: "desc", includeRoutineExecutions: true,
    includeLiveDescendantSummary: true, limit: 100, offset,
  }, { signal }) as Issue[], [companyId]);
  const pages = useIssueListPages({ queryKey, query, fetchPage, enabled: active });
  return { query, queryKey, snapshot, ...pages };
}
