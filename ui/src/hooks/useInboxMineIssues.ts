import { useCallback, useContext, useMemo } from "react";
import { QueryClientContext, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { INBOX_MINE_ISSUE_STATUS_FILTER, type InboxMineSnapshot, type Issue } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { isTransientError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { queryKeys } from "@/lib/queryKeys";
import type { IssueNavigationPrefetchHandlers } from "./useIssueNavigationPrefetch";
import { useIssueListPages } from "./useIssueListPages";

export const INBOX_MINE_STALE_TIME_MS = 30_000;

export function inboxMineContextKey(companyId: string, userId: string | null) {
  return [...queryKeys.issues.list(companyId), "mine-context", userId] as const;
}

export async function fetchInboxMineIssues(
  client: QueryClient,
  companyId: string,
  userId: string,
  signal?: AbortSignal,
): Promise<Issue[]> {
  const next = await issuesApi.inboxMine(companyId, { signal });
  if (next.userId !== userId) {
    void client.invalidateQueries({ queryKey: queryKeys.auth.session });
    throw new ApiError("Your account changed. Refresh the inbox.", 409, { error: "account_changed" });
  }
  client.setQueryData(inboxMineContextKey(companyId, userId), next);
  return next.issues as Issue[];
}

function cachedSessionUserId(client: QueryClient): string | null {
  const session = client.getQueryData<{ user?: { id?: string } }>(queryKeys.auth.session);
  const id = session?.user?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Warms both the Mine issue list cache and its paired `mine-context` snapshot
 * ahead of navigation or while the shell configuration gate settles.
 */
export function prefetchInboxMineIssues(
  client: QueryClient,
  companyId: string | null | undefined,
  userId?: string | null,
): Promise<void> {
  if (!companyId) return Promise.resolve();
  const resolvedUserId = userId ?? cachedSessionUserId(client);
  if (!resolvedUserId) return Promise.resolve();
  const queryKey = queryKeys.issues.listMineByMeIndex(companyId, resolvedUserId);
  return client.prefetchQuery({
    queryKey,
    queryFn: ({ signal }) => fetchInboxMineIssues(client, companyId, resolvedUserId, signal),
    staleTime: INBOX_MINE_STALE_TIME_MS,
  });
}

export function warmTasksRouteChunk(target: "issues" | "inbox" = "issues"): void {
  if (target === "inbox") {
    void import("@/pages/Inbox").catch(() => undefined);
  } else {
    void import("@/pages/Issues").catch(() => undefined);
  }
}

export function useInboxMinePrefetchHandlers(
  companyId: string | null | undefined,
  options?: { userId?: string | null; target?: "issues" | "inbox" },
): Partial<IssueNavigationPrefetchHandlers> {
  const client = useContext(QueryClientContext);
  const userId = options?.userId;
  const target = options?.target ?? "issues";
  const prefetch = useCallback(() => {
    warmTasksRouteChunk(target);
    if (client) void prefetchInboxMineIssues(client, companyId, userId);
  }, [client, companyId, target, userId]);
  return useMemo(() => ({
    onMouseEnter: () => prefetch(),
    onFocus: () => prefetch(),
    onTouchStart: () => prefetch(),
    onPointerDown: (event) => {
      if (event.pointerType !== "touch" && event.button === 0) prefetch();
    },
  }), [prefetch]);
}

export function useInboxMineIssues({ companyId, userId, enabled }: {
  companyId: string | null;
  userId: string | null;
  enabled: boolean;
}) {
  const client = useQueryClient();
  const contextKey = useMemo(() => inboxMineContextKey(companyId!, userId), [companyId, userId]);
  const queryKey = useMemo(() => queryKeys.issues.listMineByMeIndex(companyId!, userId), [companyId, userId]);
  const { data: snapshot } = useQuery<InboxMineSnapshot>({ queryKey: contextKey, enabled: false });
  const active = enabled && !!companyId && !!userId;
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) => fetchInboxMineIssues(client, companyId!, userId!, signal),
    enabled: active,
    refetchOnMount: snapshot ? undefined : "always",
    refetchOnWindowFocus: false,
    staleTime: snapshot ? INBOX_MINE_STALE_TIME_MS : 0,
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
