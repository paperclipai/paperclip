import { sql, type SQL } from "drizzle-orm";
import { issues, issueThreadInteractions, type Db } from "@paperclipai/db";
import { deriveTaskGroup, type TaskGroupFacts, type TaskGroupState } from "@paperclipai/shared";
import { activeIssueInteractionCondition } from "./issue-question-context.js";
import { uuidArrayParam } from "../database-id-filter.js";

type Connection = Pick<Db, "execute">;

export const PERSON_REQUEST_KINDS = ["ask_user_questions", "request_confirmation", "request_checkbox_confirmation",
  "request_item_verdicts", "request_decision_view", "connection_intent", "suggest_tasks"] as const;

export function personRequestKindCondition() {
  return sql<boolean>`${issueThreadInteractions.kind} in (${sql.join(PERSON_REQUEST_KINDS.map(kind => sql`${kind}`), sql`, `)})`;
}

function pendingRequestCondition(viewerUserId: string | null) {
  return sql<boolean>`(${issueThreadInteractions.status} = 'pending' and ${personRequestKindCondition()}
    and ${issueThreadInteractions.addresseeAgentId} is null
    and (${viewerUserId}::text is null or ${issueThreadInteractions.addresseeUserId} is null
      or ${issueThreadInteractions.addresseeUserId} = ${viewerUserId})
    and ${activeIssueInteractionCondition()})`;
}

/** The task waits for an answer from this person right now. */
export function taskAsksPersonCondition(companyId: string, userId: string) {
  return sql<boolean>`exists (select 1 from ${issueThreadInteractions}
    where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${issues.id}
      and ${pendingRequestCondition(userId)})`;
}

/** The task has an unanswered request for this person, however old, or has asked them something since a point in time. */
export function taskAskedPersonCondition(companyId: string, userId: string, since: Date | null = null) {
  const after = since?.toISOString() ?? "-infinity";
  return sql<boolean>`exists (select 1 from ${issueThreadInteractions}
    where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = ${issues.id}
      and ${personRequestKindCondition()}
      and ${issueThreadInteractions.addresseeAgentId} is null
      and (${issueThreadInteractions.addresseeUserId} is null or ${issueThreadInteractions.addresseeUserId} = ${userId})
      and (${issueThreadInteractions.status} = 'pending'
        or greatest(${issueThreadInteractions.createdAt}, ${issueThreadInteractions.resolvedAt}) >= ${after}::timestamptz))`;
}

type FactRow = {
  id: string; parent_id: string | null; status: string; request_kind: string | null; run_status: string | null;
  stopped: boolean; retrying: boolean; next_check_at: string | Date | null; agent_review: boolean;
  blockers: TaskGroupFacts["openBlockers"] | null; assignee: TaskGroupFacts["assignee"]; ever_ran: boolean;
};

async function loadFacts(
  db: Connection,
  companyId: string,
  taskIds: readonly string[],
  viewerUserId: string | null,
  readable: SQL,
  withSubtasks: boolean,
  skipTerminalNonRequestFacts: boolean,
) {
  if (!taskIds.length) return [];
  const requestedIdsParam = uuidArrayParam(taskIds);
  const activeTaskFilter = skipTerminalNonRequestFacts
    ? sql`where vt.status not in ('done', 'cancelled') and pr.request_kind is null`
    : sql``;
  const stateProbeFilter = skipTerminalNonRequestFacts
    ? sql`where ar.run_status is null
        and not coalesce(ar.has_scheduled_retry, false)
        and not coalesce(rec.retrying, false)
        and not coalesce(rec.stopped, false)`
    : sql``;
  const rows = await db.execute(sql`
    with visible_tasks as materialized (
      select
        ${issues.id} as id,
        ${issues.parentId} as parent_id,
        ${issues.status} as status,
        ${issues.assigneeUserId} as assignee_user_id,
        ${issues.assigneeAgentId} as assignee_agent_id,
        ${issues.monitorNextCheckAt} as monitor_next_check_at
      from ${issues}
      where ${issues.companyId} = ${companyId}
        and ${issues.hiddenAt} is null
        and ${issues.id} = any(${requestedIdsParam})
      ${withSubtasks ? sql`
      union all
      select
        ${issues.id} as id,
        ${issues.parentId} as parent_id,
        ${issues.status} as status,
        ${issues.assigneeUserId} as assignee_user_id,
        ${issues.assigneeAgentId} as assignee_agent_id,
        ${issues.monitorNextCheckAt} as monitor_next_check_at
      from ${issues}
      where ${issues.companyId} = ${companyId}
        and ${issues.hiddenAt} is null
        and ${issues.parentId} = any(${requestedIdsParam})
        and not (${issues.id} = any(${requestedIdsParam}))
        and ${readable}
      ` : sql``}
    ),
    pending_requests as materialized (
      select distinct on (${issueThreadInteractions.issueId})
        ${issueThreadInteractions.issueId} as issue_id,
        ${issueThreadInteractions.kind} as request_kind
      from ${issueThreadInteractions}
      where ${issueThreadInteractions.companyId} = ${companyId}
        and ${issueThreadInteractions.issueId} = any(array(select id from visible_tasks))
        and ${pendingRequestCondition(viewerUserId)}
      order by ${issueThreadInteractions.issueId}, (${issueThreadInteractions.kind} = 'ask_user_questions') asc
    ),
    active_task_ids as materialized (
      select vt.id
      from visible_tasks vt
      left join pending_requests pr on pr.issue_id = vt.id
      ${activeTaskFilter}
    ),
    active_runs as materialized (
      select
        run.issue_id,
        case
          when bool_or(run.status = 'running') then 'running'
          when bool_or(run.status = 'queued') then 'queued'
        end as run_status,
        bool_or(run.status = 'scheduled_retry') as has_scheduled_retry
      from heartbeat_runs run
      where run.company_id = ${companyId}
        and run.issue_id = any(array(select id from active_task_ids))
        and run.status in ('running', 'queued', 'scheduled_retry')
      group by run.issue_id
    ),
    active_recovery as materialized (
      select
        action.source_issue_id as issue_id,
        bool_or(action.owner_type = 'board') as stopped,
        bool_or(action.owner_type <> 'board') as retrying
      from issue_recovery_actions action
      where action.company_id = ${companyId}
        and action.source_issue_id = any(array(select id from active_task_ids))
        and action.status in ('active', 'escalated')
      group by action.source_issue_id
    ),
    open_blockers as materialized (
      select
        relation.related_issue_id as issue_id,
        json_agg(
          json_build_object(
            'identifier', case when ${readable} then ${issues.identifier} end,
            'cancelled', ${issues.status} = 'cancelled'
          )
          order by ${issues.createdAt}
        ) as blockers
      from issue_relations relation
      join ${issues} on ${issues.id} = relation.issue_id
      where relation.company_id = ${companyId}
        and relation.related_issue_id = any(array(select id from active_task_ids))
        and relation.type = 'blocks'
        and ${issues.status} <> 'done'
      group by relation.related_issue_id
    ),
    state_facts as materialized (
      select
        vt.id,
        case
          when vt.monitor_next_check_at is not null
            and s.execution_policy->'monitor' is not null
            and coalesce(es.val#>>'{monitor,status}', 'scheduled') = 'scheduled'
          then vt.monitor_next_check_at
        end as next_check_at,
        (es.val->>'status' = 'pending'
          and es.val#>>'{currentParticipant,type}' = 'agent') is true as agent_review
      from visible_tasks vt
      join active_task_ids ati on ati.id = vt.id
      left join active_runs ar on ar.issue_id = vt.id
      left join active_recovery rec on rec.issue_id = vt.id
      join ${issues} s on s.id = vt.id
      cross join lateral (select s.execution_state as val offset 0) es
      ${stateProbeFilter}
    )
    select
      vt.id,
      vt.parent_id,
      vt.status,
      pr.request_kind,
      ar.run_status,
      coalesce(rec.stopped, false) as stopped,
      (coalesce(rec.retrying, false) or coalesce(ar.has_scheduled_retry, false)) as retrying,
      sf.next_check_at,
      coalesce(sf.agent_review, false) as agent_review,
      ob.blockers,
      case
        when vt.assignee_user_id is not null then
          case when vt.assignee_user_id = ${viewerUserId}::text then 'viewer' else 'other_person' end
        when vt.assignee_agent_id is not null then 'agent'
      end as assignee,
      case
        when ati.id is null then false
        when ar.issue_id is not null then true
        ${skipTerminalNonRequestFacts
          ? sql`when vt.status not in ('todo', 'in_progress')
              or coalesce(rec.stopped, false)
              or coalesce(rec.retrying, false)
              or ob.blockers is not null
              or sf.next_check_at is not null
              or coalesce(sf.agent_review, false)
            then false`
          : sql``}
        else exists (
          select 1 from heartbeat_runs run
          where run.company_id = ${companyId} and run.issue_id = vt.id
        )
      end as ever_ran
    from visible_tasks vt
    left join pending_requests pr on pr.issue_id = vt.id
    left join active_task_ids ati on ati.id = vt.id
    left join active_runs ar on ar.issue_id = vt.id
    left join active_recovery rec on rec.issue_id = vt.id
    left join open_blockers ob on ob.issue_id = vt.id
    left join state_facts sf on sf.id = vt.id
  `);
  return Array.from(rows as unknown as Iterable<FactRow>);
}

function factsFrom(row: FactRow): TaskGroupFacts {
  return {
    status: row.status,
    request: row.request_kind === null ? null : row.request_kind === "ask_user_questions" ? "question" : "decision",
    run: row.run_status === "running" || row.run_status === "queued" ? row.run_status : null,
    stopped: row.stopped, retrying: row.retrying, agentReview: row.agent_review, everRan: row.ever_ran,
    nextCheckAt: row.next_check_at === null ? null : new Date(row.next_check_at).toISOString(),
    openBlockers: row.blockers ?? [], assignee: row.assignee,
  };
}

export async function loadTaskGroupFacts(db: Connection, input: { companyId: string; taskIds: readonly string[]; viewerUserId?: string | null }) {
  const rows = await loadFacts(db, input.companyId, input.taskIds, input.viewerUserId ?? null, sql`false`, false, false);
  return new Map(rows.map(row => [row.id, factsFrom(row)]));
}

export async function loadTaskGroups(db: Connection, input: { companyId: string; taskIds: readonly string[]; viewerUserId: string; readable: SQL }) {
  const rows = await loadFacts(db, input.companyId, input.taskIds, input.viewerUserId, input.readable, true, true);
  const subtasks = new Map<string, TaskGroupState[]>();
  for (const row of rows) {
    if (row.parent_id) subtasks.set(row.parent_id, [...subtasks.get(row.parent_id) ?? [], deriveTaskGroup(factsFrom(row))]);
  }
  const wanted = new Set(input.taskIds);
  return new Map(rows.filter(row => wanted.has(row.id))
    .map(row => [row.id, deriveTaskGroup(factsFrom(row), subtasks.get(row.id))]));
}
