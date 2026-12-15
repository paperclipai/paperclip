import { sql, Subquery } from "drizzle-orm";
import { chatConversations, heartbeatRuns } from "@paperclipai/db";
import type { ChatRunMilestoneScope } from "./chat-run-milestone-notifications.js";

export function chatRunMilestoneSource(since: Date, scope?: ChatRunMilestoneScope) {
  const selectedFields = {
    id: heartbeatRuns.id,
    companyId: heartbeatRuns.companyId,
    agentId: heartbeatRuns.agentId,
    status: heartbeatRuns.status,
    errorCode: heartbeatRuns.errorCode,
    updatedAt: heartbeatRuns.updatedAt,
    nativeIssueId: heartbeatRuns.nativeIssueId,
    issueId: heartbeatRuns.issueId,
    contextSnapshot: heartbeatRuns.contextSnapshot,
    resultJson: heartbeatRuns.resultJson,
  };
  const sinceIso = since.toISOString();
  const scopeCompanyFilter = scope
    ? sql`and ${chatConversations.companyId} = ${scope.companyId}::uuid`
    : sql``;
  const scopeIssueFilter = scope?.issueId
    ? sql`and ${chatConversations.issueId} = ${scope.issueId}::uuid`
    : sql``;
  const runColumns = sql`
    hr.id, hr.company_id, hr.agent_id, hr.status,
    hr.error_code, hr.updated_at, hr.native_issue_id,
    hr.issue_id, hr.context_snapshot, hr.result_json
  `;
  return new Subquery(sql`
    with active_issues as materialized (
      select distinct ${chatConversations.companyId} as company_id,
        ${chatConversations.issueId} as issue_id
      from ${chatConversations}
      where ${chatConversations.state} in ('active', 'waiting')
        ${scopeCompanyFilter}
        ${scopeIssueFilter}
    ),
    chat_milestone_runs as materialized (
      select ${runColumns}
      from active_issues ai
      inner join ${heartbeatRuns} hr
        on hr.company_id = ai.company_id
        and hr.native_issue_id is not null
        and hr.native_issue_id = ai.issue_id
      where hr.updated_at >= ${sinceIso}::timestamptz
      union all
      select ${runColumns}
      from active_issues ai
      inner join ${heartbeatRuns} hr
        on hr.company_id = ai.company_id
        and hr.issue_id = ai.issue_id
      where hr.native_issue_id is null
        and hr.updated_at >= ${sinceIso}::timestamptz
      union all
      select ${runColumns}
      from active_issues ai
      inner join ${heartbeatRuns} hr
        on hr.company_id = ai.company_id
        and (hr.context_snapshot ->> 'issueId') = ai.issue_id::text
      where hr.native_issue_id is null
        and hr.issue_id is null
        and jsonb_typeof(hr.context_snapshot -> 'issueId') = 'string'
        and hr.updated_at >= ${sinceIso}::timestamptz
      union all
      select ${runColumns}
      from active_issues ai
      inner join ${heartbeatRuns} hr
        on hr.company_id = ai.company_id
        and (hr.context_snapshot ->> 'taskId') = ai.issue_id::text
      where hr.native_issue_id is null
        and hr.issue_id is null
        and (
          jsonb_typeof(hr.context_snapshot -> 'issueId') is distinct from 'string'
          or nullif(btrim(hr.context_snapshot ->> 'issueId'), '') is null
        )
        and jsonb_typeof(hr.context_snapshot -> 'taskId') = 'string'
        and hr.updated_at >= ${sinceIso}::timestamptz
      union all
      select ${runColumns}
      from (select distinct company_id from active_issues) ac
      inner join ${heartbeatRuns} hr
        on hr.company_id = ac.company_id
        and hr.issue_id is null
        and hr.native_issue_id is null
      where hr.updated_at >= ${sinceIso}::timestamptz
        and (
          (
            jsonb_typeof(hr.context_snapshot -> 'issueId') = 'string'
            and (hr.context_snapshot ->> 'issueId') <> btrim(hr.context_snapshot ->> 'issueId')
            and exists (
              select 1 from active_issues ai
              where ai.company_id = hr.company_id
                and ai.issue_id::text = nullif(btrim(hr.context_snapshot ->> 'issueId'), '')
            )
          )
          or (
            (
              jsonb_typeof(hr.context_snapshot -> 'issueId') is distinct from 'string'
              or nullif(btrim(hr.context_snapshot ->> 'issueId'), '') is null
            )
            and jsonb_typeof(hr.context_snapshot -> 'taskId') = 'string'
            and (hr.context_snapshot ->> 'taskId') <> btrim(hr.context_snapshot ->> 'taskId')
            and exists (
              select 1 from active_issues ai
              where ai.company_id = hr.company_id
                and ai.issue_id::text = nullif(btrim(hr.context_snapshot ->> 'taskId'), '')
            )
          )
        )
    )
    select * from chat_milestone_runs
  `, selectedFields, "heartbeat_runs");
}
