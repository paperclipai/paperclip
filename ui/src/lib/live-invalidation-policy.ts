import type { QueryClient } from "@tanstack/react-query";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND, type Agent, type InboxMineSnapshot } from "@paperclipai/shared";
import { toCompanyRelativePath } from "./company-routes";
import { isLiveReconciledQuery, startsWithQueryKey } from "./live-reconcile";
import { parseMineOlderPageKey, queryKeys } from "./queryKeys";
import { runWithVisibleRowDetailInvalidationDispatch } from "./visible-row-details-invalidation";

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

export function isInboxMineQueryKey(companyId: string | null, queryKey: readonly unknown[]): boolean {
  return !!companyId && startsWithQueryKey(queryKey, queryKeys.issues.listMineByMe(companyId));
}

/** Whether the route explicitly renders the combined Inbox Mine task list. */
export function isInboxMineLocation(pathname: string, search: string = ""): boolean {
  const relative = toCompanyRelativePath(pathname);
  if (relative === "/inbox/mine") return true;
  if (relative !== "/issues" || !search) return false;
  try {
    return new URLSearchParams(search).get("view") === "mine";
  } catch {
    return false;
  }
}

/** Whether the route renders the shared `/decisions` attention feed query. */
export function isAttentionFeedLocation(pathname: string, search: string = ""): boolean {
  if (toCompanyRelativePath(pathname) !== "/decisions") return false;
  if (!search) return true;
  try {
    return new URLSearchParams(search).get("folder") !== "history";
  } catch {
    return true;
  }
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
  if (isAttentionFeedLocation(pathname, search) || isAttentionTasksLocation(pathname, search)) {
    return true;
  }
  return toCompanyRelativePath(pathname).startsWith("/decisions/");
}

/**
 * Attention resolution/triage actions performed by human board users (resolving,
 * claiming, transferring, closing, dismissing, snoozing, or restoring).
 *
 * Background agent/system lifecycle events (`issue.status_decision_recorded`,
 * `issue.thread_interaction_created`/`_updated`/`_resolved`/`_expired`,
 * `issue.recovery_action_resolved`, `issue.provider_limit_retry_settled`,
 * `issue.retry_requested`, `approval.created`, `decision.created`,
 * `decision.effect_*`, `decision.cancelled`, `budget_incident`, `budget_policy`,
 * `join_request`) are deliberately excluded: while the user is off `/decisions`
 * or `/issues?view=needs_attention`, they coalesce into the 45s `calmAttention`
 * lane so background company activity never bursts `GET /attention/summary`.
 */
const USER_ATTENTION_MUTATION_ACTIONS = new Set([
  "inbox.dismissed",
  "inbox.snoozed",
  "inbox.restored",
  "attention.claimed",
  "attention.transferred",
  "attention.closed",
  "approval.approved",
  "approval.rejected",
  "approval.cancelled",
  "approval.revision_requested",
  "decision.decided",
  "decision.dismissed",
  "issue.thread_interaction_answered",
  "issue.thread_interaction_accepted",
  "issue.thread_interaction_rejected",
  "issue.thread_interaction_withdrawn",
  "issue.thread_interaction_item_verdicts_submitted",
]);

/**
 * Whether an off-surface live event represents a direct attention mutation by
 * the current user (e.g. resolving/claiming/dismissing/snoozing a decision,
 * approval, or interaction from another tab) that should flush the sidebar
 * attention summary immediately instead of waiting for the 45s `calmAttention`
 * lane. On `/decisions` / `/issues?view=needs_attention`, `isAttentionSurfaceLocation`
 * already routes every attention event to the fast lane regardless of actor.
 */
export function isDirectAttentionLiveEvent(
  event: {
    type: string;
    payload?: Record<string, unknown>;
  },
  currentActor?: { userId: string | null; agentId: string | null },
): boolean {
  if (event.type !== "activity.logged") return false;
  const payload = readRecord(event.payload);
  if (!payload) return false;
  const action = readString(payload.action);
  if (!action || !USER_ATTENTION_MUTATION_ACTIONS.has(action)) return false;

  const actorType = readString(payload.actorType);
  const actorId = readString(payload.actorId);
  const details = readRecord(payload.details);
  const currentUserId = currentActor?.userId ?? null;

  // Whenever actor identity is present (all local-mode events and all
  // issue-scoped authenticated events), require the current user as actor or
  // explicit recipient/decider so background agents, system rules, and other
  // users stay on the 45s calm lane.
  if (actorType !== null || actorId !== null) {
    if (!currentUserId) return false;
    return (
      (actorType === "user" && actorId === currentUserId) ||
      readString(details?.handledForUserId) === currentUserId ||
      readString(details?.decidedByUserId) === currentUserId ||
      readString(details?.userId) === currentUserId
    );
  }

  // On authenticated sockets, non-issue board mutations (`inbox.dismissed`,
  // `inbox.snoozed`, `inbox.restored`, company-scoped `attention.closed`,
  // `approval.approved`/`rejected`/`cancelled`/`revision_requested`,
  // `decision.decided`/`dismissed`) omit `actorType`/`actorId`. Issue-scoped
  // events always include actor identity from `readActivityIdentity`, so an
  // issue event missing actor identity stays calm.
  const entityType = readString(payload.entityType);
  return entityType !== "issue";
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

const ATTENTION_FAILURE_OR_RETRY_RUN_STATUSES = new Set(["failed", "timed_out", "scheduled_retry"]);
const ATTENTION_TRACKED_RUN_STATUSES = new Set(["running", "succeeded", "cancelled"]);
const ATTENTION_CLOSED_STATUSES = new Set(["done", "cancelled"]);
const ATTENTION_HISTORY_BOARD_ACTIONS = new Set(["board.task.completed", "board.task.cancelled", "board.task.reopened", "board.task.failed"]);
const ATTENTION_TRIAGE_ACTIONS = new Set(["inbox.dismissed", "inbox.snoozed", "inbox.restored"]);
const ATTENTION_IMMEDIATE_ENTITIES = new Set(["decision", "approval", "join_request", "budget_incident", "budget_policy"]);
const ATTENTION_BACKGROUND_ISSUE_ACTIONS = new Set([
  "issue.created", "issue.updated", "issue.deleted", "issue.status_decision_recorded",
  "issue.provider_limit_retry_settled", "issue.recovery_action_resolved", "issue.retry_requested",
]);
const CHAT_DECISION_PANEL_KINDS = ["chat-handoffs", "pending-questions", "decision-receipts"] as const;

function attentionItemMatchesHeartbeatRun(item: Record<string, unknown>, issueId: string | null, agentId: string | null, runId: string | null): boolean {
  const related = readRecord(item.relatedIssue);
  if (issueId && related && (readString(related.id) === issueId || readString(related.identifier) === issueId)) return true;
  const subject = readRecord(item.subject);
  const subjectKind = readString(subject?.kind);
  const subjectId = readString(subject?.id);
  const metadata = readRecord(subject?.metadata);
  if (issueId && ((subjectKind === "issue" && subjectId === issueId) || readString(metadata?.issueId) === issueId)) return true;
  if (runId && ((subjectKind === "run" && subjectId === runId) || readString(metadata?.runId) === runId)) return true;
  const providerLimit = readRecord(item.providerLimit);
  if (providerLimit && ((runId && readString(providerLimit.runId) === runId) || (agentId && readString(providerLimit.agentId) === agentId))) return true;
  const sourceKind = readString(item.sourceKind);
  return Boolean(agentId && (sourceKind === "failed_run" || sourceKind === "agent_error_alert" || subjectKind === "agent") && (subjectId === agentId || readString(metadata?.agentId) === agentId));
}

/** Whether a `heartbeat.run.status` event can create or update an active attention card. */
export function shouldRefreshAttentionForHeartbeatRun(queryClient: Pick<QueryClient, "getQueriesData">, companyId: string, payload: Record<string, unknown>): boolean {
  const status = readString(payload.status);
  if (!status) return false;
  if (ATTENTION_FAILURE_OR_RETRY_RUN_STATUSES.has(status)) return true;
  if (!ATTENTION_TRACKED_RUN_STATUSES.has(status)) return false;
  const issueId = readString(payload.issueId);
  const agentId = readString(payload.agentId);
  const runId = readString(payload.runId);
  if ((!issueId && !agentId && !runId) || typeof queryClient.getQueriesData !== "function") return false;
  for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: queryKeys.attention(companyId) })) {
    if (queryKey[2] === "history" || queryKey[3] === "run-history") continue;
    const record = readRecord(data);
    if (!record) continue;
    if (Array.isArray(record.items) && record.items.some((e) => { const item = readRecord(e); return item !== null && attentionItemMatchesHeartbeatRun(item, issueId, agentId, runId); })) return true;
    if (issueId && Array.isArray(record.taskIds) && record.taskIds.includes(issueId)) return true;
  }
  return false;
}

function isIssueCloseOrReopen(details: Record<string, unknown> | null): boolean {
  if (!details) return false;
  if (details.reopened === true) return true;
  return [readString(details.status), readString(details.statusFrom), readString(readRecord(details._previous)?.status)]
    .some((s) => s !== null && ATTENTION_CLOSED_STATUSES.has(s));
}

function conversationResetMayExpireAttention(queryClient: Pick<QueryClient, "getQueriesData"> | undefined, companyId: string, entityId: string | null, details: Record<string, unknown> | null): boolean {
  if (details && Array.isArray(details.expiredInteractionIds)) return details.expiredInteractionIds.length > 0;
  if (!entityId || !queryClient || typeof queryClient.getQueriesData !== "function") return false;
  for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: ["issues", "pending-questions"] })) {
    if (readString(queryKey[2]) === entityId && Array.isArray(data) && data.length > 0) return true;
  }
  for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: queryKeys.attention(companyId) })) {
    if (queryKey[2] === "history" || queryKey[3] === "run-history") continue;
    const items = readRecord(data)?.items;
    if (Array.isArray(items) && items.some((e) => { const item = readRecord(e); return item !== null && attentionItemMatchesHeartbeatRun(item, entityId, null, null); })) return true;
  }
  return false;
}

export interface DecisionProjectionActivityDecision {
  decisionProjectionChanged: boolean;
  immediate: boolean;
  includeHistory: boolean;
}

/** Single classifier for decision-projection activity events (projection, immediacy, history). */
export function classifyDecisionProjectionActivity(
  payload: Record<string, unknown>,
  currentActor: { userId: string | null; agentId: string | null },
  boardDecisionActions: ReadonlySet<string>,
  options?: { queryClient?: Pick<QueryClient, "getQueriesData">; companyId?: string },
): DecisionProjectionActivityDecision {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  const action = readString(payload.action);
  const actorType = readString(payload.actorType);
  const actorId = readString(payload.actorId);
  const details = readRecord(payload.details);

  if (action === "issue.conversation_session_started") {
    const expired = options?.companyId
      ? conversationResetMayExpireAttention(options.queryClient, options.companyId, entityId, details)
      : Boolean(details && Array.isArray(details.expiredInteractionIds) && details.expiredInteractionIds.length > 0);
    return { decisionProjectionChanged: expired, immediate: expired, includeHistory: expired };
  }

  const isThreadInteraction = Boolean(action?.startsWith("issue.thread_interaction_"));
  const isTriage = Boolean(action && ATTENTION_TRIAGE_ACTIONS.has(action)) || Boolean(action?.startsWith("attention."));
  const isImmediateEntity = Boolean(entityType && ATTENTION_IMMEDIATE_ENTITIES.has(entityType));
  const hasHandledReceipt = typeof details?.handledForUserId === "string";
  const isIssueProjection = (action !== null && ATTENTION_BACKGROUND_ISSUE_ACTIONS.has(action)) || (entityType === "issue" && action !== null && boardDecisionActions.has(action));

  if (!(isImmediateEntity || isTriage || hasHandledReceipt || isThreadInteraction || isIssueProjection)) {
    return { decisionProjectionChanged: false, immediate: false, includeHistory: false };
  }

  const ownUserActivity = actorType === "user" && !!currentActor.userId && actorId === currentActor.userId;
  const immediate = isImmediateEntity || isTriage || hasHandledReceipt || isThreadInteraction || ownUserActivity || isDirectAttentionLiveEvent({ type: "activity.logged", payload }, currentActor);
  const includeHistory =
    entityType === "decision" ||
    (entityType === "approval" && action !== "approval.created") ||
    (entityType === "join_request" && action !== "join_request.created") ||
    (entityType === "budget_incident" && (action === "budget.incident_resolved" || Boolean(action?.includes("resolved")))) ||
    isTriage || hasHandledReceipt ||
    (isThreadInteraction && action !== "issue.thread_interaction_created" && action !== "issue.thread_interaction_updated") ||
    action === "issue.recovery_action_resolved" || action === "issue.provider_limit_retry_settled" ||
    (entityType === "issue" && (action === "issue.deleted" || (action !== null && ATTENTION_HISTORY_BOARD_ACTIONS.has(action)) || (action === "issue.updated" && isIssueCloseOrReopen(details))));

  return { decisionProjectionChanged: true, immediate, includeHistory };
}

function panelItemsContainIssue(items: unknown[], issueId: string): boolean {
  return items.some((entry) => {
    const r = readRecord(entry);
    if (!r) return false;
    if (readString(r.id) === issueId || readString(r.identifier) === issueId || readString(r.issueId) === issueId || readString(r.issueIdentifier) === issueId) return true;
    const rel = readRecord(r.relatedIssue);
    if (rel && (readString(rel.id) === issueId || readString(rel.identifier) === issueId)) return true;
    const sub = readRecord(r.subject);
    return sub !== null && (readString(sub.id) === issueId || readString(readRecord(sub.metadata)?.issueId) === issueId);
  });
}

function cachedChatPanelTracksIssue(data: unknown, issueId: string): boolean {
  if (Array.isArray(data)) return panelItemsContainIssue(data, issueId);
  const r = readRecord(data);
  if (!r) return false;
  if (Array.isArray(r.items) && panelItemsContainIssue(r.items, issueId)) return true;
  return Array.isArray(r.pages) && r.pages.some((p) => { const items = readRecord(p)?.items; return Array.isArray(items) && panelItemsContainIssue(items, issueId); });
}

/** Scope chat decision-panel invalidations only when the owning chat is proven. */
export function resolveTargetChatIdsForDecisionPanels(
  queryClient: Pick<QueryClient, "getQueriesData">,
  payload: Record<string, unknown>,
  subtaskParents?: string[],
): { scoped: boolean; chatIds: Set<string> } {
  const entityType = readString(payload.entityType);
  const entityId = readString(payload.entityId);
  const action = readString(payload.action);
  const details = readRecord(payload.details);
  const chatIds = new Set<string>();

  if (action === "issue.conversation_session_started" && entityId) {
    chatIds.add(entityId);
    return { scoped: true, chatIds };
  }

  const conversationIssueId = readString(details?.conversationIssueId);
  if (conversationIssueId) chatIds.add(conversationIssueId);

  const candidateIssueId = entityType === "issue" ? entityId : readString(details?.issueId);
  const cachedChatIds = new Set<string>();
  if (typeof queryClient.getQueriesData === "function") {
    for (const kind of CHAT_DECISION_PANEL_KINDS) {
      for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: ["issues", kind] })) {
        const chatIssueId = readString(queryKey[2]);
        if (!chatIssueId) continue;
        cachedChatIds.add(chatIssueId);
        if (candidateIssueId && (chatIssueId === candidateIssueId || cachedChatPanelTracksIssue(data, candidateIssueId))) chatIds.add(chatIssueId);
      }
    }
  }

  // Only treat parentId / recentSubtaskParentIds as a target chat when that parent is itself a cached chat.
  const parentId = readString(details?.parentId);
  if (parentId && cachedChatIds.has(parentId)) chatIds.add(parentId);
  if (subtaskParents) {
    for (const id of subtaskParents) if (id && cachedChatIds.has(id)) chatIds.add(id);
  }
  return { scoped: chatIds.size > 0, chatIds };
}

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
    queryKeys.issues.listMineByMe(companyId),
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
  runWithVisibleRowDetailInvalidationDispatch(queryClient, companyId, issueId, () => {
    if (!issueId) {
      queryClient.invalidateQueries({ queryKey: prefix });
      return;
    }
    for (const query of queryClient.getQueryCache().findAll({ queryKey: prefix })) {
      const visibleIds = query.queryKey[3];
      if (Array.isArray(visibleIds) && visibleIds.includes(issueId)) {
        queryClient.invalidateQueries({ queryKey: query.queryKey, exact: true });
      }
    }
  });
}

function hasCachedCompanyIssues(queryClient: Pick<QueryClient, "getQueriesData">, companyId: string): boolean {
  if (typeof queryClient.getQueriesData !== "function") return false;
  const skipped = [
    queryKeys.issues.labels(companyId),
    queryKeys.issues.onboardingFirstTask(companyId),
    queryKeys.issues.starPromptDone(companyId),
    [...queryKeys.issues.list(companyId), "visible-row-details"] as const,
  ];
  for (const [queryKey, data] of queryClient.getQueriesData({ queryKey: queryKeys.issues.list(companyId) })) {
    if (skipped.some((prefix) => startsWithQueryKey(queryKey, prefix))) continue;
    if (Array.isArray(data) && data.length > 0) return true;
    const record = readRecord(data);
    if (!record) continue;
    if (Array.isArray(record.issues) && record.issues.length > 0) return true;
    if (Array.isArray(record.pages) && record.pages.some((p) => Array.isArray(p) && p.length > 0)) return true;
  }
  return false;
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
  if (cached.length === 0) {
    return action === "issue.created" && !hasCachedCompanyIssues(queryClient, companyId);
  }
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

export type InboxMineRefreshUrgency = "none" | "calm" | "ambient";

const FAILURE_OR_RETRY_RUN_STATUSES = new Set([
  "scheduled_retry",
  "failed",
  "timed_out",
  "cancelled",
]);

const SERVER_TOAST_ELIGIBLE_ISSUE_ACTIONS = new Set([
  "issue.created",
  "issue.updated",
  "issue.comment_added",
]);

/**
 * Narrow set of high-frequency issue-scoped actions that, when performed by a
 * *different* actor on an untracked task, cannot add that task to this viewer's
 * Mine participation (`touchedByUserCondition` in
 * `server/src/services/issue-participation.ts`: human creator, `assigneeUserId`,
 * pending user-addressed interaction, viewer's own activity, or viewer's own
 * direct comment).
 *
 * Unknown or unlisted actions deliberately fall through to the 60-second
 * `"calm"` lane so new server participation rules never silently stall.
 */
const NON_PARTICIPATION_UNTRACKED_ISSUE_ACTIONS = new Set([
  "issue.checked_out",
  "issue.checkout",
  "issue.released",
  "issue.deleted",
  "issue.comment_cancelled",
  "issue.thread_interaction_updated",
  "issue.thread_interaction_resolved",
  "issue.thread_interaction_expired",
  "board.comment.posted",
]);

function isNonParticipationUntrackedIssueAction(action: string | null): boolean {
  if (!action) return false;
  return (
    NON_PARTICIPATION_UNTRACKED_ISSUE_ACTIONS.has(action) ||
    action.startsWith("issue.document_") ||
    action.startsWith("issue.attachment_") ||
    action.startsWith("issue.work_product_") ||
    action.startsWith("browser.")
  );
}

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

const INBOX_MINE_PAGE_SIZE = 100;

interface CachedInboxMineIssue {
  id?: string;
  identifier?: string | null;
  interruption?: unknown;
}

interface CachedInboxMineState {
  snapshots: InboxMineSnapshot[];
  olderPageIssues: CachedInboxMineIssue[];
  hasTruncatedPages: boolean;
}

function readCachedInboxMineState(
  queryClient: Pick<QueryClient, "getQueriesData">,
  companyId: string,
): CachedInboxMineState | null {
  if (typeof queryClient.getQueriesData !== "function") return null;
  const snapshots = queryClient
    .getQueriesData<InboxMineSnapshot>({ queryKey: [...queryKeys.issues.list(companyId), "mine-context"] })
    .map(([, data]) => data)
    .filter((data): data is InboxMineSnapshot => !!data && Array.isArray(data.issues));
  if (snapshots.length === 0) return null;

  const olderPagesByUser = new Map<string, Array<{ offset: number; issues: CachedInboxMineIssue[] }>>();
  const olderPageIssues: CachedInboxMineIssue[] = [];
  for (const [queryKey, data] of queryClient.getQueriesData<CachedInboxMineIssue[]>({
    queryKey: queryKeys.issues.listMineByMe(companyId),
  })) {
    if (!Array.isArray(data)) continue;
    const parsedOlderPage = parseMineOlderPageKey(companyId, queryKey);
    if (!parsedOlderPage) continue;
    olderPageIssues.push(...data);
    const userBucket = parsedOlderPage.userId ?? "";
    const pages = olderPagesByUser.get(userBucket) ?? [];
    pages.push({ offset: parsedOlderPage.offset, issues: data });
    olderPagesByUser.set(userBucket, pages);
  }

  const hasTruncatedPages = snapshots.some((snapshot) => {
    if (snapshot.issues.length < INBOX_MINE_PAGE_SIZE) return false;
    const olderPages = olderPagesByUser.get(snapshot.userId) ?? olderPagesByUser.get("") ?? [];
    if (olderPages.length === 0) return true;
    let lastPage = olderPages[0]!;
    for (const page of olderPages) {
      if (page.offset > lastPage.offset) lastPage = page;
    }
    return lastPage.issues.length >= INBOX_MINE_PAGE_SIZE;
  });

  return { snapshots, olderPageIssues, hasTruncatedPages };
}

function snapshotTracksIssue(snapshot: InboxMineSnapshot, issueId: string): boolean {
  return (
    snapshot.issues.some((issue) => issue.id === issueId || issue.identifier === issueId) ||
    (Array.isArray(snapshot.contextIssues) &&
      snapshot.contextIssues.some((issue) => issue.id === issueId || issue.identifier === issueId)) ||
    (Array.isArray(snapshot.failureIssueIds) && snapshot.failureIssueIds.includes(issueId)) ||
    (Array.isArray(snapshot.failureRuns) &&
      snapshot.failureRuns.some((run) => readHeartbeatRunIssueId(run) === issueId))
  );
}

function stateTracksIssue(state: CachedInboxMineState, issueId: string): boolean {
  return (
    state.snapshots.some((snapshot) => snapshotTracksIssue(snapshot, issueId)) ||
    state.olderPageIssues.some((issue) => issue.id === issueId || issue.identifier === issueId)
  );
}

function stateTracksParent(state: CachedInboxMineState, parentSet: ReadonlySet<string>): boolean {
  return (
    state.snapshots.some((snapshot) => snapshot.issues.some((issue) => parentSet.has(issue.id))) ||
    state.olderPageIssues.some((issue) => typeof issue.id === "string" && parentSet.has(issue.id))
  );
}

function stateHasInterruptedIssue(state: CachedInboxMineState, issueId: string): boolean {
  return (
    state.snapshots.some((snapshot) =>
      snapshot.issues.some((issue) => issue.id === issueId && issue.interruption != null),
    ) ||
    state.olderPageIssues.some((issue) => issue.id === issueId && issue.interruption != null)
  );
}

function readSubtaskParentIds(payload: Record<string, unknown>): string[] | undefined {
  return Array.isArray(payload.recentSubtaskParentIds)
    ? payload.recentSubtaskParentIds.filter((id): id is string => typeof id === "string")
    : undefined;
}

/**
 * Classify how urgently an `activity.logged` event (`entityType === "issue"`)
 * should refresh the cached combined Mine inbox (`GET /companies/:id/inbox/mine`
 * and any loaded paginated older pages):
 * - `"ambient"`: tracked Mine/context/failure/older-page task, Mine subtask,
 *   own user activity, server-confirmed `toastEligible: true`, explicit viewer
 *   reference in details, or no cached Mine snapshot yet.
 * - `"none"`: provably unrelated background company chatter (untracked task,
 *   not a Mine subtask, not own actor, and either server-confirmed
 *   `toastEligible: false` on create/update/comment — which checks full DB
 *   participation beyond page 1 — or a non-participation lifecycle/content
 *   action when all Mine pages are already loaded).
 * - `"calm"`: untracked task where stripped authenticated details or unloaded
 *   older Mine pages (`hasTruncatedPages`) mean the task could still enter or
 *   re-order the first page (e.g. `issue.thread_interaction_created`,
 *   `issue.status_decision_recorded`, `board.task.assigned`, non-toast actions
 *   on a truncated Mine list, or events missing `recentSubtaskParentIds`/`toastEligible`).
 */
export function classifyInboxMineActivityRefresh(
  queryClient: Pick<QueryClient, "getQueriesData">,
  companyId: string,
  payload: Record<string, unknown>,
  currentActor: { userId: string | null; agentId: string | null },
  options?: { toastEligible?: boolean },
): InboxMineRefreshUrgency {
  const state = readCachedInboxMineState(queryClient, companyId);
  if (!state) return "ambient";

  const entityId = readString(payload.entityId);
  const action = readString(payload.action);
  const actorType = readString(payload.actorType);
  const actorId = readString(payload.actorId);
  const details = readRecord(payload.details);
  const currentUserId = currentActor.userId;

  const ownActorActivity =
    (actorType === "user" && !!currentUserId && actorId === currentUserId) ||
    (actorType === "agent" && !!currentActor.agentId && actorId === currentActor.agentId);
  if (ownActorActivity || options?.toastEligible === true) return "ambient";

  if (
    currentUserId &&
    details &&
    (readString(details.assigneeUserId) === currentUserId ||
      readString(details.userId) === currentUserId ||
      readString(details.handledForUserId) === currentUserId ||
      readString(details.conversationUserId) === currentUserId ||
      readString(details.transferredToUserId) === currentUserId ||
      readString(details.claimedByUserId) === currentUserId)
  ) {
    return "ambient";
  }

  if (entityId && stateTracksIssue(state, entityId)) {
    return "ambient";
  }

  const parentIds = readSubtaskParentIds(payload);
  if (parentIds && parentIds.length > 0) {
    const parentSet = new Set(parentIds);
    if (stateTracksParent(state, parentSet)) {
      return "ambient";
    }
  }

  if (!parentIds) return "calm";

  if (action && SERVER_TOAST_ELIGIBLE_ISSUE_ACTIONS.has(action)) {
    // Server `taskToastEligible` evaluates `touchedByUserCondition` against the
    // full database (not just page 1), so `toastEligible === false` remains
    // authoritative even when the Mine list spans multiple pages.
    return options?.toastEligible === false ? "none" : "calm";
  }

  if (isNonParticipationUntrackedIssueAction(action)) {
    // When the Mine list is truncated past the loaded page boundary, an
    // uncached older Mine task (e.g. rank #101+) can still be checked out or
    // updated and move onto page 1, so fall back to the 60s calm lane instead
    // of dropping the refresh.
    return state.hasTruncatedPages ? "calm" : "none";
  }

  return "calm";
}

/**
 * Classify how urgently a heartbeat run lifecycle event (`heartbeat.run.queued`
 * or `heartbeat.run.status`) should refresh the cached combined Mine inbox
 * (`GET /companies/:id/inbox/mine` and loaded older pages). Live running
 * indicators on Mine rows come from `liveRuns(companyId)`, not `inbox/mine`.
 */
export function classifyInboxMineHeartbeatRefresh(
  queryClient: Pick<QueryClient, "getQueriesData">,
  companyId: string,
  payload: Record<string, unknown>,
  eventType: "heartbeat.run.queued" | "heartbeat.run.status" = "heartbeat.run.status",
  options?: { toastEligible?: boolean },
): InboxMineRefreshUrgency {
  const status = readString(payload.status) ?? (eventType === "heartbeat.run.queued" ? "queued" : null);
  const state = readCachedInboxMineState(queryClient, companyId);
  if (!state) return "ambient";

  const agentId = readString(payload.agentId);
  const issueId = readString(payload.issueId);
  const parentIds = readSubtaskParentIds(payload);

  const matchesFailureRun = state.snapshots.some((snapshot) =>
    Array.isArray(snapshot.failureRuns) && snapshot.failureRuns.some((run) =>
      (agentId !== null && run.agentId === agentId) ||
      (issueId !== null && readHeartbeatRunIssueId(run) === issueId),
    ),
  );
  if (matchesFailureRun || options?.toastEligible === true) return "ambient";

  // `heartbeat.run.queued` from the server omits `issueId`, and `queued` run
  // status ticks drive live indicators via `liveRuns` rather than `inbox/mine`.
  if ((eventType === "heartbeat.run.queued" && !issueId) || status === "queued") {
    return "none";
  }

  if (!parentIds) return "ambient";
  const parentSet = new Set(parentIds);
  if (parentSet.size > 0 && stateTracksParent(state, parentSet)) return "ambient";

  const issueInMine = issueId !== null && stateTracksIssue(state, issueId);

  if (status === "running") {
    return issueId !== null && stateHasInterruptedIssue(state, issueId) ? "ambient" : "none";
  }

  if (status === "succeeded" || status === "interrupted") {
    if (issueInMine) return "ambient";
    return state.hasTruncatedPages ? "calm" : "none";
  }

  if (status === "failed" || status === "timed_out" || status === "scheduled_retry") {
    if (issueInMine || !issueId) return "ambient";
    // When `toastEligible` is explicitly `false` (either server-proved outside
    // Mine for `failed`/`timed_out`, or not computed by `taskToastEligible` for
    // `scheduled_retry`), space untracked refreshes on the 60s calm lane rather
    // than dropping them or hammering every 10s.
    return options?.toastEligible === false ? "calm" : "ambient";
  }

  if (status === "cancelled") {
    if (issueInMine || !issueId) return "ambient";
    // `taskToastEligible` checks full-DB Mine participation for `cancelled`,
    // and `latestFailedRunsByAgent` excludes `cancelled`.
    return options?.toastEligible === false ? "none" : "ambient";
  }

  if (status && FAILURE_OR_RETRY_RUN_STATUSES.has(status)) return "ambient";
  return issueInMine ? "ambient" : "calm";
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
  options?: { toastEligible?: boolean },
): boolean {
  return classifyInboxMineHeartbeatRefresh(queryClient, companyId, payload, eventType, options) !== "none";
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
    startsWithQueryKey(queryKey, queryKeys.access.currentBoardAccess) ||
    startsWithQueryKey(queryKey, queryKeys.companies.all) ||
    startsWithQueryKey(queryKey, ["primary-agent", companyId]) ||
    startsWithQueryKey(queryKey, queryKeys.cloudInference.status(companyId)) ||
    startsWithQueryKey(queryKey, queryKeys.resourceMemberships.mine(companyId)) ||
    startsWithQueryKey(queryKey, queryKeys.projects.all(companyId)) ||
    startsWithQueryKey(queryKey, ["approvals", companyId]) ||
    startsWithQueryKey(queryKey, queryKeys.access.joinRequests(companyId)) ||
    startsWithQueryKey(queryKey, queryKeys.inboxDismissals(companyId)) ||
    startsWithQueryKey(queryKey, queryKeys.recentTasks.all(companyId)) ||
    startsWithQueryKey(queryKey, ["tools", companyId]) ||
    startsWithQueryKey(queryKey, ["tools", "connection"]) ||
    startsWithQueryKey(queryKey, ["tools", "gateways", companyId]) ||
    startsWithQueryKey(queryKey, ["issues", "live-runs"]) ||
    startsWithQueryKey(queryKey, ["issues", "active-run"]) ||
    // Freshly bootstrapped first-frame chat reads (seeded by chat-bootstrap or
    // by-prefix/.../bootstrap) do not need an immediate redundant refetch when
    // the initial WebSocket opens milliseconds later. Reconnects, tab returns,
    // restored saved reads, stale reads (>= INITIAL_HEALTHY_OPEN_FRESH_MS), and
    // full issue detail (`["issues", "detail", ref]`) still reconcile.
    (queryKey[0] === "issues" && queryKey[1] === "detail" && queryKey.length === 4 && queryKey[3] === "core") ||
    (queryKey[0] === "issues" && queryKey[1] === "comments" && queryKey.length === 4 && queryKey[3] === "recent") ||
    (queryKey[0] === "issues" && queryKey[1] === "activity" && queryKey.length === 4 && queryKey[3] === "recent") ||
    (queryKey[0] === "issues" && queryKey[1] === "runs" && queryKey.length === 4 && queryKey[3] === "recent-window") ||
    startsWithQueryKey(queryKey, ["issues", "comment-inputs"]) ||
    startsWithQueryKey(queryKey, ["issues", "interactions"]) ||
    startsWithQueryKey(queryKey, ["issues", "attachments"]) ||
    startsWithQueryKey(queryKey, ["issues", "work-products"]) ||
    (queryKey[0] === "issues" && queryKey[1] === "documents" && queryKey.length === 4 && queryKey[3] === "plan") ||
    startsWithQueryKey(queryKey, ["issues", "decision-receipts"]) ||
    startsWithQueryKey(queryKey, ["issues", "chat-handoffs"]) ||
    startsWithQueryKey(queryKey, ["issues", "pending-questions"]) ||
    startsWithQueryKey(queryKey, ["agents", "detail"]) ||
    startsWithQueryKey(queryKey, queryKeys.routines.historyPrefix(companyId)) ||
    startsWithQueryKey(queryKey, ["plugin-chat-embeds"]) ||
    // Paginated historical feeds (like routines history and tool audit) are not
    // pushed by incremental WS events; skipping the initial-open blanket
    // invalidation avoids duplicating a mount fetch while reconnects, tab
    // returns, stale reads (>= INITIAL_HEALTHY_OPEN_FRESH_MS), and restored
    // reads still reconcile.
    startsWithQueryKey(queryKey, ["audit", companyId]) ||
    startsWithQueryKey(queryKey, ["artifacts", companyId]) ||
    (queryKey[0] === "records" && queryKey[1] === companyId && (queryKey[2] === "databases" || queryKey[2] === "database" || queryKey[2] === "query" || queryKey[2] === "list"))
  );
}

/**
 * Predicate for the first healthy socket open right after mount (never for
 * reconnects or tab returns). Keeps per-entity and stale queries reconciled
 * across the read-before-subscribe gap while skipping static, derived,
 * in-flight, and freshly booted company-wide or attention reads.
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
