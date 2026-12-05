import type { QueryClient } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND, type Agent, type InboxMineSnapshot } from "@paperclipai/shared";
import { toCompanyRelativePath } from "./company-routes";
import { isLiveReconciledQuery, startsWithQueryKey } from "./live-reconcile";
import { queryKeys } from "./queryKeys";

/**
 * Company-scoped query families whose data is a company-wide list or
 * projection: task lists and summaries, the agent list, run lists, badges,
 * the dashboard, costs and the company activity feed. Many events in a busy
 * company change them, and no single task view depends on them for its own
 * state. Task detail, comments, runs and other per-entity keys are not listed.
 */
export const AMBIENT_COMPANY_QUERY_ROOTS: ReadonlySet<string> = new Set([
  "issues",
  "agents",
  "heartbeats",
  "live-runs",
  "dashboard",
  "sidebar-badges",
  "costs",
  "activity",
]);

/**
 * How recently an ambient company query or off-surface summary must have
 * fetched in this document for the initial healthy socket open to treat it as
 * fresh instead of triggering an immediate duplicate refetch wave.
 */
export const INITIAL_HEALTHY_OPEN_FRESH_MS = 10_000;

export function isAmbientCompanyQueryKey(companyId: string | null, queryKey: readonly unknown[]): boolean {
  return !!companyId && queryKey[1] === companyId
    && typeof queryKey[0] === "string" && AMBIENT_COMPANY_QUERY_ROOTS.has(queryKey[0]);
}

export function isAttentionQueryKey(companyId: string | null, queryKey: readonly unknown[]): boolean {
  return !!companyId && queryKey[0] === "attention" && queryKey[1] === companyId;
}

export function isAttentionSummaryQueryKey(companyId: string | null, queryKey: readonly unknown[]): boolean {
  return isAttentionQueryKey(companyId, queryKey) && queryKey[queryKey.length - 1] === "summary";
}

/** Whether the route renders the shared `/decisions` attention feed query. */
export function isAttentionFeedLocation(pathname: string): boolean {
  return toCompanyRelativePath(pathname) === "/decisions";
}

/** Whether the route renders the shared `/issues?view=needs_attention` task index query. */
export function isAttentionTasksLocation(pathname: string, search: string = ""): boolean {
  if (toCompanyRelativePath(pathname) !== "/issues" || !search) return false;
  try {
    return new URLSearchParams(search).get("view") === "needs_attention";
  } catch {
    return false;
  }
}

/**
 * Routes where the user is actively viewing Decisions, a decision queue, or
 * Needs Attention and expects immediate fast-lane live updates for every
 * attention-affecting event.
 */
export function isAttentionSurfaceLocation(pathname: string, search: string = ""): boolean {
  if (isAttentionFeedLocation(pathname) || isAttentionTasksLocation(pathname, search)) {
    return true;
  }
  return toCompanyRelativePath(pathname).startsWith("/decisions/");
}

const DIRECT_ATTENTION_ENTITY_TYPES = new Set([
  "decision",
  "approval",
  "join_request",
  "budget_incident",
  "budget_policy",
]);

const DIRECT_ATTENTION_ACTIONS = new Set([
  "inbox.dismissed",
  "inbox.snoozed",
  "inbox.restored",
  "issue.status_decision_recorded",
  "issue.provider_limit_retry_settled",
  "issue.recovery_action_resolved",
  "issue.retry_requested",
]);

/**
 * Whether a live event directly mutates an attention item (approval,
 * interaction, join request, decision, budget stop, claim/transfer/close, or
 * dismissal) as opposed to a generic run or task lifecycle tick. Off-surface
 * views flush direct attention events on the fast lane and space generic
 * events on the calm off-surface attention lane.
 */
export function isDirectAttentionLiveEvent(event: {
  type: string;
  payload?: Record<string, unknown>;
}): boolean {
  if (event.type !== "activity.logged") return false;
  const payload = readRecord(event.payload);
  if (!payload) return false;
  const entityType = readString(payload.entityType);
  const action = readString(payload.action);
  const details = readRecord(payload.details);
  return (
    (entityType !== null && DIRECT_ATTENTION_ENTITY_TYPES.has(entityType)) ||
    (action !== null && (
      action.startsWith("attention.") ||
      action.startsWith("issue.thread_interaction_") ||
      DIRECT_ATTENTION_ACTIONS.has(action)
    )) ||
    typeof details?.handledForUserId === "string" ||
    (action === "issue.updated" && readString(details?.source) === "native_status_decision")
  );
}

const VISIBLE_ROW_DETAIL_DIRECT_ACTIVITY_ACTIONS = new Set([
  "issue.recovery_action_resolved",
  "issue.recovery_generation_replaced",
  "issue.execution_recovery_settled",
  "issue.successful_run_handoff_resolved",
  "issue.provider_limit_retry_settled",
  "issue.retry_requested",
  "issue.scheduled_retry_retry_now",
  "issue.status_decision_recorded",
  "issue.reviewers_updated",
  "issue.approval_linked",
  "issue.approval_unlinked",
  "issue.monitor_scheduled",
  "issue.monitor_cleared",
  "board.task.handed_off",
]);

const VISIBLE_ROW_DETAIL_RELATION_ACTIVITY_ACTIONS = new Set([
  "board.task.blocked",
  "board.task.unblocked",
  "board.task.dependencies_changed",
]);

const ONBOARDING_TASK_STATUS_ACTIVITY_ACTIONS = new Set([
  "issue.updated",
  "issue.deleted",
  "issue.status_decision_recorded",
  "board.task.completed",
  "board.task.cancelled",
]);

const STAR_PROMPT_DONE_ACTIVITY_ACTIONS = new Set([
  "issue.updated",
  "issue.deleted",
  "issue.status_decision_recorded",
  "board.task.completed",
  "board.task.reopened",
  "board.task.cancelled",
]);

export const TERMINAL_OR_RETRY_RUN_STATUSES = new Set([
  "scheduled_retry",
  "succeeded",
  "failed",
  "timed_out",
  "cancelled",
]);

export function readRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

export function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Query-key prefixes under `["issues", companyId]` excluded from routine issue broadcasts. */
export function issueListBroadcastExclusions(companyId: string) {
  return [
    queryKeys.issues.mentionPool(companyId),
    queryKeys.issues.listIndex(companyId),
    queryKeys.issues.summaries(companyId),
    queryKeys.issues.labels(companyId),
    queryKeys.issues.onboardingFirstTask(companyId),
    queryKeys.issues.starPromptDone(companyId),
    [...queryKeys.issues.list(companyId), "visible-row-details"] as const,
  ];
}

export function isVisibleRowDetailRelationAction(action: string | null): boolean {
  if (!action) return false;
  return (
    VISIBLE_ROW_DETAIL_RELATION_ACTIVITY_ACTIONS.has(action) ||
    action.startsWith("issue.relation") ||
    action.startsWith("issue.blocker")
  );
}

export function isVisibleRowDetailDirectAction(action: string | null): boolean {
  if (!action) return false;
  return (
    VISIBLE_ROW_DETAIL_DIRECT_ACTIVITY_ACTIONS.has(action) ||
    action.startsWith("issue.thread_interaction_") ||
    action.startsWith("issue.review_path_recovery_") ||
    action.startsWith("issue.workspace_recovery_") ||
    action.startsWith("issue.monitor_recovery_")
  );
}

export function invalidateVisibleRowDetails(
  queryClient: QueryClient,
  companyId: string,
  issueId?: string | null,
) {
  const prefix = [...queryKeys.issues.list(companyId), "visible-row-details"] as const;
  if (!issueId) {
    queryClient.invalidateQueries({ queryKey: prefix });
    return;
  }
  const matches = queryClient.getQueryCache().findAll({ queryKey: prefix });
  for (const query of matches) {
    const visibleIds = query.queryKey[3];
    if (Array.isArray(visibleIds) && visibleIds.includes(issueId)) {
      queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
    }
  }
}

export function shouldRefreshOnboardingFirstTask(
  queryClient: QueryClient,
  companyId: string,
  action: string | null,
): boolean {
  const cached = queryClient.getQueryData<Array<{ originKind?: string | null; status?: string | null }>>(
    queryKeys.issues.onboardingFirstTask(companyId),
  );
  if (!cached) return false;
  if (cached.length === 0) return action === "issue.created";
  const hasUnfinished = cached.some(
    (issue) =>
      issue.originKind === ONBOARDING_FIRST_TASK_ORIGIN_KIND &&
      issue.status !== "done" &&
      issue.status !== "cancelled",
  );
  return hasUnfinished && !!action && ONBOARDING_TASK_STATUS_ACTIVITY_ACTIONS.has(action);
}

export function shouldRefreshStarPromptDone(
  queryClient: QueryClient,
  companyId: string,
  action: string | null,
): boolean {
  if (!action || !STAR_PROMPT_DONE_ACTIVITY_ACTIONS.has(action)) return false;
  return queryClient.getQueryCache().findAll({ queryKey: queryKeys.issues.starPromptDone(companyId) }).length > 0;
}

/**
 * Patch an agent's status directly into the cached company roster so frequent
 * `agent.status` socket events do not refetch the entire `/agents` list.
 * Returns false (triggering a fallback invalidation) when the roster is not
 * cached yet or the agent is unknown.
 */
export function applyAgentStatusToList(
  queryClient: QueryClient,
  companyId: string,
  payload: Record<string, unknown>,
): boolean {
  const agentId = readString(payload.agentId);
  const status = readString(payload.status);
  if (!agentId || !status) return false;
  const listKey = queryKeys.agents.list(companyId);
  const existing = queryClient.getQueryData<Agent[]>(listKey);
  if (!Array.isArray(existing)) return false;
  const index = existing.findIndex((agent) => agent.id === agentId);
  if (index === -1) return false;
  const current = existing[index]!;
  if (current.status === status) return true;
  const next = existing.slice();
  next[index] = { ...current, status: status as Agent["status"] };
  queryClient.setQueryData<Agent[]>(listKey, next);
  return true;
}

/**
 * Whether a heartbeat run lifecycle event (`heartbeat.run.queued` /
 * `heartbeat.run.status`) needs to refetch the company-wide `/agents` list.
 * `agent.status` events already patch status in place via `applyAgentStatusToList`,
 * and `entityType === "agent"` activity events refresh roster metadata. Only
 * refetch when the user is on `/agents` (which displays `lastHeartbeatAt`) or
 * when the agent is missing from the cached roster.
 */
export function shouldRefreshAgentsListForHeartbeat(
  queryClient: Pick<QueryClient, "getQueryData">,
  companyId: string,
  payload: Record<string, unknown>,
  pathname?: string,
): boolean {
  if (pathname && toCompanyRelativePath(pathname).startsWith("/agents")) return true;
  const agentId = readString(payload.agentId);
  if (!agentId) return true;
  if (typeof queryClient.getQueryData !== "function") return true;
  const existing = queryClient.getQueryData<Agent[]>(queryKeys.agents.list(companyId));
  if (!Array.isArray(existing)) return true;
  return !existing.some((agent) => agent.id === agentId);
}

const FAILURE_OR_RETRY_RUN_STATUSES = new Set([
  "scheduled_retry",
  "failed",
  "timed_out",
  "cancelled",
]);

/**
 * Extract the owning task/issue id from a heartbeat run record, checking the
 * explicit `issueId` column first and falling back to `contextSnapshot`.
 */
export function readHeartbeatRunIssueId(run: {
  issueId?: string | null;
  contextSnapshot?: Record<string, unknown> | null;
}): string | null {
  if (typeof run.issueId === "string" && run.issueId.length > 0) return run.issueId;
  const context = readRecord(run.contextSnapshot);
  return readString(context?.issueId) ?? readString(context?.taskId);
}

/**
 * Whether a heartbeat run lifecycle event can change the cached combined Mine
 * inbox snapshot (`GET /companies/:id/inbox/mine`). Live running indicators on
 * Mine rows come from `liveRuns(companyId)`, not `inbox/mine`.
 */
export function shouldRefreshInboxMineForHeartbeat(
  queryClient: Pick<QueryClient, "getQueriesData">,
  companyId: string,
  payload: Record<string, unknown>,
  eventType: "heartbeat.run.queued" | "heartbeat.run.status" = "heartbeat.run.status",
): boolean {
  const status = readString(payload.status) ?? (eventType === "heartbeat.run.queued" ? "queued" : null);
  if (status && FAILURE_OR_RETRY_RUN_STATUSES.has(status)) return true;
  if (typeof queryClient.getQueriesData !== "function") return true;

  const snapshots = queryClient
    .getQueriesData<InboxMineSnapshot>({ queryKey: [...queryKeys.issues.list(companyId), "mine-context"] })
    .map(([, data]) => data)
    .filter((data): data is InboxMineSnapshot => !!data && Array.isArray(data.issues));
  if (snapshots.length === 0) return true;

  const agentId = readString(payload.agentId);
  const issueId = readString(payload.issueId);
  const parentIds = Array.isArray(payload.recentSubtaskParentIds)
    ? payload.recentSubtaskParentIds.filter((id): id is string => typeof id === "string")
    : undefined;

  const matchesFailureRun = snapshots.some((snapshot) =>
    Array.isArray(snapshot.failureRuns) && snapshot.failureRuns.some((run) =>
      (agentId !== null && run.agentId === agentId) ||
      (issueId !== null && readHeartbeatRunIssueId(run) === issueId),
    ),
  );
  if (matchesFailureRun) return true;

  // `heartbeat.run.queued` from the server omits `issueId`; live badge updates
  // flow through `liveRuns` and the subsequent `heartbeat.run.status` carries
  // `issueId` and `recentSubtaskParentIds`.
  if (eventType === "heartbeat.run.queued" && !issueId) {
    return false;
  }

  if (!parentIds) return true;
  const parentSet = new Set(parentIds);
  const parentInMine = parentSet.size > 0 && snapshots.some((snapshot) =>
    snapshot.issues.some((issue) => parentSet.has(issue.id)),
  );
  if (parentInMine) return true;

  if (status === "running") {
    return issueId !== null && snapshots.some((snapshot) =>
      snapshot.issues.some((issue) => issue.id === issueId && issue.interruption != null),
    );
  }

  if (status === "succeeded" && issueId !== null) {
    return snapshots.some((snapshot) =>
      snapshot.issues.some((issue) => issue.id === issueId) ||
      (Array.isArray(snapshot.contextIssues) && snapshot.contextIssues.some((issue) => issue.id === issueId)),
    );
  }

  return true;
}

function isInitialOpenFreshSkippableQuery(
  companyId: string,
  queryKey: readonly unknown[],
  onAttentionSurface: boolean,
): boolean {
  return (
    isAmbientCompanyQueryKey(companyId, queryKey) ||
    (!onAttentionSurface && isAttentionQueryKey(companyId, queryKey)) ||
    isAttentionSummaryQueryKey(companyId, queryKey) ||
    startsWithQueryKey(queryKey, queryKeys.projects.all(companyId)) ||
    startsWithQueryKey(queryKey, ["approvals", companyId]) ||
    startsWithQueryKey(queryKey, queryKeys.access.joinRequests(companyId)) ||
    startsWithQueryKey(queryKey, queryKeys.inboxDismissals(companyId)) ||
    startsWithQueryKey(queryKey, queryKeys.recentTasks.all(companyId))
  );
}

/**
 * Predicate for the first healthy socket open right after mount (never for
 * reconnects or tab returns). Keeps per-entity and stale queries reconciled
 * while skipping static, derived, in-flight, and freshly booted company-wide
 * reads that just loaded during page boot.
 */
export function shouldReconcileOnInitialHealthyOpen(
  companyId: string,
  query: {
    queryKey: readonly unknown[];
    state: { data: unknown; dataUpdatedAt?: number; fetchStatus?: string };
  },
  options?: { now?: number; isRestoredSavedRead?: boolean; onAttentionSurface?: boolean },
): boolean {
  if (!isLiveReconciledQuery(query)) return false;
  const { queryKey } = query;
  if (startsWithQueryKey(queryKey, queryKeys.auth.session) || startsWithQueryKey(queryKey, queryKeys.health)) {
    return false;
  }
  if (startsWithQueryKey(queryKey, queryKeys.issues.labels(companyId))) return false;
  if (startsWithQueryKey(queryKey, [...queryKeys.issues.list(companyId), "visible-row-details"])) return false;
  if (startsWithQueryKey(queryKey, queryKeys.issues.starPromptDone(companyId))) return false;
  if (startsWithQueryKey(queryKey, queryKeys.access.companyUserDirectory(companyId))) return false;
  if (startsWithQueryKey(queryKey, queryKeys.issues.onboardingFirstTask(companyId))) {
    const data = query.state.data;
    if (Array.isArray(data) && !data.some((issue) => {
      const record = readRecord(issue);
      return readString(record?.originKind) === ONBOARDING_FIRST_TASK_ORIGIN_KIND
        && record?.status !== "done" && record?.status !== "cancelled";
    })) {
      return false;
    }
  }
  if (query.state.fetchStatus === "fetching") return false;
  const updatedAt = query.state.dataUpdatedAt;
  if (
    isInitialOpenFreshSkippableQuery(companyId, queryKey, options?.onAttentionSurface ?? false) &&
    typeof updatedAt === "number" &&
    updatedAt > 0 &&
    !options?.isRestoredSavedRead
  ) {
    const ageMs = (options?.now ?? Date.now()) - updatedAt;
    if (ageMs >= 0 && ageMs < INITIAL_HEALTHY_OPEN_FRESH_MS) {
      return false;
    }
  }
  return true;
}
