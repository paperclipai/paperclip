import { useCallback, useContext, useMemo } from "react";
import { hashKey, QueryClientContext, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  INBOX_MINE_ISSUE_STATUS_FILTER,
  type BoardBootstrapSession,
  type InboxMineSnapshot,
  type InstanceExperimentalSettings,
  type Issue,
  type WorkspacePreference,
} from "@paperclipai/shared";
import { accessApi } from "@/api/access";
import { agentsApi } from "@/api/agents";
import { approvalsApi } from "@/api/approvals";
import { ApiError } from "@/api/client";
import { isTransientError } from "@/api/errors";
import { inboxDismissalsApi } from "@/api/inboxDismissals";
import { issuesApi } from "@/api/issues";
import { EARLY_MINE_BOOTSTRAP_GLOBAL } from "@/lib/issue-detail-preload-events";
import { isRestoredSavedRead } from "@/lib/persisted-query-cache";
import { queryKeys } from "@/lib/queryKeys";
import { resolveStoredBareIssuesView } from "@/lib/task-views";
import { resolveCombinedInboxTasksEnabled } from "./useCombinedInboxTasksEnabled";
import type { IssueNavigationPrefetchHandlers } from "./useIssueNavigationPrefetch";
import { useIssueListPages } from "./useIssueListPages";

export const INBOX_MINE_STALE_TIME_MS = 30_000;
const EARLY_MINE_BOOTSTRAP_FRESH_MS = 15_000;
const INBOX_OPTIONAL_READ_TIMEOUT_MS = 10_000;
const fetchedMineKeys = new WeakMap<QueryClient, Set<string>>();

function markMineFetchedInSession(client: QueryClient, queryKey: readonly unknown[]) {
  let keys = fetchedMineKeys.get(client);
  if (!keys) {
    keys = new Set();
    fetchedMineKeys.set(client, keys);
  }
  keys.add(hashKey(queryKey));
}

function hasMineFetchedInSession(client: QueryClient, queryKey: readonly unknown[]) {
  return fetchedMineKeys.get(client)?.has(hashKey(queryKey)) ?? false;
}

type EarlyMineBootstrap = {
  prefix?: string;
  startedAt?: number;
  promise: Promise<InboxMineSnapshot | null>;
};

export function inboxMineContextKey(companyId: string, userId: string | null) {
  return [...queryKeys.issues.list(companyId), "mine-context", userId] as const;
}

async function consumeEarlyMineBootstrap(
  companyId: string,
  userId: string,
  signal?: AbortSignal,
): Promise<InboxMineSnapshot | null> {
  if (typeof window === "undefined") return null;
  const holder = window as unknown as Record<string, EarlyMineBootstrap | undefined>;
  const early = holder[EARLY_MINE_BOOTSTRAP_GLOBAL];
  if (!early) return null;
  delete holder[EARLY_MINE_BOOTSTRAP_GLOBAL];
  const startedAt = typeof early.startedAt === "number" ? early.startedAt : Date.now();
  if (Date.now() - startedAt >= EARLY_MINE_BOOTSTRAP_FRESH_MS) return null;
  const snapshot = await new Promise<InboxMineSnapshot | null>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
      return;
    }
    const onAbort = () => reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
    signal?.addEventListener("abort", onAbort, { once: true });
    Promise.resolve(early.promise).then(
      (value) => {
        signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      () => {
        signal?.removeEventListener("abort", onAbort);
        resolve(null);
      },
    );
  });
  if (Date.now() - startedAt >= EARLY_MINE_BOOTSTRAP_FRESH_MS) return null;
  if (
    !snapshot
    || typeof snapshot !== "object"
    || snapshot.companyId !== companyId
    || snapshot.userId !== userId
    || !Array.isArray(snapshot.issues)
    || !Array.isArray(snapshot.failureRuns)
    || !Array.isArray(snapshot.contextIssues)
  ) {
    return null;
  }
  return snapshot;
}

export async function fetchInboxMineIssues(
  client: QueryClient,
  companyId: string,
  userId: string,
  signal?: AbortSignal,
): Promise<Issue[]> {
  const early = await consumeEarlyMineBootstrap(companyId, userId, signal);
  const next = early ?? await issuesApi.inboxMine(companyId, { signal });
  if (next.userId !== userId) {
    void client.invalidateQueries({ queryKey: queryKeys.auth.session });
    throw new ApiError("Your account changed. Refresh the inbox.", 409, { error: "account_changed" });
  }
  client.setQueryData(inboxMineContextKey(companyId, userId), next);
  markMineFetchedInSession(client, queryKeys.issues.listMineByMeIndex(companyId, userId));
  return next.issues as Issue[];
}

function cachedSessionUserId(client: QueryClient): string | null {
  const session = client.getQueryData<{ user?: { id?: string } }>(queryKeys.auth.session);
  const id = session?.user?.id;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Starts Mine's auxiliary reveal-blocking queries (agents, approvals, join
 * requests, and dismissals) in parallel with the Mine snapshot so first paint
 * does not wait for a second sequential wave once the Inbox page mounts.
 */
export function prefetchInboxMineAuxiliarySources(
  client: QueryClient,
  companyId: string | null | undefined,
): void {
  if (!companyId) return;
  void client.prefetchQuery({
    queryKey: queryKeys.agents.list(companyId),
    queryFn: () => agentsApi.list(companyId),
    staleTime: INBOX_MINE_STALE_TIME_MS,
  });
  void client.prefetchQuery({
    queryKey: queryKeys.approvals.list(companyId),
    queryFn: ({ signal }) => approvalsApi.list(companyId, undefined, { signal, timeoutMs: INBOX_OPTIONAL_READ_TIMEOUT_MS }),
    staleTime: INBOX_MINE_STALE_TIME_MS,
  });
  void client.prefetchQuery({
    queryKey: queryKeys.access.joinRequests(companyId),
    queryFn: async ({ signal }) => {
      try {
        return await accessApi.listJoinRequests(companyId, "pending_approval", undefined, {
          signal,
          timeoutMs: INBOX_OPTIONAL_READ_TIMEOUT_MS,
        });
      } catch (err) {
        if (err instanceof ApiError && (err.status === 403 || err.status === 401)) {
          return [];
        }
        throw err;
      }
    },
    staleTime: INBOX_MINE_STALE_TIME_MS,
  });
  void client.prefetchQuery({
    queryKey: queryKeys.inboxDismissals(companyId),
    queryFn: () => inboxDismissalsApi.list(companyId),
    staleTime: INBOX_MINE_STALE_TIME_MS,
  });
}

/**
 * Warms both the Mine issue list cache and its paired `mine-context` snapshot
 * ahead of navigation or while the shell configuration gate settles.
 */
export function prefetchInboxMineIssues(
  client: QueryClient,
  companyId: string | null | undefined,
  userId?: string | null,
  options?: { includeAuxiliary?: boolean },
): Promise<void> {
  if (!companyId) return Promise.resolve();
  const resolvedUserId = userId ?? cachedSessionUserId(client);
  if (!resolvedUserId) return Promise.resolve();
  if (options?.includeAuxiliary) {
    prefetchInboxMineAuxiliarySources(client, companyId);
  }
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

function resolveCachedTasksMode(
  client: QueryClient,
  userId: string | null,
): { coordinatorEnabled?: boolean; combinedInboxTasksEnabled?: boolean } {
  const directPreference = userId
    ? client.getQueryData<WorkspacePreference | null>(queryKeys.workspacePreferences.mine(userId))
    : undefined;
  const session = client.getQueryData<BoardBootstrapSession | null>(queryKeys.auth.session);
  const bootstrapPreference =
    userId
    && session?.boardBootstrap?.userId === userId
    && session.boardBootstrap.workspacePreference?.userId === userId
      ? session.boardBootstrap.workspacePreference
      : undefined;
  const preference = directPreference ?? bootstrapPreference;
  const coordinatorEnabled =
    preference && userId && preference.userId === userId
      ? preference.coordinatorWorkspaceEnabled !== false
      : undefined;
  const experimental = client.getQueryData<InstanceExperimentalSettings | null>(
    queryKeys.instance.experimentalSettings,
  );
  const combinedInboxTasksEnabled =
    coordinatorEnabled === true
      ? true
      : experimental !== undefined
        ? resolveCombinedInboxTasksEnabled(experimental)
        : undefined;
  return { coordinatorEnabled, combinedInboxTasksEnabled };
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
    if (!client) return;
    if (target === "issues") {
      const resolvedUserId = userId ?? cachedSessionUserId(client);
      const cachedMode = resolveCachedTasksMode(client, resolvedUserId);
      const bareView = resolveStoredBareIssuesView({
        companyId,
        userId: resolvedUserId,
        ...cachedMode,
      });
      if (bareView !== "mine") return;
    }
    void prefetchInboxMineIssues(client, companyId, userId, { includeAuxiliary: true });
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
    refetchOnMount: (currentQuery) => {
      if (currentQuery.state.fetchStatus === "fetching") return false;
      if (client.getQueryData(contextKey) !== undefined) return true;
      if (isRestoredSavedRead(client, queryKey)) return "always";
      if (
        currentQuery.state.dataUpdatedAt > 0
        && !currentQuery.state.isInvalidated
        && hasMineFetchedInSession(client, queryKey)
      ) {
        return true;
      }
      return "always";
    },
    refetchOnWindowFocus: false,
    staleTime: INBOX_MINE_STALE_TIME_MS,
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
