import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import {
  agentWakeupRequests,
  chatActions,
  companies,
  issues,
  type Db,
} from "@paperclipai/db";
import { chatActionDeadline } from "./chat-action-work.js";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { activeIssueInteractionCondition } from "./issue-question-context.js";
import { boundedJsonString } from "./task-interruption-loaders.js";

export type ActiveInterruptionContextAndGates = {
  agentRows: Array<{ id: string; status: string; pauseReason: string | null; adapterType: string; aiConnectionId: string | null }>;
  projectRows: Array<{ id: string; pausedAt: Date | null; pauseReason: string | null }>;
  pausedIssueIds: string[];
  approvalIssueIds: string[];
  questionIssueIds: string[];
  company: { status: string; pauseReason: string | null } | null;
};

export async function loadActiveInterruptionContextAndGates(
  db: Db,
  companyId: string,
  params: {
    activeIds: readonly string[];
    agentIds: readonly string[];
    projectIds: readonly string[];
  },
): Promise<ActiveInterruptionContextAndGates> {
  if (!params.activeIds.length) {
    return {
      agentRows: [],
      projectRows: [],
      pausedIssueIds: [],
      approvalIssueIds: [],
      questionIssueIds: [],
      company: null,
    };
  }
  const agentsSubquery = params.agentIds.length
    ? sql<Array<{ id: string; status: string; pauseReason: string | null; adapterType: string; aiConnectionId: string | null }>>`coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', "agents"."id",
          'status', "agents"."status",
          'pauseReason', "agents"."pause_reason",
          'adapterType', "agents"."adapter_type",
          'aiConnectionId', "agents"."runtime_config"->'aiConnection'->>'connectionId'
        ))
        from "agents"
        where "agents"."company_id" = "companies"."id"
          and "agents"."id" = any(${sql.param([...params.agentIds])}::uuid[])
      ), '[]'::jsonb)`
    : sql<Array<{ id: string; status: string; pauseReason: string | null; adapterType: string; aiConnectionId: string | null }>>`'[]'::jsonb`;

  const projectsSubquery = params.projectIds.length
    ? sql<Array<{ id: string; pausedAt: string | null; pauseReason: string | null }>>`coalesce((
        select jsonb_agg(jsonb_build_object(
          'id', "projects"."id",
          'pausedAt', "projects"."paused_at",
          'pauseReason', "projects"."pause_reason"
        ))
        from "projects"
        where "projects"."company_id" = "companies"."id"
          and "projects"."id" = any(${sql.param([...params.projectIds])}::uuid[])
      ), '[]'::jsonb)`
    : sql<Array<{ id: string; pausedAt: string | null; pauseReason: string | null }>>`'[]'::jsonb`;

  const activeIdsParam = sql.param([...params.activeIds]);

  const [row] = await db
    .select({
      companyStatus: companies.status,
      companyPauseReason: companies.pauseReason,
      agentRows: agentsSubquery,
      projectRows: projectsSubquery,
      pausedIssueIds: sql<string[]>`coalesce((
        select jsonb_agg("issue_tree_hold_members"."issue_id")
        from "issue_tree_hold_members"
        inner join "issue_tree_holds"
          on "issue_tree_holds"."company_id" = "issue_tree_hold_members"."company_id"
          and "issue_tree_holds"."id" = "issue_tree_hold_members"."hold_id"
        where "issue_tree_hold_members"."company_id" = "companies"."id"
          and "issue_tree_hold_members"."issue_id" = any(${activeIdsParam}::uuid[])
          and "issue_tree_holds"."status" = 'active'
          and "issue_tree_holds"."mode" = 'pause'
      ), '[]'::jsonb)`,
      approvalIssueIds: sql<string[]>`coalesce((
        select jsonb_agg("issue_approvals"."issue_id")
        from "issue_approvals"
        inner join "approvals"
          on "approvals"."company_id" = "issue_approvals"."company_id"
          and "approvals"."id" = "issue_approvals"."approval_id"
        where "issue_approvals"."company_id" = "companies"."id"
          and "issue_approvals"."issue_id" = any(${activeIdsParam}::uuid[])
          and "approvals"."status" in ('pending', 'revision_requested')
      ), '[]'::jsonb)`,
      questionIssueIds: sql<string[]>`coalesce((
        select jsonb_agg(distinct "issue_thread_interactions"."issue_id")
        from "issue_thread_interactions"
        where "issue_thread_interactions"."company_id" = "companies"."id"
          and "issue_thread_interactions"."issue_id" = any(${activeIdsParam}::uuid[])
          and "issue_thread_interactions"."kind" = 'ask_user_questions'
          and "issue_thread_interactions"."status" = 'pending'
          and ${activeIssueInteractionCondition()}
      ), '[]'::jsonb)`,
    })
    .from(companies)
    .where(eq(companies.id, companyId));

  if (!row) {
    return {
      agentRows: [],
      projectRows: [],
      pausedIssueIds: [],
      approvalIssueIds: [],
      questionIssueIds: [],
      company: null,
    };
  }
  return {
    agentRows: Array.isArray(row.agentRows) ? row.agentRows : [],
    projectRows: Array.isArray(row.projectRows)
      ? row.projectRows.map((project) => ({
          id: project.id,
          pausedAt: project.pausedAt ? new Date(project.pausedAt) : null,
          pauseReason: project.pauseReason,
        }))
      : [],
    pausedIssueIds: Array.isArray(row.pausedIssueIds) ? row.pausedIssueIds : [],
    approvalIssueIds: Array.isArray(row.approvalIssueIds) ? row.approvalIssueIds : [],
    questionIssueIds: Array.isArray(row.questionIssueIds) ? row.questionIssueIds : [],
    company: { status: row.companyStatus, pauseReason: row.companyPauseReason },
  };
}

export async function loadAdmissionWaits(
  db: Db,
  companyId: string,
  startingIssueIdsWithoutRun: readonly string[],
  wakeIssue: SQL<string>,
  reasonSql: SQL<string | null>,
) {
  if (!startingIssueIdsWithoutRun.length) return [];
  return db
    .selectDistinctOn([wakeIssue], {
      issueId: wakeIssue,
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      reason: reasonSql,
      agentId: agentWakeupRequests.agentId,
    })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(wakeIssue, [...startingIssueIdsWithoutRun]),
    ))
    .orderBy(wakeIssue, desc(agentWakeupRequests.requestedAt), desc(agentWakeupRequests.id));
}

export async function loadInterruptWaits(
  db: Db,
  companyId: string,
  interruptQueueIds: readonly string[],
  wakeIssue: SQL<string>,
  queuedInterruptRequestedAt: SQL<string | null>,
) {
  if (!interruptQueueIds.length) return [];
  return db.select({
    issueId: wakeIssue,
    id: agentWakeupRequests.id,
    requestedAt: agentWakeupRequests.requestedAt,
    queuedInterruptRequestedAt,
  })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.id, [...interruptQueueIds]),
      sql`${agentWakeupRequests.status} = 'deferred_issue_execution'`,
      sql`${agentWakeupRequests.payload}#>>'{queuedCommentInterrupt,actorId}' is not null`,
    ));
}

export async function loadPersonRequestedRunIds(
  db: Db,
  companyId: string,
  queuedContinuationIds: readonly string[],
): Promise<Set<string>> {
  if (!queuedContinuationIds.length) return new Set();
  const rows = await db.select({ runId: agentWakeupRequests.runId })
    .from(agentWakeupRequests)
    .where(and(
      eq(agentWakeupRequests.companyId, companyId),
      inArray(agentWakeupRequests.runId, [...queuedContinuationIds]),
      sql`${agentWakeupRequests.requestedByActorType} = 'user'`,
    ));
  return new Set(rows.flatMap((row) => (row.runId ? [row.runId] : [])));
}

export async function loadWaitingOnOpenSubtasks(
  db: Db,
  companyId: string,
  parentIds: readonly string[],
): Promise<Set<string>> {
  if (!parentIds.length) return new Set();
  const rows = await db.selectDistinct({ parentId: issues.parentId })
    .from(issues)
    .where(and(
      eq(issues.companyId, companyId),
      inArray(issues.parentId, [...parentIds]),
      sql`${issues.status} not in ('done', 'cancelled')`,
    ));
  return new Set(rows.flatMap((row) => (row.parentId ? [row.parentId] : [])));
}

export function loadDeferredInterruptionWaits(
  db: Db,
  companyId: string,
  ids: readonly string[],
  unpricedUsageWait: (reason: SQL, message: SQL) => SQL<string | null>,
) {
  const uniqueIds = [...new Set(ids)];
  const wakeIssue = sql<string>`${agentWakeupRequests.payload}->>'issueId'`;
  const distinctDeferredWaits = sql`(
    with matched_deferred_waits as materialized (
      select
        target.issue_id as wait_issue_id,
        matched.wait_id,
        matched.wait_company_id,
        matched.wait_agent_id,
        matched.wait_requested_at,
        matched.wait_requested_by_actor_id,
        matched.payload_obj
      from unnest(${sql.param(uniqueIds)}::text[]) as target(issue_id)
      inner join lateral (
        select
          ${agentWakeupRequests.id} as wait_id,
          ${agentWakeupRequests.companyId} as wait_company_id,
          ${agentWakeupRequests.agentId} as wait_agent_id,
          ${agentWakeupRequests.requestedAt} as wait_requested_at,
          ${agentWakeupRequests.requestedByActorId} as wait_requested_by_actor_id,
          jsonb_path_query_first(${agentWakeupRequests.payload}, 'strict $ ? (@.type() == "object")') as payload_obj
        from ${agentWakeupRequests}
        where ${agentWakeupRequests.companyId} = ${companyId}
          and ${wakeIssue} = target.issue_id
          and ${agentWakeupRequests.status} = 'deferred_issue_execution'
          and ${agentWakeupRequests.requestedByActorType} = 'user'
        offset 0
      ) matched on true
    )
    select distinct on (
      mdw.wait_issue_id,
      coalesce(jsonb_typeof(wp."taskRetry"->'sourceRunId') = 'string', false)
    )
      mdw.wait_issue_id,
      mdw.wait_id,
      mdw.wait_company_id,
      mdw.wait_agent_id,
      mdw.wait_requested_at,
      mdw.wait_requested_by_actor_id,
      ${boundedJsonString(sql`wp."taskRetry"->'sourceRunId'`, 160)} as source_run_id,
      (wp."taskRetry"->>'sourceRunId') as raw_source_run_id,
      ${canonicalExecutionUuid(sql`wp."taskRetry"->>'chatActionId'`)} as chat_action_id,
      ${boundedJsonString(
        sql`to_jsonb(${unpricedUsageWait(sql`wp."executionWait"->>'reason'`, sql`wp."executionWait"->>'message'`)})`,
        80,
      )} as execution_wait_reason,
      coalesce(
        jsonb_typeof(wp."commentId") = 'string'
        or jsonb_array_length(
          case when jsonb_typeof(wp."_paperclipWakeContext"->'wakeCommentIds') = 'array'
            then wp."_paperclipWakeContext"->'wakeCommentIds'
          end
        ) > 0,
        false
      ) as queued_comment
    from matched_deferred_waits mdw
    left join lateral jsonb_to_record(mdw.payload_obj) as wp(
      "taskRetry" jsonb,
      "executionWait" jsonb,
      "commentId" jsonb,
      "_paperclipWakeContext" jsonb
    ) on true
    order by
      mdw.wait_issue_id,
      coalesce(jsonb_typeof(wp."taskRetry"->'sourceRunId') = 'string', false),
      mdw.wait_requested_at desc,
      mdw.wait_id desc
  ) as distinct_deferred_waits`;

  return db
    .select({
      issueId: sql<string>`distinct_deferred_waits.wait_issue_id`,
      id: sql<string>`distinct_deferred_waits.wait_id`,
      requestedAt: sql<Date>`distinct_deferred_waits.wait_requested_at`.mapWith(agentWakeupRequests.requestedAt),
      requestedByActorId: sql<string | null>`distinct_deferred_waits.wait_requested_by_actor_id`,
      sourceRunId: sql<string | null>`distinct_deferred_waits.source_run_id`,
      executionWaitReason: sql<string | null>`distinct_deferred_waits.execution_wait_reason`,
      preparationStatus: chatActions.status,
      preparationRetryAt: chatActionDeadline("failed_run_retry"),
      preparationUpdatedAt: chatActions.updatedAt,
      queuedComment: sql<boolean>`distinct_deferred_waits.queued_comment`,
    })
    .from(distinctDeferredWaits)
    .leftJoin(chatActions, and(
      sql`distinct_deferred_waits.chat_action_id is not null`,
      sql`${chatActions.companyId} = distinct_deferred_waits.wait_company_id`,
      sql`${chatActions.id} = distinct_deferred_waits.chat_action_id`,
      sql`${chatActions.kind} = 'failed_run_retry'`,
      sql`${chatActions.payload}->>'taskRetryIntentId' = distinct_deferred_waits.wait_id::text`,
      sql`${chatActions.payload}->>'issueId' = distinct_deferred_waits.wait_issue_id`,
      sql`${chatActions.payload}->>'agentId' = distinct_deferred_waits.wait_agent_id::text`,
      sql`${chatActions.payload}->>'failedRunId' = distinct_deferred_waits.raw_source_run_id`,
      sql`${chatActions.status} in ('issued', 'processing', 'failed', 'cancelled')`,
    ));
}
