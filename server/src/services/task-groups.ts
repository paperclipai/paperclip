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

async function loadFacts(db: Connection, companyId: string, taskIds: readonly string[], viewerUserId: string | null, readable: SQL, withSubtasks: boolean) {
  if (!taskIds.length) return [];
  const rows = await db.execute(sql`
    select task.id, task.parent_id, task.status,
      (select ${issueThreadInteractions.kind} from ${issueThreadInteractions}
        where ${issueThreadInteractions.companyId} = ${companyId} and ${issueThreadInteractions.issueId} = task.id
          and ${pendingRequestCondition(viewerUserId)}
        order by ${issueThreadInteractions.kind} = 'ask_user_questions' limit 1) as request_kind,
      (select run.status from heartbeat_runs run
        where run.company_id = ${companyId} and run.issue_id = task.id and run.status in ('running', 'queued')
        order by run.status = 'running' desc limit 1) as run_status,
      exists (select 1 from issue_recovery_actions action
        where action.company_id = ${companyId} and action.source_issue_id = task.id
          and action.status in ('active', 'escalated') and action.owner_type = 'board') as stopped,
      (exists (select 1 from issue_recovery_actions action
        where action.company_id = ${companyId} and action.source_issue_id = task.id
          and action.status in ('active', 'escalated') and action.owner_type <> 'board')
        or exists (select 1 from heartbeat_runs run
          where run.company_id = ${companyId} and run.issue_id = task.id and run.status = 'scheduled_retry')) as retrying,
      case when task.execution_policy->'monitor' is not null
        and coalesce(task.execution_state#>>'{monitor,status}', 'scheduled') = 'scheduled'
        then task.monitor_next_check_at end as next_check_at,
      (task.execution_state->>'status' = 'pending'
        and task.execution_state#>>'{currentParticipant,type}' = 'agent') is true as agent_review,
      (select json_agg(json_build_object('identifier', case when ${readable} then ${issues.identifier} end, 'cancelled', ${issues.status} = 'cancelled') order by ${issues.createdAt})
        from issue_relations relation join issues on ${issues.id} = relation.issue_id
        where relation.company_id = ${companyId} and relation.related_issue_id = task.id and relation.type = 'blocks'
          and ${issues.status} <> 'done') as blockers,
      case when task.assignee_user_id is not null then
          case when task.assignee_user_id = ${viewerUserId}::text then 'viewer' else 'other_person' end
        when task.assignee_agent_id is not null then 'agent' end as assignee,
      exists (select 1 from heartbeat_runs run
        where run.company_id = ${companyId} and run.issue_id = task.id) as ever_ran
    from issues task
    where task.company_id = ${companyId} and task.hidden_at is null
      and ${withSubtasks ? sql`(task.id = any(${uuidArrayParam(taskIds)}) or (task.parent_id = any(${uuidArrayParam(taskIds)})
          and exists (select 1 from issues where ${issues.id} = task.id and ${readable})))`
        : sql`task.id = any(${uuidArrayParam(taskIds)})`}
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
  const rows = await loadFacts(db, input.companyId, input.taskIds, input.viewerUserId ?? null, sql`false`, false);
  return new Map(rows.map(row => [row.id, factsFrom(row)]));
}

export async function loadTaskGroups(db: Connection, input: { companyId: string; taskIds: readonly string[]; viewerUserId: string; readable: SQL }) {
  const rows = await loadFacts(db, input.companyId, input.taskIds, input.viewerUserId, input.readable, true);
  const subtasks = new Map<string, TaskGroupState[]>();
  for (const row of rows) {
    if (row.parent_id) subtasks.set(row.parent_id, [...subtasks.get(row.parent_id) ?? [], deriveTaskGroup(factsFrom(row))]);
  }
  const wanted = new Set(input.taskIds);
  return new Map(rows.filter(row => wanted.has(row.id))
    .map(row => [row.id, deriveTaskGroup(factsFrom(row), subtasks.get(row.id))]));
}
