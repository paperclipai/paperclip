import { userDisplayName } from "./user-display-name.js";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  approvals,
  authUsers,
  chatConversations,
  chatEndpoints,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  toolActionDeliveries,
  toolActionRequests,
  type Db,
} from "@paperclipai/db";
import type {
  IssueReviewAttention,
  IssueReviewAttentionPath,
} from "@paperclipai/shared";
import type {
  AttentionReadSpanAttributes,
  AttentionReviewLivenessSubPhase,
  AttentionReviewLivenessTracer,
} from "./attention-read-timing.js";
import {
  ISSUE_BATCH_CHUNK_CONCURRENCY,
  mapWithConcurrency,
} from "./issue-comment-stats.js";
import { issueThreadInteractionAttentionAgentAllowed } from "./issue-thread-interaction-resolution.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import {
  createExternalReviewWaitReader,
  type ExternalReviewWaitReader,
} from "./native-runtime/external-review-wait.js";
import {
  classifyIssueGraphLiveness,
  createIssueReviewPathClassifier,
  type IssueGraphLivenessInput,
} from "./recovery/issue-graph-liveness.js";
import {
  parseIssueGraphLivenessIncidentKey,
  RECOVERY_ORIGIN_KINDS,
} from "./recovery/origins.js";
import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";

const REVIEW_ATTENTION_ISSUE_CHUNK_SIZE = 500;
const TOOL_ACTION_RESPONSE_PREFIX = "tool-action-response:";
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type IssueRow = typeof issues.$inferSelect;

export type IssueReviewAttentionInput = Pick<
  IssueRow,
  "id" | "companyId" | "status"
> & {
  externalConversationState?: "active" | "waiting" | null;
  lastStatusDecisionId?: string | null;
  assigneeAgentId?: string | null;
};

export type ReviewAttentionAgentRow = {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title?: string | null;
  status: string;
  reportsTo: string | null;
};

type SelectedReviewIssue = {
  id: string;
  companyId: string;
  identifier: string | null;
  title: string;
  status: string;
  projectId?: string | null;
  goalId?: string | null;
  parentId?: string | null;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  createdByAgentId: string | null;
  createdByUserId?: string | null;
  conversationAgentId: string | null;
  conversationUserId: string | null;
  conversationState: "active" | "waiting" | null;
  executionRunId?: string | null;
  executionPolicy: Record<string, unknown> | null;
  executionState: Record<string, unknown> | null;
  monitorNextCheckAt: Date | null;
  monitorAttemptCount: number | null;
  lastStatusDecisionId: string | null;
  updatedAt: Date;
};

export type PreloadedReviewAttentionIssue = SelectedReviewIssue & {
  externalConversationState: "active" | "waiting" | null;
};

export type ReviewAttentionFactRow = {
  id: string;
  companyId: string;
  issueId: string;
  status: string;
  createdAt: Date;
};

export type ListReviewAttentionOptions = {
  readExternalReviewWaits?: ExternalReviewWaitReader;
  traceSubPhase?: AttentionReviewLivenessTracer;
  /**
   * Optional facts already loaded in the same attention read pass.
   * Callers supply complete company/review-scoped fact sets loaded under the
   * same visibility and read predicates, and `listIssueReviewAttentionMap`
   * applies its own review-id and status filters to them.
   */
  preloaded?: {
    reviewIssues?: readonly PreloadedReviewAttentionIssue[];
    agents?: readonly ReviewAttentionAgentRow[];
    /** Complete active/escalated recovery actions for the company. */
    activeRecoveryActions?: readonly ReviewAttentionFactRow[];
    /** Complete pending or revision_requested linked approvals for the review set. */
    pendingOrRevisionApprovals?: readonly ReviewAttentionFactRow[];
  };
};

type ReviewAttentionDb = Pick<Db, "select" | "selectDistinct">;

// What the review classification reads of a task. It never reads the
// description, so a request for many reviews does not load every task body.
const reviewAttentionIssueSelect = {
  id: issues.id,
  companyId: issues.companyId,
  identifier: issues.identifier,
  title: issues.title,
  status: issues.status,
  projectId: issues.projectId,
  goalId: issues.goalId,
  parentId: issues.parentId,
  assigneeAgentId: issues.assigneeAgentId,
  assigneeUserId: issues.assigneeUserId,
  createdByAgentId: issues.createdByAgentId,
  createdByUserId: issues.createdByUserId,
  conversationAgentId: issues.conversationAgentId,
  conversationUserId: issues.conversationUserId,
  conversationState: issues.conversationState,
  executionRunId: issues.executionRunId,
  executionPolicy: issues.executionPolicy,
  executionState: issues.executionState,
  monitorNextCheckAt: issues.monitorNextCheckAt,
  monitorAttemptCount: issues.monitorAttemptCount,
  lastStatusDecisionId: issues.lastStatusDecisionId,
  updatedAt: issues.updatedAt,
};

function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

function chunkList<T>(values: T[], size: number): T[][] {
  if (values.length === 0) return [];
  const chunks: T[][] = [];
  for (let i = 0; i < values.length; i += size) {
    chunks.push(values.slice(i, i + size));
  }
  return chunks;
}

function reviewPathLabel(
  kind: IssueReviewAttentionPath["kind"],
  detail?: string | null,
) {
  switch (kind) {
    case "execution_participant":
      return "Execution review participant";
    case "interaction":
      return detail
        ? `Pending ${detail.replaceAll("_", " ")}`
        : "Pending issue interaction";
    case "approval":
      return "Linked approval";
    case "monitor":
      return "Scheduled review monitor";
    case "external_response":
      return "Waiting for an external update";
    case "human_reviewer":
      return "Human reviewer";
    case "active_run":
      return "Active review run";
    case "queued_wake":
      return detail
        ? `Queued ${detail.replaceAll("_", " ")} wake`
        : "Queued review wake";
    case "recovery":
      return "Open review recovery";
  }
}

export function reviewAttentionNone(): IssueReviewAttention {
  return { state: "none", paths: [], reason: null };
}

/**
 * Scalar preconditions matching `SLACK_WAITING_SCALAR_PRECONDITIONS` in
 * `slack-conversation-state.ts`. Rows failing any precondition cannot evaluate
 * `externalConversationStateSql()` to `'waiting'`.
 */
function meetsSlackWaitingScalarPreconditions(issue: SelectedReviewIssue): boolean {
  if (issue.status !== "in_review") return false;
  if (!issue.assigneeAgentId) return false;
  if (issue.executionRunId !== null && issue.executionRunId !== undefined) return false;
  if (issue.monitorNextCheckAt !== null) return false;
  const executionState = parseObject(issue.executionState);
  const stateStatus = typeof executionState.status === "string" ? executionState.status : "";
  if (stateStatus === "pending" || stateStatus === "changes_requested") return false;
  const monitor = parseObject(executionState.monitor);
  const monitorStatus = typeof monitor.status === "string" ? monitor.status : "";
  if (monitorStatus === "scheduled" || monitorStatus === "triggered") return false;
  return true;
}

function parseToolActionContinuationRequestId(idempotencyKey: string | null | undefined): string | null {
  if (!idempotencyKey || !idempotencyKey.startsWith(TOOL_ACTION_RESPONSE_PREFIX)) return null;
  const requestId = idempotencyKey.slice(TOOL_ACTION_RESPONSE_PREFIX.length);
  return CANONICAL_UUID_RE.test(requestId) ? requestId : null;
}

async function excludeIdleSlackReviewIssues(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  unknownSlackRows: SelectedReviewIssue[],
): Promise<Set<string>> {
  const candidateIds = unknownSlackRows
    .filter(meetsSlackWaitingScalarPreconditions)
    .map((row) => row.id);
  if (candidateIds.length === 0) return new Set();

  // Pre-filter via `chat_conversations` + `chat_endpoints` so non-Slack issues
  // never execute the 15-subplan correlated `nonIdleSlackIssueCondition()`.
  const waitingChatRows = await dbOrTx
    .selectDistinct({ issueId: chatConversations.issueId })
    .from(chatConversations)
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.id, chatConversations.endpointId),
        eq(chatEndpoints.companyId, chatConversations.companyId),
      ),
    )
    .where(
      and(
        eq(chatConversations.companyId, companyId),
        sql`${chatConversations.issueId} = any(${sql.param(candidateIds)}::uuid[])`,
        sql`${chatConversations.state} = 'waiting'`,
        sql`${chatEndpoints.provider} IN ('slack', 'speko')`,
        sql`${chatEndpoints.status} IN ('active', 'verifying')`,
      ),
    );
  const waitingIssueIds = waitingChatRows
    .map((row) => row.issueId)
    .filter((id): id is string => Boolean(id));
  if (waitingIssueIds.length === 0) return new Set();

  const idleRows = await dbOrTx
    .select({ id: issues.id })
    .from(issues)
    .where(
      and(
        eq(issues.companyId, companyId),
        sql`${issues.id} = any(${sql.param(waitingIssueIds)}::uuid[])`,
        sql`not (${nonIdleSlackIssueCondition()})`,
      ),
    );
  return new Set(idleRows.map((row) => row.id));
}

function queryToolActionDeliveryCandidates(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  extraWhere: SQL | undefined,
) {
  return dbOrTx
    .select({
      id: toolActionDeliveries.actionRequestId,
      companyId: toolActionDeliveries.companyId,
      issueId: toolActionDeliveries.issueId,
      agentId: toolActionRequests.requestedByAgentId,
      createdAt: toolActionDeliveries.createdAt,
    })
    .from(toolActionDeliveries)
    .innerJoin(
      toolActionRequests,
      and(
        eq(toolActionRequests.id, toolActionDeliveries.actionRequestId),
        eq(toolActionRequests.companyId, companyId),
      ),
    )
    .innerJoin(
      issueThreadInteractions,
      and(
        eq(issueThreadInteractions.id, toolActionDeliveries.interactionId),
        eq(issueThreadInteractions.companyId, companyId),
      ),
    )
    .innerJoin(
      issues,
      and(
        eq(issues.id, toolActionDeliveries.issueId),
        eq(issues.companyId, companyId),
        eq(issues.assigneeAgentId, toolActionRequests.requestedByAgentId),
      ),
    )
    .innerJoin(
      agents,
      and(
        eq(agents.id, toolActionRequests.requestedByAgentId),
        eq(agents.companyId, companyId),
      ),
    )
    .where(and(eq(toolActionDeliveries.companyId, companyId), extraWhere));
}

type ActiveRunFact = {
  id: string;
  companyId: string;
  issueId: string | null;
  agentId: string;
  status: string;
  createdAt: Date;
};

type ActiveWakeFact = {
  id: string;
  companyId: string;
  issueId: string | null;
  agentId: string;
  status: string;
  reason: string | null;
  idempotencyKey: string | null;
  runId: string | null;
  createdAt: Date;
};

type ToolDeliveryCandidateFact = {
  id: string;
  companyId: string;
  issueId: string;
  agentId: string | null;
  createdAt: Date;
};

type RunLinkedToolWakeFact = {
  id: string;
  runId: string | null;
  idempotencyKey: string | null;
};

type InteractionFact = {
  id: string;
  companyId: string;
  issueId: string;
  status: string;
  kind: string;
  createdByAgentId: string | null;
  sourceRunId: string | null;
  addresseeAgentId: string | null;
  effectiveResolverPolicy: string;
  resolverPolicyProvenance: string;
  createdAt: Date;
};

type RecoveryIssueFact = {
  id: string;
  companyId: string;
  originKind: string | null;
  originId: string | null;
  status: string;
  createdAt: Date;
};

type UserNameFact = {
  id: string;
  name: string | null;
};

function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  }
  return [];
}

function parseJsonDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

function parseNullableJsonDate(value: string | Date | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

function collectReviewUserIds(reviewIssues: readonly SelectedReviewIssue[]): string[] {
  const userIds = new Set<string>();
  for (const issue of reviewIssues) {
    if (issue.assigneeUserId) userIds.add(issue.assigneeUserId);
    const participant = parseObject(issue.executionState).currentParticipant;
    if (
      participant &&
      typeof participant === "object" &&
      !Array.isArray(participant)
    ) {
      const userId = (participant as Record<string, unknown>).userId;
      if (typeof userId === "string") userIds.add(userId);
    }
  }
  return [...userIds];
}

async function resolveToolReviewContinuationPaths(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  activeReviewIds: string[],
  reviewIdSet: Set<string>,
  undeliveredRows: ToolDeliveryCandidateFact[],
  companyActiveRuns: ActiveRunFact[],
  companyActiveWakes: ActiveWakeFact[],
  runLinkedToolWakes: RunLinkedToolWakeFact[],
) {
  const listedExecutionIds = new Set<string>();
  for (const row of companyActiveRuns) {
    if (row.issueId !== null && reviewIdSet.has(row.issueId)) listedExecutionIds.add(row.id);
  }
  for (const row of companyActiveWakes) {
    if (row.issueId !== null && reviewIdSet.has(row.issueId)) listedExecutionIds.add(row.id);
  }

  const activeContinuationByRequestId = new Map<string, { wakeId: string; runId: string | null }>();
  for (const wake of companyActiveWakes) {
    const requestId = parseToolActionContinuationRequestId(wake.idempotencyKey);
    if (requestId && !activeContinuationByRequestId.has(requestId)) {
      activeContinuationByRequestId.set(requestId, { wakeId: wake.id, runId: wake.runId });
    }
  }
  for (const wake of runLinkedToolWakes) {
    const requestId = parseToolActionContinuationRequestId(wake.idempotencyKey);
    if (requestId && !activeContinuationByRequestId.has(requestId)) {
      activeContinuationByRequestId.set(requestId, { wakeId: wake.id, runId: wake.runId });
    }
  }

  const undeliveredByRequestId = new Set(undeliveredRows.map((row) => row.id));
  const extraContinuationRequestIds: string[] = [];
  for (const [requestId, continuation] of activeContinuationByRequestId) {
    if (undeliveredByRequestId.has(requestId)) continue;
    if (
      listedExecutionIds.has(continuation.wakeId) ||
      (continuation.runId && listedExecutionIds.has(continuation.runId))
    ) {
      continue;
    }
    extraContinuationRequestIds.push(requestId);
  }

  const deliveredContinuationRows = extraContinuationRequestIds.length > 0
    ? await queryToolActionDeliveryCandidates(
        dbOrTx,
        companyId,
        and(
          sql`${toolActionDeliveries.actionRequestId} = any(${sql.param(extraContinuationRequestIds)}::uuid[])`,
          sql`${toolActionRequests.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
        ),
      )
    : [];

  return [...undeliveredRows, ...deliveredContinuationRows]
    .map((row) => {
      const continuation = activeContinuationByRequestId.get(row.id);
      return {
        ...row,
        status: "queued",
        reason: "tool_action_review",
        continuationWakeId: continuation?.wakeId ?? null,
        continuationRunId: continuation?.runId ?? null,
      };
    })
    .filter(
      (row) =>
        !(row.continuationWakeId && listedExecutionIds.has(row.continuationWakeId)) &&
        !(row.continuationRunId && listedExecutionIds.has(row.continuationRunId)),
    );
}

async function loadConsolidatedReviewAttentionFacts(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  targetReviewIds: string[],
  options: {
    loadIssues: boolean;
    loadAgents: boolean;
    loadApprovals: boolean;
    loadRecoveryActions: boolean;
    knownUserIds?: string[];
  },
) {
  const emptyJson = sql<unknown>`'[]'::json`;
  const reviewIssuesCte = options.loadIssues
    ? sql`
        _review_issues as materialized (
          select
            ${issues.id} as "id",
            ${issues.companyId} as "companyId",
            ${issues.identifier} as "identifier",
            ${issues.title} as "title",
            ${issues.status} as "status",
            ${issues.projectId} as "projectId",
            ${issues.goalId} as "goalId",
            ${issues.parentId} as "parentId",
            ${issues.assigneeAgentId} as "assigneeAgentId",
            ${issues.assigneeUserId} as "assigneeUserId",
            ${issues.createdByAgentId} as "createdByAgentId",
            ${issues.createdByUserId} as "createdByUserId",
            ${issues.conversationAgentId} as "conversationAgentId",
            ${issues.conversationUserId} as "conversationUserId",
            ${issues.conversationState} as "conversationState",
            ${issues.executionRunId} as "executionRunId",
            ${issues.executionPolicy} as "executionPolicy",
            ${issues.executionState} as "executionState",
            ${issues.monitorNextCheckAt} as "monitorNextCheckAt",
            ${issues.monitorAttemptCount} as "monitorAttemptCount",
            ${issues.lastStatusDecisionId} as "lastStatusDecisionId",
            ${issues.updatedAt} as "updatedAt"
          from ${issues}
          where ${issues.companyId} = ${companyId}
            and ${issues.id} = any(${sql.param(targetReviewIds)}::uuid[])
        ),
      `
    : sql``;

  const reviewIssuesExpr = options.loadIssues
    ? sql`(select coalesce(json_agg(t), '[]'::json) from _review_issues t)`
    : emptyJson;

  const agentsExpr = options.loadAgents
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select
            ${agents.id} as "id",
            ${agents.companyId} as "companyId",
            ${agents.name} as "name",
            ${agents.role} as "role",
            ${agents.title} as "title",
            ${agents.status} as "status",
            ${agents.reportsTo} as "reportsTo"
          from ${agents}
          where ${agents.companyId} = ${companyId}
        ) t
      )`
    : emptyJson;

  const approvalsExpr = options.loadApprovals
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select
            approvals.id as "id",
            issue_approvals.company_id as "companyId",
            issue_approvals.issue_id as "issueId",
            approvals.status as "status",
            approvals.created_at as "createdAt"
          from issue_approvals
          inner join approvals on issue_approvals.approval_id = approvals.id
          where issue_approvals.company_id = ${companyId}
            and approvals.company_id = ${companyId}
            and approvals.status IN ('pending', 'revision_requested')
            and issue_approvals.issue_id = any(${sql.param(targetReviewIds)}::uuid[])
        ) t
      )`
    : emptyJson;

  const recoveryActionsExpr = options.loadRecoveryActions
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select
            ${issueRecoveryActions.id} as "id",
            ${issueRecoveryActions.companyId} as "companyId",
            ${issueRecoveryActions.sourceIssueId} as "issueId",
            ${issueRecoveryActions.status} as "status",
            ${issueRecoveryActions.createdAt} as "createdAt"
          from ${issueRecoveryActions}
          where ${issueRecoveryActions.companyId} = ${companyId}
            and ${issueRecoveryActions.status} IN ('active', 'escalated')
            and ${issueRecoveryActions.sourceIssueId} = any(${sql.param(targetReviewIds)}::uuid[])
        ) t
      )`
    : emptyJson;

  const usersExpr = options.loadIssues
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select ${authUsers.id} as "id", ${authUsers.name} as "name"
          from ${authUsers}
          where ${authUsers.id} in (
            select "assigneeUserId"
            from _review_issues
            where "assigneeUserId" is not null
            union
            select "executionState" -> 'currentParticipant' ->> 'userId'
            from _review_issues
            where jsonb_typeof("executionState") = 'object'
              and jsonb_typeof("executionState" -> 'currentParticipant') = 'object'
              and jsonb_typeof("executionState" -> 'currentParticipant' -> 'userId') = 'string'
          )
        ) t
      )`
    : options.knownUserIds && options.knownUserIds.length > 0
      ? sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select ${authUsers.id} as "id", ${authUsers.name} as "name"
            from ${authUsers}
            where ${authUsers.id} = any(${sql.param(options.knownUserIds)}::text[])
          ) t
        )`
      : emptyJson;

  const [bundle] = await dbOrTx
    .select({
      reviewIssues: sql<unknown>`_bundle."reviewIssues"`,
      activeRuns: sql<unknown>`_bundle."activeRuns"`,
      activeWakes: sql<unknown>`_bundle."activeWakes"`,
      undeliveredToolDeliveries: sql<unknown>`_bundle."undeliveredToolDeliveries"`,
      runLinkedToolWakes: sql<unknown>`_bundle."runLinkedToolWakes"`,
      agents: sql<unknown>`_bundle."agents"`,
      interactions: sql<unknown>`_bundle."interactions"`,
      approvals: sql<unknown>`_bundle."approvals"`,
      recoveryActions: sql<unknown>`_bundle."recoveryActions"`,
      recoveryIssues: sql<unknown>`_bundle."recoveryIssues"`,
      users: sql<unknown>`_bundle."users"`,
    })
    .from(sql`(
      with
        ${reviewIssuesCte}
        _active_runs as materialized (
          select
            ${heartbeatRuns.id} as "id",
            ${heartbeatRuns.companyId} as "companyId",
            coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') as "issueId",
            ${heartbeatRuns.agentId} as "agentId",
            ${heartbeatRuns.status} as "status",
            ${heartbeatRuns.createdAt} as "createdAt"
          from ${heartbeatRuns}
          where ${heartbeatRuns.companyId} = ${companyId}
            and ${heartbeatRuns.status} IN ('queued', 'running')
        )
      select
        ${reviewIssuesExpr} as "reviewIssues",
        (select coalesce(json_agg(t), '[]'::json) from _active_runs t) as "activeRuns",
        (
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              ${agentWakeupRequests.id} as "id",
              ${agentWakeupRequests.companyId} as "companyId",
              coalesce(
                ${agentWakeupRequests.payload} ->> 'issueId',
                ${agentWakeupRequests.payload} ->> 'taskId',
                ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
                ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
              ) as "issueId",
              ${agentWakeupRequests.agentId} as "agentId",
              ${agentWakeupRequests.status} as "status",
              ${agentWakeupRequests.reason} as "reason",
              ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
              ${agentWakeupRequests.runId} as "runId",
              ${agentWakeupRequests.requestedAt} as "createdAt"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
          ) t
        ) as "activeWakes",
        (
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              tool_action_deliveries.action_request_id as "id",
              tool_action_deliveries.company_id as "companyId",
              tool_action_deliveries.issue_id as "issueId",
              tool_action_requests.requested_by_agent_id as "agentId",
              tool_action_deliveries.created_at as "createdAt"
            from tool_action_deliveries
            inner join tool_action_requests
              on tool_action_requests.id = tool_action_deliveries.action_request_id
              and tool_action_requests.company_id = ${companyId}
            inner join issue_thread_interactions
              on issue_thread_interactions.id = tool_action_deliveries.interaction_id
              and issue_thread_interactions.company_id = ${companyId}
            inner join issues
              on issues.id = tool_action_deliveries.issue_id
              and issues.company_id = ${companyId}
              and issues.assignee_agent_id = tool_action_requests.requested_by_agent_id
            inner join agents
              on agents.id = tool_action_requests.requested_by_agent_id
              and agents.company_id = ${companyId}
            where tool_action_deliveries.company_id = ${companyId}
              and tool_action_deliveries.delivered_at is null
              and tool_action_requests.issue_id = any(${sql.param(targetReviewIds)}::uuid[])
              and issue_thread_interactions.status <> 'pending'
              and agents.status NOT IN ('paused', 'terminated', 'pending_approval')
          ) t
        ) as "undeliveredToolDeliveries",
        (
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              agent_wakeup_requests.id as "id",
              agent_wakeup_requests.run_id as "runId",
              agent_wakeup_requests.idempotency_key as "idempotencyKey"
            from _active_runs
            inner join agent_wakeup_requests
              on agent_wakeup_requests.company_id = ${companyId}
              and agent_wakeup_requests.run_id = _active_runs."id"
            where agent_wakeup_requests.idempotency_key LIKE 'tool-action-response:%'
              and agent_wakeup_requests.status NOT IN ('skipped', 'failed', 'cancelled')
          ) t
        ) as "runLinkedToolWakes",
        ${agentsExpr} as "agents",
        (
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              ${issueThreadInteractions.id} as "id",
              ${issueThreadInteractions.companyId} as "companyId",
              ${issueThreadInteractions.issueId} as "issueId",
              ${issueThreadInteractions.status} as "status",
              ${issueThreadInteractions.kind} as "kind",
              ${issueThreadInteractions.createdByAgentId} as "createdByAgentId",
              ${issueThreadInteractions.sourceRunId} as "sourceRunId",
              ${issueThreadInteractions.addresseeAgentId} as "addresseeAgentId",
              ${issueThreadInteractions.effectiveResolverPolicy} as "effectiveResolverPolicy",
              ${issueThreadInteractions.resolverPolicyProvenance} as "resolverPolicyProvenance",
              ${issueThreadInteractions.createdAt} as "createdAt"
            from ${issueThreadInteractions}
            where ${issueThreadInteractions.companyId} = ${companyId}
              and ${issueThreadInteractions.status} = 'pending'
              and ${issueThreadInteractions.issueId} = any(${sql.param(targetReviewIds)}::uuid[])
          ) t
        ) as "interactions",
        ${approvalsExpr} as "approvals",
        ${recoveryActionsExpr} as "recoveryActions",
        (
          select coalesce(json_agg(t), '[]'::json)
          from (
            (
              select
                ${issues.id} as "id",
                ${issues.companyId} as "companyId",
                ${issues.originKind} as "originKind",
                ${issues.originId} as "originId",
                ${issues.status} as "status",
                ${issues.createdAt} as "createdAt"
              from ${issues}
              where ${issues.companyId} = ${companyId}
                and ${issues.originKind} = 'stranded_issue_recovery'
                and ${issues.originId} is not null
                and ${issues.originId} = any(${sql.param(targetReviewIds)}::text[])
                and ${visibleIssueCondition()}
                and ${issues.status} NOT IN ('done', 'cancelled')
            )
            union all
            (
              select
                ${issues.id} as "id",
                ${issues.companyId} as "companyId",
                ${issues.originKind} as "originKind",
                ${issues.originId} as "originId",
                ${issues.status} as "status",
                ${issues.createdAt} as "createdAt"
              from ${issues}
              where ${issues.companyId} = ${companyId}
                and ${issues.originKind} = 'harness_liveness_escalation'
                and ${issues.originId} is not null
                and ${visibleIssueCondition()}
                and ${issues.status} NOT IN ('done', 'cancelled')
            )
          ) t
        ) as "recoveryIssues",
        ${usersExpr} as "users"
    ) as _bundle`);

  type RawIssue = Omit<SelectedReviewIssue, "monitorNextCheckAt" | "updatedAt"> & {
    monitorNextCheckAt: string | Date | null;
    updatedAt: string | Date;
  };
  type RawWithDate<T extends { createdAt: Date }> = Omit<T, "createdAt"> & { createdAt: string | Date };

  return {
    reviewIssues: parseJsonArray<RawIssue>(bundle?.reviewIssues).map((row) => ({
      ...row,
      monitorNextCheckAt: parseNullableJsonDate(row.monitorNextCheckAt),
      updatedAt: parseJsonDate(row.updatedAt),
    })),
    activeRuns: parseJsonArray<RawWithDate<ActiveRunFact>>(bundle?.activeRuns).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    activeWakes: parseJsonArray<RawWithDate<ActiveWakeFact>>(bundle?.activeWakes).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    undeliveredToolDeliveries: parseJsonArray<RawWithDate<ToolDeliveryCandidateFact>>(
      bundle?.undeliveredToolDeliveries,
    ).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    runLinkedToolWakes: parseJsonArray<RunLinkedToolWakeFact>(bundle?.runLinkedToolWakes),
    agents: parseJsonArray<ReviewAttentionAgentRow>(bundle?.agents),
    interactions: parseJsonArray<RawWithDate<InteractionFact>>(bundle?.interactions).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    approvals: parseJsonArray<RawWithDate<ReviewAttentionFactRow>>(bundle?.approvals).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    recoveryActions: parseJsonArray<RawWithDate<ReviewAttentionFactRow>>(
      bundle?.recoveryActions,
    ).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    recoveryIssues: parseJsonArray<RawWithDate<RecoveryIssueFact>>(bundle?.recoveryIssues).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    users: parseJsonArray<UserNameFact>(bundle?.users),
  };
}

export async function listIssueReviewAttentionMap(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  issueRows: IssueReviewAttentionInput[],
  readExternalReviewWaitsOrOptions?: ExternalReviewWaitReader | ListReviewAttentionOptions,
): Promise<Map<string, IssueReviewAttention>> {
  const options: ListReviewAttentionOptions =
    typeof readExternalReviewWaitsOrOptions === "function"
      ? { readExternalReviewWaits: readExternalReviewWaitsOrOptions }
      : (readExternalReviewWaitsOrOptions ?? {});
  const traceSubPhase = options.traceSubPhase;
  const runSubPhase = <T>(
    subPhase: AttentionReviewLivenessSubPhase,
    work: (setAttrs: (attrs: AttentionReadSpanAttributes) => void) => Promise<T>,
    attributes?: AttentionReadSpanAttributes,
  ): Promise<T> =>
    traceSubPhase ? traceSubPhase(subPhase, work, attributes) : work(() => undefined);

  const readExternalReviewWaits: ExternalReviewWaitReader =
    options.readExternalReviewWaits ??
    createExternalReviewWaitReader(
      dbOrTx as Db,
      companyId,
      undefined,
      traceSubPhase ? { traceSubPhase } : undefined,
    );

  const result = new Map<string, IssueReviewAttention>();
  for (const row of issueRows) result.set(row.id, reviewAttentionNone());

  const preloaded = options.preloaded;
  let reviewIssues: SelectedReviewIssue[] = [];
  let externalResponseWaits: Awaited<ReturnType<ExternalReviewWaitReader>> = [];
  let companyActiveRunRows: ActiveRunFact[] = [];
  let companyActiveWakeRows: ActiveWakeFact[] = [];
  let toolReviewContinuationPaths: Awaited<ReturnType<typeof resolveToolReviewContinuationPaths>> = [];
  let agentRows: ReviewAttentionAgentRow[] = [];
  let interactionRows: InteractionFact[] = [];
  let approvalRows: ReviewAttentionFactRow[] = [];
  let recoveryActionRows: ReviewAttentionFactRow[] = [];
  let recoveryIssueRows: RecoveryIssueFact[] = [];
  let userRows: UserNameFact[] = [];

  const loadIssuesByIds = async (targetIds: string[], unknownSlackIdSet: Set<string>) => {
    const reviewChunks = await mapWithConcurrency<string[], SelectedReviewIssue[]>(
      chunkList(targetIds, REVIEW_ATTENTION_ISSUE_CHUNK_SIZE),
      ISSUE_BATCH_CHUNK_CONCURRENCY,
      async (chunk) =>
        dbOrTx
          .select(reviewAttentionIssueSelect)
          .from(issues)
          .where(
            and(
              eq(issues.companyId, companyId),
              sql`${issues.id} = any(${sql.param(chunk)}::uuid[])`,
            ),
          ),
    );
    const fetched: SelectedReviewIssue[] = [];
    for (const rows of reviewChunks) fetched.push(...rows);
    if (unknownSlackIdSet.size === 0 || fetched.length === 0) {
      return fetched;
    }
    const unknownRows = fetched.filter((row) => unknownSlackIdSet.has(row.id));
    const idleSlackIds = await excludeIdleSlackReviewIssues(dbOrTx, companyId, unknownRows);
    return idleSlackIds.size > 0
      ? fetched.filter((row) => !idleSlackIds.has(row.id))
      : fetched;
  };

  if (!traceSubPhase) {
    let targetReviewIds: string[] = [];
    let loadIssuesInBundle = false;
    let earlyExternalWaitCandidateIds: string[] | null = null;

    if (preloaded?.reviewIssues) {
      for (const row of preloaded.reviewIssues) {
        if (row.companyId !== companyId || row.status !== "in_review") continue;
        if (row.externalConversationState === "waiting") continue;
        reviewIssues.push(row);
      }
      if (reviewIssues.length === 0) return result;
      targetReviewIds = reviewIssues.map((issue) => issue.id);
      earlyExternalWaitCandidateIds = reviewIssues
        .filter((issue) => issue.lastStatusDecisionId !== null && issue.assigneeAgentId !== null)
        .map((issue) => issue.id);
    } else {
      const knownNonWaitingReviewRows: IssueReviewAttentionInput[] = [];
      const unknownSlackReviewIds: string[] = [];
      for (const row of issueRows) {
        if (row.companyId !== companyId || row.status !== "in_review") continue;
        if (row.externalConversationState === "waiting") continue;
        if (row.externalConversationState !== undefined) {
          knownNonWaitingReviewRows.push(row);
        } else {
          unknownSlackReviewIds.push(row.id);
        }
      }
      if (knownNonWaitingReviewRows.length === 0 && unknownSlackReviewIds.length === 0) {
        return result;
      }

      if (
        unknownSlackReviewIds.length === 0 &&
        knownNonWaitingReviewRows.length <= REVIEW_ATTENTION_ISSUE_CHUNK_SIZE
      ) {
        loadIssuesInBundle = true;
        targetReviewIds = knownNonWaitingReviewRows.map((row) => row.id);
        const hasExternalWaitHints = knownNonWaitingReviewRows.every(
          (row) => row.lastStatusDecisionId !== undefined && row.assigneeAgentId !== undefined,
        );
        if (hasExternalWaitHints) {
          earlyExternalWaitCandidateIds = knownNonWaitingReviewRows
            .filter((row) => row.lastStatusDecisionId !== null && row.assigneeAgentId !== null)
            .map((row) => row.id);
        }
      } else {
        const allTargetIds = [
          ...knownNonWaitingReviewRows.map((row) => row.id),
          ...unknownSlackReviewIds,
        ];
        reviewIssues = await loadIssuesByIds(allTargetIds, new Set(unknownSlackReviewIds));
        if (reviewIssues.length === 0) return result;
        targetReviewIds = reviewIssues.map((issue) => issue.id);
        earlyExternalWaitCandidateIds = reviewIssues
          .filter((issue) => issue.lastStatusDecisionId !== null && issue.assigneeAgentId !== null)
          .map((issue) => issue.id);
      }
    }

    const bundlePromise = loadConsolidatedReviewAttentionFacts(
      dbOrTx,
      companyId,
      targetReviewIds,
      {
        loadIssues: loadIssuesInBundle,
        loadAgents: !preloaded?.agents,
        loadApprovals: preloaded?.pendingOrRevisionApprovals === undefined,
        loadRecoveryActions: preloaded?.activeRecoveryActions === undefined,
        knownUserIds: loadIssuesInBundle ? undefined : collectReviewUserIds(reviewIssues),
      },
    );
    const earlyExternalWaitsPromise =
      earlyExternalWaitCandidateIds !== null
        ? earlyExternalWaitCandidateIds.length > 0
          ? readExternalReviewWaits(earlyExternalWaitCandidateIds)
          : Promise.resolve([])
        : null;

    const [bundle, earlyWaits] = await Promise.all([
      bundlePromise,
      earlyExternalWaitsPromise ?? Promise.resolve(null),
    ]);

    if (loadIssuesInBundle) {
      reviewIssues = bundle.reviewIssues;
    }
    if (reviewIssues.length === 0) return result;

    const activeReviewIds = reviewIssues.map((issue) => issue.id);
    const reviewIdSet = new Set(activeReviewIds);

    const lateExternalWaitsPromise =
      earlyWaits !== null
        ? Promise.resolve(earlyWaits)
        : (() => {
            const candidateIds = reviewIssues
              .filter((issue) => issue.lastStatusDecisionId !== null && issue.assigneeAgentId !== null)
              .map((issue) => issue.id);
            return candidateIds.length > 0 ? readExternalReviewWaits(candidateIds) : Promise.resolve([]);
          })();

    const [resolvedWaits, resolvedToolContinuations] = await Promise.all([
      lateExternalWaitsPromise,
      resolveToolReviewContinuationPaths(
        dbOrTx,
        companyId,
        activeReviewIds,
        reviewIdSet,
        bundle.undeliveredToolDeliveries,
        bundle.activeRuns,
        bundle.activeWakes,
        bundle.runLinkedToolWakes,
      ),
    ]);

    externalResponseWaits = resolvedWaits;
    companyActiveRunRows = bundle.activeRuns;
    companyActiveWakeRows = bundle.activeWakes;
    toolReviewContinuationPaths = resolvedToolContinuations;
    agentRows = preloaded?.agents ? [...preloaded.agents] : bundle.agents;
    interactionRows = bundle.interactions;
    approvalRows =
      preloaded?.pendingOrRevisionApprovals !== undefined
        ? preloaded.pendingOrRevisionApprovals.filter(
            (row) =>
              row.companyId === companyId &&
              reviewIdSet.has(row.issueId) &&
              (row.status === "pending" || row.status === "revision_requested"),
          )
        : bundle.approvals;
    recoveryActionRows =
      preloaded?.activeRecoveryActions !== undefined
        ? preloaded.activeRecoveryActions.filter(
            (row) =>
              row.companyId === companyId &&
              reviewIdSet.has(row.issueId) &&
              (row.status === "active" || row.status === "escalated"),
          )
        : bundle.recoveryActions;
    recoveryIssueRows = bundle.recoveryIssues;
    userRows = bundle.users;
  } else {
    if (preloaded?.reviewIssues) {
      for (const row of preloaded.reviewIssues) {
        if (row.companyId !== companyId || row.status !== "in_review") continue;
        if (row.externalConversationState === "waiting") continue;
        reviewIssues.push(row);
      }
      await runSubPhase(
        "load_issues",
        async () => undefined,
        {
          "attention.read.review_liveness.skipped_issue_refetch": true,
          "attention.read.review_liveness.active_review_count": reviewIssues.length,
        },
      );
    } else {
      const knownNonWaitingReviewIds: string[] = [];
      const unknownSlackReviewIds: string[] = [];
      for (const row of issueRows) {
        if (row.companyId !== companyId || row.status !== "in_review") continue;
        if (row.externalConversationState === "waiting") continue;
        if (row.externalConversationState !== undefined) {
          knownNonWaitingReviewIds.push(row.id);
        } else {
          unknownSlackReviewIds.push(row.id);
        }
      }
      if (knownNonWaitingReviewIds.length === 0 && unknownSlackReviewIds.length === 0) {
        return result;
      }

      const allTargetIds = [...knownNonWaitingReviewIds, ...unknownSlackReviewIds];
      const unknownSlackIdSet = new Set(unknownSlackReviewIds);

      reviewIssues = await runSubPhase(
        "load_issues",
        async (setAttrs) => {
          const kept = await loadIssuesByIds(allTargetIds, unknownSlackIdSet);
          setAttrs({
            "attention.read.review_liveness.skipped_issue_refetch": false,
            "attention.read.review_liveness.active_review_count": kept.length,
          });
          return kept;
        },
      );
    }

    if (reviewIssues.length === 0) return result;

    const activeReviewIds = reviewIssues.map((issue) => issue.id);
    const reviewIdSet = new Set(activeReviewIds);
    const externalWaitCandidateIds = reviewIssues
      .filter((issue) => issue.lastStatusDecisionId !== null && issue.assigneeAgentId !== null)
      .map((issue) => issue.id);
    const userIds = collectReviewUserIds(reviewIssues);

    const externalWaitsPromise = externalWaitCandidateIds.length > 0
      ? runSubPhase(
          "external_waits",
          async (setAttrs) => {
            const waits = await readExternalReviewWaits(externalWaitCandidateIds);
            setAttrs({ "attention.read.review_liveness.row_count": waits.length });
            return waits;
          },
          { "attention.read.review_liveness.external_wait_candidate_count": externalWaitCandidateIds.length },
        )
      : Promise.resolve([]);

    const companyActiveRunsPromise = runSubPhase("active_runs", async (setAttrs) => {
      const rows = await dbOrTx
        .select({
          id: heartbeatRuns.id,
          companyId: heartbeatRuns.companyId,
          issueId: sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId')`,
          agentId: heartbeatRuns.agentId,
          status: heartbeatRuns.status,
          createdAt: heartbeatRuns.createdAt,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            sql`${heartbeatRuns.status} IN ('queued', 'running')`,
          ),
        );
      setAttrs({
        "attention.read.review_liveness.row_count": rows.filter(
          (row) => row.issueId !== null && reviewIdSet.has(row.issueId),
        ).length,
        "attention.read.review_liveness.scanned_row_count": rows.length,
      });
      return rows;
    });

    const companyActiveWakesPromise = runSubPhase("wakes", async (setAttrs) => {
      const rows = await dbOrTx
        .select({
          id: agentWakeupRequests.id,
          companyId: agentWakeupRequests.companyId,
          issueId: sql<string | null>`coalesce(
            ${agentWakeupRequests.payload} ->> 'issueId',
            ${agentWakeupRequests.payload} ->> 'taskId',
            ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
            ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
          )`,
          agentId: agentWakeupRequests.agentId,
          status: agentWakeupRequests.status,
          reason: agentWakeupRequests.reason,
          idempotencyKey: agentWakeupRequests.idempotencyKey,
          runId: agentWakeupRequests.runId,
          createdAt: agentWakeupRequests.requestedAt,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.companyId, companyId),
            activeWakeupRequestStatusCondition(),
          ),
        );
      setAttrs({
        "attention.read.review_liveness.row_count": rows.filter(
          (row) => row.issueId !== null && reviewIdSet.has(row.issueId),
        ).length,
        "attention.read.review_liveness.scanned_row_count": rows.length,
      });
      return rows;
    });

    const toolReviewContinuationsPromise = runSubPhase("tool_continuations", async (setAttrs) => {
      const undeliveredPromise = queryToolActionDeliveryCandidates(
        dbOrTx,
        companyId,
        and(
          isNull(toolActionDeliveries.deliveredAt),
          sql`${toolActionRequests.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
          sql`${issueThreadInteractions.status} <> 'pending'`,
          sql`${agents.status} NOT IN ('paused', 'terminated', 'pending_approval')`,
        ),
      );
      const runLinkedToolWakesPromise = dbOrTx
        .select({
          id: agentWakeupRequests.id,
          runId: agentWakeupRequests.runId,
          idempotencyKey: agentWakeupRequests.idempotencyKey,
        })
        .from(heartbeatRuns)
        .innerJoin(
          agentWakeupRequests,
          and(
            eq(agentWakeupRequests.companyId, companyId),
            eq(agentWakeupRequests.runId, heartbeatRuns.id),
          ),
        )
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            sql`${heartbeatRuns.status} IN ('queued', 'running')`,
            sql`${agentWakeupRequests.idempotencyKey} LIKE 'tool-action-response:%'`,
            sql`${agentWakeupRequests.status} NOT IN ('skipped', 'failed', 'cancelled')`,
          ),
        );

      const [undeliveredRows, runLinkedToolWakes, companyActiveRuns, companyActiveWakes] =
        await Promise.all([
          undeliveredPromise,
          runLinkedToolWakesPromise,
          companyActiveRunsPromise,
          companyActiveWakesPromise,
        ]);

      const paths = await resolveToolReviewContinuationPaths(
        dbOrTx,
        companyId,
        activeReviewIds,
        reviewIdSet,
        undeliveredRows,
        companyActiveRuns,
        companyActiveWakes,
        runLinkedToolWakes,
      );
      setAttrs({ "attention.read.review_liveness.row_count": paths.length });
      return paths;
    });

    [
      externalResponseWaits,
      companyActiveRunRows,
      companyActiveWakeRows,
      toolReviewContinuationPaths,
      agentRows,
      interactionRows,
      approvalRows,
      recoveryActionRows,
      recoveryIssueRows,
      userRows,
    ] = await Promise.all([
      externalWaitsPromise,
      companyActiveRunsPromise,
      companyActiveWakesPromise,
      toolReviewContinuationsPromise,
      preloaded?.agents
        ? Promise.resolve([...preloaded.agents])
        : runSubPhase("agents", async (setAttrs) => {
            const rows = await dbOrTx
              .select({
                id: agents.id,
                companyId: agents.companyId,
                name: agents.name,
                role: agents.role,
                title: agents.title,
                status: agents.status,
                reportsTo: agents.reportsTo,
              })
              .from(agents)
              .where(eq(agents.companyId, companyId));
            setAttrs({ "attention.read.review_liveness.row_count": rows.length });
            return rows;
          }),
      runSubPhase("interactions", async (setAttrs) => {
        const rows = await dbOrTx
          .select({
            id: issueThreadInteractions.id,
            companyId: issueThreadInteractions.companyId,
            issueId: issueThreadInteractions.issueId,
            status: issueThreadInteractions.status,
            kind: issueThreadInteractions.kind,
            createdByAgentId: issueThreadInteractions.createdByAgentId,
            sourceRunId: issueThreadInteractions.sourceRunId,
            addresseeAgentId: issueThreadInteractions.addresseeAgentId,
            effectiveResolverPolicy: issueThreadInteractions.effectiveResolverPolicy,
            resolverPolicyProvenance: issueThreadInteractions.resolverPolicyProvenance,
            createdAt: issueThreadInteractions.createdAt,
          })
          .from(issueThreadInteractions)
          .where(
            and(
              eq(issueThreadInteractions.companyId, companyId),
              sql`${issueThreadInteractions.status} = 'pending'`,
              sql`${issueThreadInteractions.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
            ),
          );
        setAttrs({ "attention.read.review_liveness.row_count": rows.length });
        return rows;
      }),
      preloaded?.pendingOrRevisionApprovals !== undefined
        ? Promise.resolve(
            preloaded.pendingOrRevisionApprovals.filter(
              (row) =>
                row.companyId === companyId &&
                reviewIdSet.has(row.issueId) &&
                (row.status === "pending" || row.status === "revision_requested"),
            ),
          )
        : runSubPhase("approvals", async (setAttrs) => {
            const rows = await dbOrTx
              .select({
                id: approvals.id,
                companyId: issueApprovals.companyId,
                issueId: issueApprovals.issueId,
                status: approvals.status,
                createdAt: approvals.createdAt,
              })
              .from(issueApprovals)
              .innerJoin(approvals, eq(issueApprovals.approvalId, approvals.id))
              .where(
                and(
                  eq(issueApprovals.companyId, companyId),
                  eq(approvals.companyId, companyId),
                  sql`${approvals.status} IN ('pending', 'revision_requested')`,
                  sql`${issueApprovals.issueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
                ),
              );
            setAttrs({ "attention.read.review_liveness.row_count": rows.length });
            return rows;
          }),
      preloaded?.activeRecoveryActions !== undefined
        ? Promise.resolve(
            preloaded.activeRecoveryActions.filter(
              (row) =>
                row.companyId === companyId &&
                reviewIdSet.has(row.issueId) &&
                (row.status === "active" || row.status === "escalated"),
            ),
          )
        : runSubPhase("recovery_actions", async (setAttrs) => {
            const rows = await dbOrTx
              .select({
                id: issueRecoveryActions.id,
                companyId: issueRecoveryActions.companyId,
                issueId: issueRecoveryActions.sourceIssueId,
                status: issueRecoveryActions.status,
                createdAt: issueRecoveryActions.createdAt,
              })
              .from(issueRecoveryActions)
              .where(
                and(
                  eq(issueRecoveryActions.companyId, companyId),
                  sql`${issueRecoveryActions.status} IN ('active', 'escalated')`,
                  sql`${issueRecoveryActions.sourceIssueId} = any(${sql.param(activeReviewIds)}::uuid[])`,
                ),
              );
            setAttrs({ "attention.read.review_liveness.row_count": rows.length });
            return rows;
          }),
      runSubPhase("recovery_issues", async (setAttrs) => {
        const [combined] = await dbOrTx.select({
          rows: sql<unknown>`(
            select coalesce(json_agg(t), '[]'::json)
            from (
              (
                select
                  ${issues.id} as "id",
                  ${issues.companyId} as "companyId",
                  ${issues.originKind} as "originKind",
                  ${issues.originId} as "originId",
                  ${issues.status} as "status",
                  ${issues.createdAt} as "createdAt"
                from ${issues}
                where ${issues.companyId} = ${companyId}
                  and ${issues.originKind} = 'stranded_issue_recovery'
                  and ${issues.originId} is not null
                  and ${issues.originId} = any(${sql.param(activeReviewIds)}::text[])
                  and ${visibleIssueCondition()}
                  and ${issues.status} NOT IN ('done', 'cancelled')
              )
              union all
              (
                select
                  ${issues.id} as "id",
                  ${issues.companyId} as "companyId",
                  ${issues.originKind} as "originKind",
                  ${issues.originId} as "originId",
                  ${issues.status} as "status",
                  ${issues.createdAt} as "createdAt"
                from ${issues}
                where ${issues.companyId} = ${companyId}
                  and ${issues.originKind} = 'harness_liveness_escalation'
                  and ${issues.originId} is not null
                  and ${visibleIssueCondition()}
                  and ${issues.status} NOT IN ('done', 'cancelled')
              )
            ) t
          )`,
        }).from(sql`(select 1) as _review_attention_recovery`);
        type RawRecovery = Omit<RecoveryIssueFact, "createdAt"> & { createdAt: string | Date };
        const rows = parseJsonArray<RawRecovery>(combined?.rows).map((row) => ({
          ...row,
          createdAt: parseJsonDate(row.createdAt),
        }));
        setAttrs({ "attention.read.review_liveness.row_count": rows.length });
        return rows;
      }),
      userIds.length > 0
        ? runSubPhase("users", async (setAttrs) => {
            const rows = await dbOrTx
              .select({ id: authUsers.id, name: authUsers.name })
              .from(authUsers)
              .where(sql`${authUsers.id} = any(${sql.param(userIds)}::text[])`);
            setAttrs({ "attention.read.review_liveness.row_count": rows.length });
            return rows;
          })
        : Promise.resolve([]),
    ]);
  }

  const reviewIdSet = new Set(reviewIssues.map((issue) => issue.id));

  const activeRunRows = companyActiveRunRows.filter(
    (row) => row.issueId !== null && reviewIdSet.has(row.issueId),
  );
  const wakeRows = companyActiveWakeRows.filter(
    (row) => row.issueId !== null && reviewIdSet.has(row.issueId),
  );

  const recoveryPaths = [...recoveryActionRows];
  for (const recovery of recoveryIssueRows) {
    if (
      recovery.originKind === RECOVERY_ORIGIN_KINDS.strandedIssueRecovery &&
      recovery.originId &&
      reviewIdSet.has(recovery.originId)
    ) {
      recoveryPaths.push({ ...recovery, issueId: recovery.originId });
      continue;
    }
    const parsed = parseIssueGraphLivenessIncidentKey(recovery.originId);
    if (parsed?.companyId === companyId && reviewIdSet.has(parsed.issueId)) {
      recoveryPaths.push({ ...recovery, issueId: parsed.issueId });
    }
  }

  await runSubPhase("classify", async (setAttrs) => {
    const livenessInput: IssueGraphLivenessInput = {
      issues: reviewIssues.map((issue) => ({
        id: issue.id,
        companyId: issue.companyId,
        identifier: issue.identifier,
        title: issue.title,
        status: issue.status,
        projectId: issue.projectId ?? null,
        goalId: issue.goalId ?? null,
        parentId: issue.parentId ?? null,
        assigneeAgentId: issue.assigneeAgentId,
        assigneeUserId: issue.assigneeUserId,
        createdByAgentId: issue.createdByAgentId,
        createdByUserId: issue.createdByUserId ?? null,
        conversationAgentId: issue.conversationAgentId,
        conversationUserId: issue.conversationUserId,
        conversationState: issue.conversationState,
        executionPolicy: issue.executionPolicy,
        executionState: issue.executionState,
        monitorNextCheckAt: issue.monitorNextCheckAt,
        monitorAttemptCount: issue.monitorAttemptCount,
      })),
      relations: [],
      agents: agentRows,
      activeRuns: activeRunRows,
      queuedWakeRequests: [...wakeRows, ...toolReviewContinuationPaths],
      pendingInteractions: interactionRows,
      pendingApprovals: approvalRows,
      externalResponseWaits,
      openRecoveryIssues: recoveryPaths,
      now: new Date(),
    };
    const findingsByIssueId = new Map(
      classifyIssueGraphLiveness(livenessInput).map((finding) => [
        finding.issueId,
        finding,
      ]),
    );
    const agentNameById = new Map(
      agentRows.map((agent) => [agent.id, agent.name]),
    );
    const userNameById = new Map(
      userRows.map((user) => [user.id, userDisplayName(user.id, user.name)]),
    );
    const interactionKindById = new Map(
      interactionRows.map((row) => [row.id, row.kind]),
    );
    const interactionAudienceById = new Map(
      interactionRows.map((row) => [row.id, row]),
    );
    const wakeReasonById = new Map(
      [...wakeRows, ...toolReviewContinuationPaths].map((row) => [
        row.id,
        row.reason,
      ]),
    );

    // One index of the agents and paths for every review of the request.
    const reviewPathsOf = createIssueReviewPathClassifier(livenessInput);
    for (const [reviewIndex, issue] of reviewIssues.entries()) {
      const pathFacts = reviewPathsOf(livenessInput.issues[reviewIndex]!);
      const paths: IssueReviewAttentionPath[] = pathFacts.map((path) => {
        const interactionAudience =
          path.kind === "interaction" && path.ref
            ? (interactionAudienceById.get(path.ref) ?? null)
            : null;
        const candidateAgentId =
          interactionAudience?.addresseeAgentId ?? issue.assigneeAgentId;
        const interactionResponderAgentId =
          interactionAudience &&
          candidateAgentId &&
          issueThreadInteractionAttentionAgentAllowed({
            agentId: candidateAgentId,
            interaction: interactionAudience,
          })
            ? candidateAgentId
            : null;
        return {
          kind: path.kind,
          label: reviewPathLabel(
            path.kind,
            path.kind === "interaction" && path.ref
              ? (interactionKindById.get(path.ref) ?? null)
              : path.kind === "queued_wake" && path.ref
                ? (wakeReasonById.get(path.ref) ?? null)
                : null,
          ),
          responder: path.agentId
            ? (agentNameById.get(path.agentId) ?? path.agentId)
            : path.userId
              ? (userNameById.get(path.userId) ?? path.userId)
              : path.kind === "interaction" && interactionResponderAgentId
                ? (agentNameById.get(interactionResponderAgentId) ??
                  interactionResponderAgentId)
                : path.kind === "approval"
                  ? "Eligible approver"
                  : path.kind === "interaction"
                    ? "Eligible responder"
                    : null,
          since: path.since
            ? (path.since instanceof Date
                ? path.since
                : new Date(path.since)
              ).toISOString()
            : issue.updatedAt.toISOString(),
          ref: path.ref,
        };
      });

      if (paths.length > 0) {
        result.set(issue.id, {
          state: "covered",
          paths,
          reason:
            paths.length === 1
              ? "Review has a maintained action path."
              : `Review has ${paths.length} maintained action paths.`,
        });
        continue;
      }

      const finding = findingsByIssueId.get(issue.id);
      result.set(issue.id, {
        state: "stalled",
        paths: [],
        reason:
          finding?.reason ??
          "Issue is in review without a maintained action path.",
      });
    }
    setAttrs({ "attention.read.review_liveness.row_count": reviewIssues.length });
  });

  return result;
}
