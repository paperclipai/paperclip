import { and, eq, sql, type SQL } from "drizzle-orm";
import {
  agentWakeupRequests,
  agents,
  authUsers,
  chatConversations,
  chatEndpoints,
  heartbeatRuns,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  toolActionDeliveries,
  toolActionRequests,
  type Db,
} from "@paperclipai/db";
import { visibleIssueCondition } from "./issue-visibility.js";
import { nonIdleSlackIssueCondition } from "./slack-conversation-state.js";
import { activeWakeupRequestStatusCondition } from "./successful-run-handoff-state.js";
import { reviewCoverageInteractionCondition } from "./issue-question-context.js";

export type ReviewAttentionDb = Pick<Db, "select" | "selectDistinct">;

export type ReviewAttentionAgentRow = {
  id: string;
  companyId: string;
  name: string;
  role: string;
  title?: string | null;
  status: string;
  reportsTo: string | null;
};

export type SelectedReviewIssue = {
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

export type ReviewAttentionFactRow = {
  id: string;
  companyId: string;
  issueId: string;
  status: string;
  createdAt: Date;
};

export type ActiveRunFact = {
  id: string;
  companyId: string;
  issueId: string | null;
  recoveryActionId?: string | null;
  agentId: string;
  status: string;
  createdAt: Date;
};

export type ActiveWakeFact = {
  id: string;
  companyId: string;
  issueId: string | null;
  payloadIssueId?: string | null;
  recoveryActionId?: string | null;
  agentId: string;
  status: string;
  reason: string | null;
  idempotencyKey: string | null;
  runId: string | null;
  createdAt: Date;
};

export type ToolDeliveryCandidateFact = {
  id: string;
  companyId: string;
  issueId: string;
  requestIssueId?: string | null;
  agentId: string | null;
  createdAt: Date;
};

export type RunLinkedToolWakeFact = {
  id: string;
  runId: string | null;
  idempotencyKey: string | null;
  issueId?: string | null;
};

export type InteractionFact = {
  id: string;
  companyId: string;
  issueId: string;
  status: string;
  kind: string;
  continuationPolicy?: string;
  createdByAgentId: string | null;
  sourceRunId: string | null;
  addresseeAgentId: string | null;
  effectiveResolverPolicy: string;
  resolverPolicyProvenance: string;
  createdAt: Date;
  active?: boolean;
};

export type ActiveChatEndpointFact = {
  id: string;
  assignedAgentId: string;
};

export type RecoveryIssueFact = {
  id: string;
  companyId: string;
  originKind: string | null;
  originId: string | null;
  status: string;
  createdAt: Date;
};

export type UserNameFact = {
  id: string;
  name: string | null;
};

type RawWithDate<T extends { createdAt: Date }> = Omit<T, "createdAt"> & {
  createdAt: string | Date;
};

type RawSelectedReviewIssue = Omit<SelectedReviewIssue, "monitorNextCheckAt" | "updatedAt"> & {
  monitorNextCheckAt: string | Date | null;
  updatedAt: string | Date;
};

export const reviewAttentionIssueSelect = {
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

export function parseObject(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}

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

export async function excludeIdleSlackReviewIssues(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  unknownSlackRows: SelectedReviewIssue[],
): Promise<Set<string>> {
  const candidateIds = unknownSlackRows
    .filter(meetsSlackWaitingScalarPreconditions)
    .map((row) => row.id);
  if (candidateIds.length === 0) return new Set();

  const idleRows = await dbOrTx
    .select({ id: sql<string>`idle."id"` })
    .from(sql`(
      with _waiting_slack_issues as materialized (
        select distinct ${chatConversations.issueId} as "issueId"
        from ${chatConversations}
        inner join ${chatEndpoints}
          on ${chatEndpoints.id} = ${chatConversations.endpointId}
          and ${chatEndpoints.companyId} = ${chatConversations.companyId}
        where ${chatConversations.companyId} = ${companyId}
          and ${chatConversations.issueId} is not null
          and ${chatConversations.issueId} = any(${sql.param(candidateIds)}::uuid[])
          and ${chatConversations.state} = 'waiting'
          and ${chatEndpoints.provider} IN ('slack', 'speko', 'microsoft-teams', 'discord')
          and ${chatEndpoints.status} IN ('active', 'verifying')
      )
      select ${issues.id} as "id"
      from _waiting_slack_issues w
      inner join ${issues}
        on ${issues.id} = w."issueId"
        and ${issues.companyId} = ${companyId}
      where exists (select 1 from _waiting_slack_issues)
        and not (${nonIdleSlackIssueCondition()})
    ) as idle`);
  return new Set(idleRows.map((row) => row.id));
}

export function queryToolActionDeliveryCandidates(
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

export function parseJsonArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  }
  return [];
}

export function parseJsonDate(value: string | Date): Date {
  return value instanceof Date ? value : new Date(value);
}

export function parseNullableJsonDate(value: string | Date | null | undefined): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

function activeRecoveryIssuesSelect(
  companyId: string,
  originKind: "harness_liveness_escalation" | "stranded_issue_recovery",
  originIds?: string[],
): SQL {
  const originFilter = originIds
    ? sql`and ${issues.originId} = any(${sql.param(originIds)}::text[])`
    : sql``;
  return sql`
    select
      ${issues.id} as "id",
      ${issues.companyId} as "companyId",
      ${issues.originKind} as "originKind",
      ${issues.originId} as "originId",
      ${issues.status} as "status",
      ${issues.createdAt} as "createdAt"
    from ${issues}
    where ${issues.companyId} = ${companyId}
      and ${issues.originKind} = ${sql.raw(`'${originKind}'`)}
      and ${issues.originId} is not null
      ${originFilter}
      and ${visibleIssueCondition()}
      and ${issues.status} NOT IN ('done', 'cancelled')
  `;
}

export async function loadCombinedRecoveryIssues(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  activeReviewIds: string[],
): Promise<RecoveryIssueFact[]> {
  const [combined] = await dbOrTx
    .select({
      rows: sql<unknown>`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          (${activeRecoveryIssuesSelect(companyId, "stranded_issue_recovery", activeReviewIds)})
          union all
          (${activeRecoveryIssuesSelect(companyId, "harness_liveness_escalation")})
        ) t
      )`,
    })
    .from(sql`(select 1) as _review_attention_recovery`);

  return parseJsonArray<RawWithDate<RecoveryIssueFact>>(combined?.rows).map((row) => ({
    ...row,
    createdAt: parseJsonDate(row.createdAt),
  }));
}

const TOOL_ACTION_RESPONSE_UUID_REGEX =
  "^tool-action-response:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const CANONICAL_LOWER_UUID_SQL_REGEX =
  "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";
const SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD = 16;
const SHARED_CANDIDATE_WAKE_PROBE_LIMIT = 64;
const CANONICAL_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function toolActionRequestIdFromKeyExpr(idempotencyKeyExpr: SQL): SQL {
  return sql`case
    when ${idempotencyKeyExpr} ~ ${sql.raw(`'${TOOL_ACTION_RESPONSE_UUID_REGEX}'`)}
    then substring(${idempotencyKeyExpr} from 22)::uuid
  end`;
}

// Prefer indexed run-binding columns (`native_issue_id`, `issue_id`) in the same
// precedence order as `boundRunIssueId`, while preserving exact SQL
// `coalesce(context_snapshot->>'issueId', context_snapshot->>'taskId')` semantics
// (an explicit empty string `issueId: ""` does not fall through to `taskId`).
const activeRunIssueIdExpr = sql`coalesce(
  ${heartbeatRuns.nativeIssueId}::text,
  ${heartbeatRuns.issueId}::text,
  ${heartbeatRuns.contextSnapshot} ->> 'issueId',
  ${heartbeatRuns.contextSnapshot} ->> 'taskId'
)`;

export async function loadSharedAttentionLivenessFacts(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  options: {
    loadActiveChatEndpoints: boolean;
    loadReviewFacts?: boolean;
  },
) {
  const emptyJson = sql<unknown>`'[]'::json`;
  const loadReviewFacts = options.loadReviewFacts !== false;
  const activeChatEndpointsExpr = options.loadActiveChatEndpoints
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select
            ${chatEndpoints.id} as "id",
            ${chatEndpoints.assignedAgentId} as "assignedAgentId"
          from ${chatEndpoints}
          where ${chatEndpoints.companyId} = ${companyId}
            and ${chatEndpoints.status} = 'active'
        ) t
      )`
    : emptyJson;

  const sharedRecoveryIssuesExpr = loadReviewFacts
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          (${activeRecoveryIssuesSelect(companyId, "harness_liveness_escalation")})
          union all
          (${activeRecoveryIssuesSelect(companyId, "stranded_issue_recovery")})
        ) t
      )`
    : sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (${activeRecoveryIssuesSelect(companyId, "harness_liveness_escalation")}) t
      )`;

  const runLinkedToolWakesCte = loadReviewFacts
    ? sql`,
      _shared_run_linked_tool_wakes as materialized (
        select
          w."id",
          w."runId",
          w."idempotencyKey",
          w."toolActionRequestId",
          tool_action_requests.issue_id as "issueId"
        from (
          select
            agent_wakeup_requests.id as "id",
            agent_wakeup_requests.run_id as "runId",
            agent_wakeup_requests.idempotency_key as "idempotencyKey",
            ${toolActionRequestIdFromKeyExpr(sql`agent_wakeup_requests.idempotency_key`)} as "toolActionRequestId"
          from _shared_live_runs r
          inner join agent_wakeup_requests
            on agent_wakeup_requests.company_id = ${companyId}
            and agent_wakeup_requests.run_id is not null
            and agent_wakeup_requests.run_id = r."id"
            and agent_wakeup_requests.idempotency_key LIKE 'tool-action-response:%'
            and agent_wakeup_requests.status NOT IN ('skipped', 'failed', 'cancelled')
          where exists (select 1 from _shared_live_runs)
        ) w
        inner join tool_action_requests
          on tool_action_requests.id = w."toolActionRequestId"
          and tool_action_requests.company_id = ${companyId}
        where exists (select 1 from _shared_live_runs)
          and w."toolActionRequestId" is not null
      ),
      _shared_undelivered_tool_deliveries as materialized (
        select
          tool_action_deliveries.action_request_id as "actionRequestId",
          tool_action_deliveries.company_id as "companyId",
          tool_action_deliveries.issue_id as "issueId",
          tool_action_deliveries.interaction_id as "interactionId",
          tool_action_deliveries.created_at as "createdAt"
        from tool_action_deliveries
        where tool_action_deliveries.company_id = ${companyId}
          and tool_action_deliveries.delivered_at is null
      ),
      _shared_delivered_tool_request_ids as materialized (
        select w."toolActionRequestId" as "actionRequestId"
        from _shared_run_linked_tool_wakes w
        union
        select ${toolActionRequestIdFromKeyExpr(sql`aw."idempotencyKey"`)} as "actionRequestId"
        from _shared_active_wakes aw
        where aw."idempotencyKey" LIKE 'tool-action-response:%'
          and ${toolActionRequestIdFromKeyExpr(sql`aw."idempotencyKey"`)} is not null
      )`
    : sql``;

  const undeliveredToolDeliveriesExpr = loadReviewFacts
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select
            d."actionRequestId" as "id",
            d."companyId" as "companyId",
            d."issueId" as "issueId",
            tool_action_requests.issue_id as "requestIssueId",
            tool_action_requests.requested_by_agent_id as "agentId",
            d."createdAt" as "createdAt"
          from _shared_undelivered_tool_deliveries d
          inner join tool_action_requests
            on tool_action_requests.id = d."actionRequestId"
            and tool_action_requests.company_id = ${companyId}
          inner join issue_thread_interactions
            on issue_thread_interactions.id = d."interactionId"
            and issue_thread_interactions.company_id = ${companyId}
          inner join issues
            on issues.id = d."issueId"
            and issues.company_id = ${companyId}
            and issues.status = 'in_review'
            and issues.assignee_agent_id = tool_action_requests.requested_by_agent_id
          inner join agents
            on agents.id = tool_action_requests.requested_by_agent_id
            and agents.company_id = ${companyId}
          where exists (select 1 from _shared_undelivered_tool_deliveries)
            and issue_thread_interactions.status <> 'pending'
            and agents.status NOT IN ('paused', 'terminated', 'pending_approval')
        ) t
      )`
    : emptyJson;

  const runLinkedToolWakesExpr = loadReviewFacts
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select "id", "runId", "idempotencyKey", "issueId"
          from _shared_run_linked_tool_wakes
        ) t
      )`
    : emptyJson;

  const deliveredToolContinuationCandidatesExpr = loadReviewFacts
    ? sql`(
        select coalesce(json_agg(t), '[]'::json)
        from (
          select
            tool_action_deliveries.action_request_id as "id",
            tool_action_deliveries.company_id as "companyId",
            tool_action_deliveries.issue_id as "issueId",
            tool_action_requests.issue_id as "requestIssueId",
            tool_action_requests.requested_by_agent_id as "agentId",
            tool_action_deliveries.created_at as "createdAt"
          from _shared_delivered_tool_request_ids req
          inner join tool_action_deliveries
            on tool_action_deliveries.action_request_id = req."actionRequestId"
            and tool_action_deliveries.company_id = ${companyId}
            and tool_action_deliveries.delivered_at is not null
          inner join tool_action_requests
            on tool_action_requests.id = tool_action_deliveries.action_request_id
            and tool_action_requests.company_id = ${companyId}
          inner join issue_thread_interactions
            on issue_thread_interactions.id = tool_action_deliveries.interaction_id
            and issue_thread_interactions.company_id = ${companyId}
          inner join issues
            on issues.id = tool_action_deliveries.issue_id
            and issues.company_id = ${companyId}
            and issues.status = 'in_review'
            and issues.assignee_agent_id = tool_action_requests.requested_by_agent_id
          inner join agents
            on agents.id = tool_action_requests.requested_by_agent_id
            and agents.company_id = ${companyId}
          where exists (select 1 from _shared_delivered_tool_request_ids)
        ) t
      )`
    : emptyJson;

  const sharedActiveToolWakesBranch = loadReviewFacts
    ? sql`union all
          select
            ${agentWakeupRequests.id} as "id",
            ${agentWakeupRequests.companyId} as "companyId",
            coalesce(
              ${agentWakeupRequests.payload} ->> 'issueId',
              ${agentWakeupRequests.payload} ->> 'taskId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
            ) as "issueId",
            ${agentWakeupRequests.payload} ->> 'issueId' as "payloadIssueId",
            ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
            ${agentWakeupRequests.agentId} as "agentId",
            ${agentWakeupRequests.status} as "status",
            ${agentWakeupRequests.reason} as "reason",
            ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
            ${agentWakeupRequests.runId} as "runId",
            ${agentWakeupRequests.requestedAt} as "createdAt"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and ${agentWakeupRequests.idempotencyKey} LIKE 'tool-action-response:%'`
    : sql``;

  const [bundle] = await dbOrTx
    .select({
      activeRuns: sql<unknown>`_shared."activeRuns"`,
      activeWakes: sql<unknown>`_shared."activeWakes"`,
      recoveryIssues: sql<unknown>`_shared."recoveryIssues"`,
      undeliveredToolDeliveries: sql<unknown>`_shared."undeliveredToolDeliveries"`,
      runLinkedToolWakes: sql<unknown>`_shared."runLinkedToolWakes"`,
      deliveredToolContinuationCandidates: sql<unknown>`_shared."deliveredToolContinuationCandidates"`,
      activeChatEndpoints: sql<unknown>`_shared."activeChatEndpoints"`,
    })
    .from(sql`(
      with _shared_live_recovery_runs as materialized (
        select
          ${heartbeatRuns.id} as "id",
          ${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId' as "recoveryActionId"
        from ${heartbeatRuns}
        where ${heartbeatRuns.companyId} = ${companyId}
          and ${heartbeatRuns.status} IN ('queued', 'running')
          and (${heartbeatRuns.contextSnapshot} ->> 'recoveryActionId') IS NOT NULL
          and exists (
            select 1
            from issue_recovery_actions
            where issue_recovery_actions.company_id = ${companyId}
              and issue_recovery_actions.status IN ('active', 'escalated')
              and issue_recovery_actions.owner_agent_id is not null
              and issue_recovery_actions.owner_user_id is null
              and not (issue_recovery_actions.status = 'escalated' and issue_recovery_actions.owner_type = 'board')
          )
      ),
      _shared_live_runs as materialized (
        select
          ${heartbeatRuns.id} as "id",
          ${heartbeatRuns.companyId} as "companyId",
          ${activeRunIssueIdExpr} as "issueId",
          rec."recoveryActionId" as "recoveryActionId",
          ${heartbeatRuns.agentId} as "agentId",
          ${heartbeatRuns.status} as "status",
          ${heartbeatRuns.createdAt} as "createdAt"
        from ${heartbeatRuns}
        left join _shared_live_recovery_runs rec
          on rec."id" = ${heartbeatRuns.id}
        where ${heartbeatRuns.companyId} = ${companyId}
          and ${heartbeatRuns.status} IN ('queued', 'running')
      ),
      _shared_active_null_wake_count as materialized (
        select count(*)::int as null_count
        from (
          select 1
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') is null
          order by ${agentWakeupRequests.companyId}, ${agentWakeupRequests.status}
        ) _active_null_wake_probe
      ),
      _shared_active_issue_wake_bounds as materialized (
        select greatest(
          (
            select count(*)::int
            from (
              select 1
              from ${agentWakeupRequests}
              where ${agentWakeupRequests.companyId} = ${companyId}
                and ${activeWakeupRequestStatusCondition()}
              limit (${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD + 1))} + (select null_count from _shared_active_null_wake_count))
            ) _active_wake_probe
          ) - (select null_count from _shared_active_null_wake_count),
          0
        )::int as sample_count
      ),
      _shared_candidate_wake_probe as materialized (
        select candidate."issueUuid", candidate."issueId"
        from (
          select ${issues.id} as "issueUuid", ${issues.id}::text as "issueId"
          from ${issues}
          where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
            and ${issues.companyId} = ${companyId}
            and ${issues.status} IN ('in_review', 'blocked')
          union all
          select ${issues.id} as "issueUuid", ${issues.id}::text as "issueId"
          from ${issues}
          where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
            and ${issues.companyId} = ${companyId}
            and ${issues.status} IN ('backlog', 'todo', 'in_progress')
            and ${issues.parentId} is not null
          union all
          select ir_distinct.issue_id as "issueUuid", ir_distinct.issue_id::text as "issueId"
          from (
            select distinct ir.issue_id
            from issue_relations ir
            where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
              and ir.company_id = ${companyId}
              and ir.type = 'blocks'
          ) ir_distinct
          cross join lateral (
            select 1
            from ${issues} bi
            where bi.company_id = ${companyId}
              and bi.id = ir_distinct.issue_id
              and (bi.status <> 'done' or bi.execution_workspace_id is not null)
            limit 1
            offset 0
          ) _bi
        ) candidate
        limit ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT + 1))}
      ),
      _shared_candidate_wake_issue_ord as materialized (
        select
          (row_number() over (order by dedup."issueId" asc) - 1)::int as "idxOffset",
          dedup."issueUuid",
          dedup."issueId",
          dedup."directEligible"
        from (
          select
            candidate."issueUuid",
            candidate."issueId",
            bool_or(candidate."directEligible") as "directEligible"
          from (
            select p."issueUuid", p."issueId", true as "directEligible"
            from _shared_candidate_wake_probe p
            where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
              and (select count(*) from _shared_candidate_wake_probe) <= ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
            union all
            select ${issues.id} as "issueUuid", ${issues.id}::text as "issueId", true as "directEligible"
            from ${issues}
            where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
              and (select count(*) from _shared_candidate_wake_probe) > ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
              and ${issues.companyId} = ${companyId}
              and ${issues.status} IN ('in_review', 'blocked')
            union all
            select ${issues.id} as "issueUuid", ${issues.id}::text as "issueId", true as "directEligible"
            from ${issues}
            where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
              and (select count(*) from _shared_candidate_wake_probe) > ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
              and ${issues.companyId} = ${companyId}
              and ${issues.status} IN ('backlog', 'todo', 'in_progress')
              and ${issues.parentId} is not null
            union all
            select ir.issue_id as "issueUuid", ir.issue_id::text as "issueId", false as "directEligible"
            from issue_relations ir
            where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
              and (select count(*) from _shared_candidate_wake_probe) > ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
              and ir.company_id = ${companyId}
              and ir.type = 'blocks'
          ) candidate
          group by candidate."issueUuid", candidate."issueId"
        ) dedup
        order by dedup."issueId" asc
      ),
      _shared_candidate_wake_issue_arr as materialized (
        select
          coalesce(array_agg(o."issueId" order by o."idxOffset" asc), '{}'::text[]) as "ids",
          count(*)::int as "len"
        from _shared_candidate_wake_issue_ord o
        where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
          and (select count(*) from _shared_candidate_wake_issue_ord) > ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
      ),
      _shared_matched_candidate_wakes as materialized (
        select
          matched."id",
          matched."companyId",
          matched."agentId",
          matched."status",
          matched."reason",
          matched."idempotencyKey",
          matched."runId",
          matched."createdAt"
        from _shared_candidate_wake_issue_arr a
        cross join lateral (
          select
            ${agentWakeupRequests.id} as "id",
            ${agentWakeupRequests.companyId} as "companyId",
            ${agentWakeupRequests.agentId} as "agentId",
            ${agentWakeupRequests.status} as "status",
            ${agentWakeupRequests.reason} as "reason",
            ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
            ${agentWakeupRequests.runId} as "runId",
            ${agentWakeupRequests.requestedAt} as "createdAt"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') = any(a."ids")
          offset 0
        ) matched
        where a."len" > 0
      ),
      _shared_candidate_wake_issue_buckets as materialized (
        select
          (o."idxOffset" >> 6)::int as "bucketIdx",
          array_agg(o."issueUuid" order by o."idxOffset" asc) as "uuidIds",
          array_agg(o."directEligible" order by o."idxOffset" asc) as "directFlags"
        from _shared_candidate_wake_issue_ord o
        where exists (select 1 from _shared_matched_candidate_wakes)
        group by (o."idxOffset" >> 6)
      ),
      _shared_wake_bit_planes as materialized (
        select
          (1 << b.bit) as "bitVal",
          array(
            select o."issueId"
            from _shared_candidate_wake_issue_ord o
            where (o."idxOffset" & (1 << b.bit)) <> 0
            order by o."idxOffset" asc
          ) as "sliceIds"
        from _shared_candidate_wake_issue_arr a
        cross join generate_series(0, 30) as b(bit)
        where exists (select 1 from _shared_matched_candidate_wakes)
          and (1 << b.bit) < a."len"
      ),
      _shared_wake_bit_offsets as materialized (
        select
          u."id",
          sum(u."bitVal")::int as "idxOffset"
        from (
          select mw."id", 0::int as "bitVal"
          from _shared_matched_candidate_wakes mw
          union all
          select hit."id", bp."bitVal"
          from _shared_wake_bit_planes bp
          cross join lateral (
            select ${agentWakeupRequests.id} as "id"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
              and (${agentWakeupRequests.payload} ->> 'issueId') = any(bp."sliceIds")
            offset 0
          ) hit
          where coalesce(array_length(bp."sliceIds", 1), 0) > 0
        ) u
        group by u."id"
      ),
      _shared_matched_wakes_indexed as materialized (
        select
          (max(u."idText"))::uuid as "id",
          (max(u."companyIdText"))::uuid as "companyId",
          (max(u."agentIdText"))::uuid as "agentId",
          max(u."status") as "status",
          max(u."reason") as "reason",
          max(u."idempotencyKey") as "idempotencyKey",
          (max(u."runIdText"))::uuid as "runId",
          max(u."createdAt") as "createdAt",
          sum(u."idxOffset")::int as "idxOffset"
        from (
          select
            mw."id" as "groupKey",
            mw."id"::text as "idText",
            mw."companyId"::text as "companyIdText",
            mw."agentId"::text as "agentIdText",
            mw."status",
            mw."reason",
            mw."idempotencyKey",
            mw."runId"::text as "runIdText",
            mw."createdAt",
            0::int as "idxOffset",
            true as "isMatched"
          from _shared_matched_candidate_wakes mw
          union all
          select
            bo."id" as "groupKey",
            null::text as "idText",
            null::text as "companyIdText",
            null::text as "agentIdText",
            null::text as "status",
            null::text as "reason",
            null::text as "idempotencyKey",
            null::text as "runIdText",
            null::timestamptz as "createdAt",
            bo."idxOffset",
            false as "isMatched"
          from _shared_wake_bit_offsets bo
        ) u
        group by u."groupKey"
        having bool_or(u."isMatched")
      ),
      _shared_matched_wakes_resolved as materialized (
        select
          mwi."id",
          mwi."companyId",
          b."uuidIds"[1 + (mwi."idxOffset" & 63)] as "issueUuid",
          b."directFlags"[1 + (mwi."idxOffset" & 63)] as "directEligible",
          mwi."agentId",
          mwi."status",
          mwi."reason",
          mwi."idempotencyKey",
          mwi."runId",
          mwi."createdAt"
        from _shared_matched_wakes_indexed mwi
        inner join _shared_candidate_wake_issue_buckets b
          on b."bucketIdx" = (mwi."idxOffset" >> 6)
      ),
      _shared_active_recovery_wakes as materialized (
        select
          ${agentWakeupRequests.id} as "id",
          ${agentWakeupRequests.companyId} as "companyId",
          coalesce(
            ${agentWakeupRequests.payload} ->> 'issueId',
            ${agentWakeupRequests.payload} ->> 'taskId',
            ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
            ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
          ) as "issueId",
          ${agentWakeupRequests.payload} ->> 'issueId' as "payloadIssueId",
          ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
          ${agentWakeupRequests.agentId} as "agentId",
          ${agentWakeupRequests.status} as "status",
          ${agentWakeupRequests.reason} as "reason",
          ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
          ${agentWakeupRequests.runId} as "runId",
          ${agentWakeupRequests.requestedAt} as "createdAt"
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${activeWakeupRequestStatusCondition()}
          and (${agentWakeupRequests.payload} ->> 'recoveryActionId') is not null
        order by (${agentWakeupRequests.payload} ->> 'recoveryActionId') asc
      ),
      _shared_active_wakes as materialized (
        select distinct on (w."id")
          w."id",
          w."companyId",
          w."issueId",
          w."payloadIssueId",
          w."recoveryActionId",
          w."agentId",
          w."status",
          w."reason",
          w."idempotencyKey",
          w."runId",
          w."createdAt"
        from (
          select
            aw.id as "id",
            aw.company_id as "companyId",
            iss.id::text as "issueId",
            iss.id::text as "payloadIssueId",
            rec."recoveryActionId" as "recoveryActionId",
            aw.agent_id as "agentId",
            aw.status as "status",
            aw.reason as "reason",
            aw.idempotency_key as "idempotencyKey",
            aw.run_id as "runId",
            aw.requested_at as "createdAt"
          from ${agentWakeupRequests} aw
          cross join lateral (
            select aw.payload ->> 'issueId' as raw_issue_id
            offset 0
          ) extracted
          cross join lateral (
            select candidate_iss.id
            from ${issues} candidate_iss
            where extracted.raw_issue_id ~ ${sql.raw(`'${CANONICAL_LOWER_UUID_SQL_REGEX}'`)}
              and candidate_iss.company_id = ${companyId}
              and candidate_iss.id = (
                case
                  when extracted.raw_issue_id ~ ${sql.raw(`'${CANONICAL_LOWER_UUID_SQL_REGEX}'`)}
                  then extracted.raw_issue_id::uuid
                end
              )
              and (
                candidate_iss.status IN ('in_review', 'blocked')
                or (
                  candidate_iss.status IN ('backlog', 'todo', 'in_progress')
                  and candidate_iss.parent_id is not null
                )
                or (
                  (candidate_iss.status <> 'done' or candidate_iss.execution_workspace_id is not null)
                  and exists (
                    select 1
                    from issue_relations ir
                    where ir.company_id = ${companyId}
                      and ir.issue_id = candidate_iss.id
                      and ir.type = 'blocks'
                  )
                )
              )
            limit 1
            offset 0
          ) iss
          left join _shared_active_recovery_wakes rec
            on rec."id" = aw.id
          where (select sample_count from _shared_active_issue_wake_bounds) between 1 and ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
            and aw.company_id = ${companyId}
            and aw.status IN ('queued', 'deferred_issue_execution', 'claimed')
            and (aw.payload ->> 'issueId') is not null
          union all
          select
            matched."id",
            matched."companyId",
            target."issueId" as "issueId",
            target."issueId" as "payloadIssueId",
            rec."recoveryActionId" as "recoveryActionId",
            matched."agentId",
            matched."status",
            matched."reason",
            matched."idempotencyKey",
            matched."runId",
            matched."createdAt"
          from _shared_candidate_wake_issue_ord target
          cross join lateral (
            select
              ${agentWakeupRequests.id} as "id",
              ${agentWakeupRequests.companyId} as "companyId",
              ${agentWakeupRequests.agentId} as "agentId",
              ${agentWakeupRequests.status} as "status",
              ${agentWakeupRequests.reason} as "reason",
              ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
              ${agentWakeupRequests.runId} as "runId",
              ${agentWakeupRequests.requestedAt} as "createdAt"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
              and (${agentWakeupRequests.payload} ->> 'issueId') = target."issueId"
            offset 0
          ) matched
          left join _shared_active_recovery_wakes rec
            on rec."id" = matched."id"
          where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
            and (select count(*) from _shared_candidate_wake_issue_ord) <= ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
            and (
              target."directEligible"
              or exists (
                select 1
                from ${issues} bi
                where bi.company_id = ${companyId}
                  and bi.id = target."issueUuid"
                  and (bi.status <> 'done' or bi.execution_workspace_id is not null)
              )
            )
          union all
          select
            r."id",
            r."companyId",
            r."issueUuid"::text as "issueId",
            r."issueUuid"::text as "payloadIssueId",
            rec."recoveryActionId" as "recoveryActionId",
            r."agentId",
            r."status",
            r."reason",
            r."idempotencyKey",
            r."runId",
            r."createdAt"
          from _shared_matched_wakes_resolved r
          left join _shared_active_recovery_wakes rec
            on rec."id" = r."id"
          where (select sample_count from _shared_active_issue_wake_bounds) > ${sql.raw(String(SHARED_SPARSE_ACTIVE_ISSUE_WAKE_THRESHOLD))}
            and (select "len" from _shared_candidate_wake_issue_arr) > ${sql.raw(String(SHARED_CANDIDATE_WAKE_PROBE_LIMIT))}
            and (
              r."directEligible"
              or exists (
                select 1
                from ${issues} bi
                where bi.company_id = ${companyId}
                  and bi.id = r."issueUuid"
                  and (bi.status <> 'done' or bi.execution_workspace_id is not null)
              )
            )
          union all
          select
            rec."id",
            rec."companyId",
            rec."issueId",
            rec."payloadIssueId",
            rec."recoveryActionId",
            rec."agentId",
            rec."status",
            rec."reason",
            rec."idempotencyKey",
            rec."runId",
            rec."createdAt"
          from _shared_active_recovery_wakes rec
          union all
          select
            ${agentWakeupRequests.id} as "id",
            ${agentWakeupRequests.companyId} as "companyId",
            coalesce(
              ${agentWakeupRequests.payload} ->> 'taskId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
              ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
            ) as "issueId",
            null::text as "payloadIssueId",
            ${agentWakeupRequests.payload} ->> 'recoveryActionId' as "recoveryActionId",
            ${agentWakeupRequests.agentId} as "agentId",
            ${agentWakeupRequests.status} as "status",
            ${agentWakeupRequests.reason} as "reason",
            ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
            ${agentWakeupRequests.runId} as "runId",
            ${agentWakeupRequests.requestedAt} as "createdAt"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') is null
          ${sharedActiveToolWakesBranch}
        ) w
        order by w."id"
      )${runLinkedToolWakesCte}
      select
        (
          select coalesce(json_agg(t), '[]'::json)
          from _shared_live_runs t
        ) as "activeRuns",
        (
          select coalesce(json_agg(t), '[]'::json)
          from _shared_active_wakes t
        ) as "activeWakes",
        ${sharedRecoveryIssuesExpr} as "recoveryIssues",
        ${undeliveredToolDeliveriesExpr} as "undeliveredToolDeliveries",
        ${runLinkedToolWakesExpr} as "runLinkedToolWakes",
        ${deliveredToolContinuationCandidatesExpr} as "deliveredToolContinuationCandidates",
        ${activeChatEndpointsExpr} as "activeChatEndpoints"
    ) as _shared`);

  const recoveryIssues = parseJsonArray<RawWithDate<RecoveryIssueFact>>(bundle?.recoveryIssues).map((row) => ({
    ...row,
    createdAt: parseJsonDate(row.createdAt),
  }));
  const livenessEscalationIssues: RecoveryIssueFact[] = [];
  const strandedRecoveryIssues: RecoveryIssueFact[] = [];
  for (const row of recoveryIssues) {
    if (row.originKind === "harness_liveness_escalation") {
      livenessEscalationIssues.push(row);
    } else if (row.originKind === "stranded_issue_recovery") {
      strandedRecoveryIssues.push(row);
    }
  }

  return {
    activeRuns: parseJsonArray<RawWithDate<ActiveRunFact>>(bundle?.activeRuns).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    activeWakes: parseJsonArray<RawWithDate<ActiveWakeFact>>(bundle?.activeWakes).map((row) => ({
      ...row,
      createdAt: parseJsonDate(row.createdAt),
    })),
    livenessEscalationIssues,
    strandedRecoveryIssues: loadReviewFacts ? strandedRecoveryIssues : undefined,
    undeliveredToolDeliveries: loadReviewFacts
      ? parseJsonArray<RawWithDate<ToolDeliveryCandidateFact>>(bundle?.undeliveredToolDeliveries).map((row) => ({
          ...row,
          createdAt: parseJsonDate(row.createdAt),
        }))
      : undefined,
    runLinkedToolWakes: loadReviewFacts
      ? parseJsonArray<RunLinkedToolWakeFact>(bundle?.runLinkedToolWakes)
      : undefined,
    deliveredToolContinuationCandidates: loadReviewFacts
      ? parseJsonArray<RawWithDate<ToolDeliveryCandidateFact>>(bundle?.deliveredToolContinuationCandidates).map(
          (row) => ({
            ...row,
            createdAt: parseJsonDate(row.createdAt),
          }),
        )
      : undefined,
    activeChatEndpoints: options.loadActiveChatEndpoints
      ? parseJsonArray<ActiveChatEndpointFact>(bundle?.activeChatEndpoints)
      : undefined,
  };
}

export async function loadConsolidatedReviewAttentionFacts(
  dbOrTx: ReviewAttentionDb,
  companyId: string,
  targetReviewIds: string[],
  options: {
    loadIssues: boolean;
    loadAgents: boolean;
    loadApprovals: boolean;
    loadRecoveryActions: boolean;
    loadActiveRuns?: boolean;
    loadActiveWakes?: boolean;
    loadRunLinkedToolWakes?: boolean;
    activeRunIds?: string[];
    toolActionReviewIds?: string[];
    loadUndeliveredToolDeliveries?: boolean;
    undeliveredToolDeliveryIssueIds?: string[];
    loadInteractions?: boolean;
    loadStrandedRecoveryIssues?: boolean;
    loadLivenessEscalations?: boolean;
    skipUserNames?: boolean;
    knownUserIds?: string[];
  },
) {
  const emptyJson = sql<unknown>`'[]'::json`;
  const hasTargets = targetReviewIds.length > 0;
  const uuidTargetReviewIds = targetReviewIds.filter((id) => CANONICAL_UUID_RE.test(id));
  const hasUuidTargets = uuidTargetReviewIds.length > 0;
  const loadIssues = options.loadIssues && hasUuidTargets;
  const loadAgents = options.loadAgents;
  const loadActiveRuns = options.loadActiveRuns !== false && hasTargets;
  const loadActiveWakes = options.loadActiveWakes !== false && hasTargets;
  const toolActionKeyIssueIds = (options.toolActionReviewIds ?? targetReviewIds).filter((id) =>
    CANONICAL_UUID_RE.test(id),
  );
  const activeRunUuidIds =
    options.activeRunIds !== undefined
      ? options.activeRunIds.filter((id) => CANONICAL_UUID_RE.test(id))
      : undefined;
  const hasActiveRunsForToolWakes =
    activeRunUuidIds === undefined || activeRunUuidIds.length > 0;
  const loadActiveToolActionWakes = loadActiveWakes && toolActionKeyIssueIds.length > 0;
  const loadRunLinkedToolWakes =
    options.loadRunLinkedToolWakes !== false &&
    hasTargets &&
    hasActiveRunsForToolWakes &&
    toolActionKeyIssueIds.length > 0;
  const undeliveredToolDeliveryIssueIds = (
    options.undeliveredToolDeliveryIssueIds ?? targetReviewIds
  ).filter((id) => CANONICAL_UUID_RE.test(id));
  const loadUndeliveredToolDeliveries =
    options.loadUndeliveredToolDeliveries !== false &&
    hasTargets &&
    undeliveredToolDeliveryIssueIds.length > 0;
  const loadInteractions = options.loadInteractions !== false && hasUuidTargets;
  const loadApprovals = options.loadApprovals && hasUuidTargets;
  const loadRecoveryActions = options.loadRecoveryActions && hasUuidTargets;
  const loadStrandedRecoveryIssues = options.loadStrandedRecoveryIssues !== false && hasTargets;
  const loadLivenessEscalations = options.loadLivenessEscalations !== false && hasTargets;
  const hasKnownUsers =
    !options.skipUserNames &&
    !loadIssues &&
    Boolean(options.knownUserIds && options.knownUserIds.length > 0);
  const loadUsers = !options.skipUserNames && (loadIssues || hasKnownUsers);

  const needsQuery =
    loadIssues ||
    loadAgents ||
    loadActiveRuns ||
    loadActiveWakes ||
    loadRunLinkedToolWakes ||
    loadUndeliveredToolDeliveries ||
    loadInteractions ||
    loadApprovals ||
    loadRecoveryActions ||
    loadStrandedRecoveryIssues ||
    loadLivenessEscalations ||
    loadUsers;

  if (!needsQuery) {
    return {
      reviewIssues: [],
      activeRuns: [],
      activeWakes: [],
      undeliveredToolDeliveries: [],
      runLinkedToolWakes: [],
      agents: [],
      interactions: [],
      approvals: [],
      recoveryActions: [],
      recoveryIssues: [],
      users: [],
    };
  }

  const ctes: SQL[] = [];
  if (loadIssues) {
    ctes.push(sql`_review_issues as materialized (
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
            and ${issues.id} = any(${sql.param(uuidTargetReviewIds)}::uuid[])
        )`);
  }
  if (loadActiveRuns) {
    const activeRunBranches: SQL[] = [];
    if (hasUuidTargets) {
      activeRunBranches.push(sql`(
            select
              ${heartbeatRuns.id} as "id",
              ${heartbeatRuns.companyId} as "companyId",
              ${heartbeatRuns.nativeIssueId}::text as "issueId",
              ${heartbeatRuns.agentId} as "agentId",
              ${heartbeatRuns.status} as "status",
              ${heartbeatRuns.createdAt} as "createdAt"
            from ${heartbeatRuns}
            where ${heartbeatRuns.companyId} = ${companyId}
              and ${heartbeatRuns.status} IN ('queued', 'running')
              and ${heartbeatRuns.nativeIssueId} is not null
              and ${heartbeatRuns.nativeIssueId} = any(${sql.param(uuidTargetReviewIds)}::uuid[])
          )`);
      activeRunBranches.push(sql`(
            select
              ${heartbeatRuns.id} as "id",
              ${heartbeatRuns.companyId} as "companyId",
              ${heartbeatRuns.issueId}::text as "issueId",
              ${heartbeatRuns.agentId} as "agentId",
              ${heartbeatRuns.status} as "status",
              ${heartbeatRuns.createdAt} as "createdAt"
            from ${heartbeatRuns}
            where ${heartbeatRuns.companyId} = ${companyId}
              and ${heartbeatRuns.status} IN ('queued', 'running')
              and ${heartbeatRuns.nativeIssueId} is null
              and ${heartbeatRuns.issueId} = any(${sql.param(uuidTargetReviewIds)}::uuid[])
          )`);
    }
    activeRunBranches.push(sql`(
          select
            ${heartbeatRuns.id} as "id",
            ${heartbeatRuns.companyId} as "companyId",
            coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            ) as "issueId",
            ${heartbeatRuns.agentId} as "agentId",
            ${heartbeatRuns.status} as "status",
            ${heartbeatRuns.createdAt} as "createdAt"
          from ${heartbeatRuns}
          where ${heartbeatRuns.companyId} = ${companyId}
            and ${heartbeatRuns.status} IN ('queued', 'running')
            and ${heartbeatRuns.nativeIssueId} is null
            and ${heartbeatRuns.issueId} is null
            and coalesce(
              ${heartbeatRuns.contextSnapshot} ->> 'issueId',
              ${heartbeatRuns.contextSnapshot} ->> 'taskId'
            ) = any(${sql.param(targetReviewIds)}::text[])
        )`);
    ctes.push(sql`_active_runs as materialized (
          ${sql.join(activeRunBranches, sql` union all `)}
        )`);
  }
  if (loadActiveToolActionWakes) {
    ctes.push(sql`_active_tool_action_wakes as materialized (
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
            ${agentWakeupRequests.requestedAt} as "createdAt",
            ${toolActionRequestIdFromKeyExpr(sql`${agentWakeupRequests.idempotencyKey}`)} as "toolActionRequestId"
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and ${agentWakeupRequests.idempotencyKey} LIKE 'tool-action-response:%'
        )`);
  }
  if (loadUndeliveredToolDeliveries) {
    ctes.push(sql`_undelivered_tool_deliveries as materialized (
          select
            tool_action_deliveries.action_request_id as "actionRequestId",
            tool_action_deliveries.company_id as "companyId",
            tool_action_deliveries.issue_id as "issueId",
            tool_action_deliveries.interaction_id as "interactionId",
            tool_action_deliveries.created_at as "createdAt",
            tool_action_requests.requested_by_agent_id as "agentId"
          from tool_action_deliveries
          inner join tool_action_requests
            on tool_action_requests.id = tool_action_deliveries.action_request_id
            and tool_action_requests.company_id = ${companyId}
            and tool_action_requests.issue_id = any(${sql.param(undeliveredToolDeliveryIssueIds)}::uuid[])
          where tool_action_deliveries.company_id = ${companyId}
            and tool_action_deliveries.delivered_at is null
        )`);
  }
  const withClause = ctes.length > 0 ? sql`with ${sql.join(ctes, sql`, `)}` : sql``;

  const reviewIssuesExpr = loadIssues
    ? sql`(select coalesce(json_agg(t), '[]'::json) from _review_issues t)`
    : emptyJson;

  const activeRunsExpr = loadActiveRuns
    ? sql`(select coalesce(json_agg(t), '[]'::json) from _active_runs t)`
    : emptyJson;

  const fallbackWakeIssueIdExpr = sql`coalesce(
    ${agentWakeupRequests.payload} ->> 'taskId',
    ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'issueId',
    ${agentWakeupRequests.payload} -> '_paperclipWakeContext' ->> 'taskId'
  )`;
  const activeWakeColumns = (issueIdExpr: SQL) => sql`
    ${agentWakeupRequests.id} as "id",
    ${agentWakeupRequests.companyId} as "companyId",
    ${issueIdExpr} as "issueId",
    ${agentWakeupRequests.agentId} as "agentId",
    ${agentWakeupRequests.status} as "status",
    ${agentWakeupRequests.reason} as "reason",
    ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
    ${agentWakeupRequests.runId} as "runId",
    ${agentWakeupRequests.requestedAt} as "createdAt"`;

  const activeWakeBranches: SQL[] = loadActiveWakes
    ? [
        sql`(
          select
            matched."id",
            matched."companyId",
            target."issueId" as "issueId",
            matched."agentId",
            matched."status",
            matched."reason",
            matched."idempotencyKey",
            matched."runId",
            matched."createdAt"
          from unnest(${sql.param(targetReviewIds)}::text[]) as target("issueId")
          cross join lateral (
            select
              ${agentWakeupRequests.id} as "id",
              ${agentWakeupRequests.companyId} as "companyId",
              ${agentWakeupRequests.agentId} as "agentId",
              ${agentWakeupRequests.status} as "status",
              ${agentWakeupRequests.reason} as "reason",
              ${agentWakeupRequests.idempotencyKey} as "idempotencyKey",
              ${agentWakeupRequests.runId} as "runId",
              ${agentWakeupRequests.requestedAt} as "createdAt"
            from ${agentWakeupRequests}
            where ${agentWakeupRequests.companyId} = ${companyId}
              and ${activeWakeupRequestStatusCondition()}
              and (${agentWakeupRequests.payload} ->> 'issueId') = target."issueId"
            offset 0
          ) matched
        )`,
        sql`(
          select ${activeWakeColumns(fallbackWakeIssueIdExpr)}
          from ${agentWakeupRequests}
          where ${agentWakeupRequests.companyId} = ${companyId}
            and ${activeWakeupRequestStatusCondition()}
            and (${agentWakeupRequests.payload} ->> 'issueId') is null
            and ${fallbackWakeIssueIdExpr} = any(${sql.param(targetReviewIds)}::text[])
        )`,
      ]
    : [];
  if (loadActiveToolActionWakes) {
    activeWakeBranches.push(sql`(
      select
        w."id",
        w."companyId",
        w."issueId",
        w."agentId",
        w."status",
        w."reason",
        w."idempotencyKey",
        w."runId",
        w."createdAt"
      from _active_tool_action_wakes w
      inner join tool_action_requests
        on tool_action_requests.id = w."toolActionRequestId"
        and tool_action_requests.company_id = ${companyId}
        and tool_action_requests.issue_id = any(${sql.param(toolActionKeyIssueIds)}::uuid[])
      where exists (select 1 from _active_tool_action_wakes)
        and w."toolActionRequestId" is not null
    )`);
  }

  const activeWakesExpr = loadActiveWakes
    ? sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select distinct on (w."id")
              w."id",
              w."companyId",
              w."issueId",
              w."agentId",
              w."status",
              w."reason",
              w."idempotencyKey",
              w."runId",
              w."createdAt"
            from (
              ${sql.join(activeWakeBranches, sql` union all `)}
            ) w
            order by w."id"
          ) t
        )`
    : emptyJson;

  const runLinkedToolWakesExpr = loadRunLinkedToolWakes
    ? activeRunUuidIds !== undefined
      ? sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              w."id",
              w."runId",
              w."idempotencyKey"
            from (
              select
                agent_wakeup_requests.id as "id",
                agent_wakeup_requests.run_id as "runId",
                agent_wakeup_requests.idempotency_key as "idempotencyKey",
                ${toolActionRequestIdFromKeyExpr(sql`agent_wakeup_requests.idempotency_key`)} as "toolActionRequestId"
              from agent_wakeup_requests
              where agent_wakeup_requests.company_id = ${companyId}
                and agent_wakeup_requests.run_id is not null
                and agent_wakeup_requests.run_id = any(${sql.param(activeRunUuidIds)}::uuid[])
                and agent_wakeup_requests.idempotency_key LIKE 'tool-action-response:%'
                and agent_wakeup_requests.status NOT IN ('skipped', 'failed', 'cancelled')
            ) w
            inner join tool_action_requests
              on tool_action_requests.id = w."toolActionRequestId"
              and tool_action_requests.company_id = ${companyId}
              and tool_action_requests.issue_id = any(${sql.param(toolActionKeyIssueIds)}::uuid[])
            where w."toolActionRequestId" is not null
          ) t
        )`
      : sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              w."id",
              w."runId",
              w."idempotencyKey"
            from (
              select
                agent_wakeup_requests.id as "id",
                agent_wakeup_requests.run_id as "runId",
                agent_wakeup_requests.idempotency_key as "idempotencyKey",
                ${toolActionRequestIdFromKeyExpr(sql`agent_wakeup_requests.idempotency_key`)} as "toolActionRequestId"
              from heartbeat_runs
              inner join agent_wakeup_requests
                on agent_wakeup_requests.company_id = ${companyId}
                and agent_wakeup_requests.run_id is not null
                and agent_wakeup_requests.run_id = heartbeat_runs.id
                and agent_wakeup_requests.idempotency_key LIKE 'tool-action-response:%'
                and agent_wakeup_requests.status NOT IN ('skipped', 'failed', 'cancelled')
              where heartbeat_runs.company_id = ${companyId}
                and heartbeat_runs.status IN ('queued', 'running')
            ) w
            inner join tool_action_requests
              on tool_action_requests.id = w."toolActionRequestId"
              and tool_action_requests.company_id = ${companyId}
              and tool_action_requests.issue_id = any(${sql.param(toolActionKeyIssueIds)}::uuid[])
            where w."toolActionRequestId" is not null
          ) t
        )`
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

  const interactionsExpr = loadInteractions
    ? sql`(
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
              and ${issueThreadInteractions.issueId} = any(${sql.param(uuidTargetReviewIds)}::uuid[])
              and ${reviewCoverageInteractionCondition()}
          ) t
        )`
    : emptyJson;

  const approvalsExpr = loadApprovals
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
            and issue_approvals.issue_id = any(${sql.param(uuidTargetReviewIds)}::uuid[])
        ) t
      )`
    : emptyJson;

  const recoveryActionsExpr = loadRecoveryActions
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
            and ${issueRecoveryActions.sourceIssueId} = any(${sql.param(uuidTargetReviewIds)}::uuid[])
        ) t
      )`
    : emptyJson;

  const strandedRecoverySelect = activeRecoveryIssuesSelect(
    companyId,
    "stranded_issue_recovery",
    targetReviewIds,
  );

  const livenessEscalationSelect = activeRecoveryIssuesSelect(
    companyId,
    "harness_liveness_escalation",
  );

  const recoveryIssuesExpr =
    !loadStrandedRecoveryIssues && !loadLivenessEscalations
      ? emptyJson
      : loadStrandedRecoveryIssues && loadLivenessEscalations
        ? sql`(
              select coalesce(json_agg(t), '[]'::json)
              from ((${strandedRecoverySelect}) union all (${livenessEscalationSelect})) t
            )`
        : loadStrandedRecoveryIssues
          ? sql`(select coalesce(json_agg(t), '[]'::json) from (${strandedRecoverySelect}) t)`
          : sql`(select coalesce(json_agg(t), '[]'::json) from (${livenessEscalationSelect}) t)`;

  const usersExpr = !loadUsers
    ? emptyJson
    : loadIssues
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
      : sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select ${authUsers.id} as "id", ${authUsers.name} as "name"
            from ${authUsers}
            where ${authUsers.id} = any(${sql.param(options.knownUserIds!)}::text[])
          ) t
        )`;

  const undeliveredToolDeliveriesExpr = loadUndeliveredToolDeliveries
    ? sql`(
          select coalesce(json_agg(t), '[]'::json)
          from (
            select
              d."actionRequestId" as "id",
              d."companyId" as "companyId",
              d."issueId" as "issueId",
              d."agentId" as "agentId",
              d."createdAt" as "createdAt"
            from _undelivered_tool_deliveries d
            inner join issue_thread_interactions
              on issue_thread_interactions.id = d."interactionId"
              and issue_thread_interactions.company_id = ${companyId}
            inner join issues
              on issues.id = d."issueId"
              and issues.company_id = ${companyId}
              and issues.assignee_agent_id = d."agentId"
            inner join agents
              on agents.id = d."agentId"
              and agents.company_id = ${companyId}
            where exists (select 1 from _undelivered_tool_deliveries)
              and issue_thread_interactions.status <> 'pending'
              and agents.status NOT IN ('paused', 'terminated', 'pending_approval')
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
      ${withClause}
      select
        ${reviewIssuesExpr} as "reviewIssues",
        ${activeRunsExpr} as "activeRuns",
        ${activeWakesExpr} as "activeWakes",
        ${undeliveredToolDeliveriesExpr} as "undeliveredToolDeliveries",
        ${runLinkedToolWakesExpr} as "runLinkedToolWakes",
        ${agentsExpr} as "agents",
        ${interactionsExpr} as "interactions",
        ${approvalsExpr} as "approvals",
        ${recoveryActionsExpr} as "recoveryActions",
        ${recoveryIssuesExpr} as "recoveryIssues",
        ${usersExpr} as "users"
    ) as _bundle`);

  return {
    reviewIssues: parseJsonArray<RawSelectedReviewIssue>(bundle?.reviewIssues).map((row) => ({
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
