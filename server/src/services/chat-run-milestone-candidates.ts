import { sql, Subquery } from "drizzle-orm";
import { chatConversations, heartbeatRuns } from "@paperclipai/db";
import type { ChatRunMilestoneScope } from "./chat-run-milestone-notifications.js";

export const chatRunMilestoneBoundIssueId = sql<string>`"heartbeat_runs"."bound_issue_id"`;

const hrBoundIssueIdExpr = sql`coalesce(hr.native_issue_id::text, hr.issue_id::text, case when jsonb_typeof(hr.context_snapshot->'issueId') = 'string' then nullif(btrim(hr.context_snapshot->>'issueId'), '') end, case when jsonb_typeof(hr.context_snapshot->'taskId') = 'string' then nullif(btrim(hr.context_snapshot->>'taskId'), '') end)`;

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
      select hr.id, hr.company_id, hr.agent_id, hr.status,
        hr.error_code, hr.updated_at, hr.native_issue_id,
        hr.issue_id, hr.context_snapshot, hr.result_json,
        ai.issue_id as bound_issue_id
      from active_issues ai
      inner join ${heartbeatRuns} hr
        on hr.company_id = ai.company_id
        and ${hrBoundIssueIdExpr} = ai.issue_id::text
        and ${hrBoundIssueIdExpr} is not null
        and hr.updated_at >= ${sinceIso}::timestamptz
    )
    select * from chat_milestone_runs
  `, selectedFields, "heartbeat_runs");
}
