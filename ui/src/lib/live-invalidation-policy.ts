import type { QueryClient } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND, type Agent } from "@paperclipai/shared";
import { isLiveReconciledQuery, startsWithQueryKey } from "./live-reconcile";
import { queryKeys } from "./queryKeys";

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
 * Predicate for the first healthy socket open right after mount (never for
 * reconnects or tab returns). Keeps live company lists reconciled while
 * skipping static or derived reads that just loaded during page boot.
 */
export function shouldReconcileOnInitialHealthyOpen(
  companyId: string,
  query: { queryKey: readonly unknown[]; state: { data: unknown } },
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
  return true;
}
