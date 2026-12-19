import { sql, Subquery } from "drizzle-orm";
import { chatConversations, chatEndpoints, chatGitHubConfigurations, heartbeatRuns } from "@paperclipai/db";
import type { ChatRunMilestoneScope } from "./chat-run-milestone-notifications.js";

export const chatRunMilestoneBoundIssueId = sql<string>`"heartbeat_runs"."bound_issue_id"`;
export const chatRunMilestoneConversationId = sql<string>`"heartbeat_runs"."conversation_id"`;
export const chatRunMilestoneEndpointId = sql<string>`"heartbeat_runs"."endpoint_id"`;
export const chatRunMilestoneAllowsAutomaticRunPublication = sql<boolean>`"heartbeat_runs"."allows_automatic_run_publication"`;

const hrBoundIssueIdExpr = sql`coalesce(hr.native_issue_id::text, hr.issue_id::text, case when jsonb_typeof(hr.context_snapshot->'issueId') = 'string' then nullif(btrim(hr.context_snapshot->>'issueId'), '') end, case when jsonb_typeof(hr.context_snapshot->'taskId') = 'string' then nullif(btrim(hr.context_snapshot->>'taskId'), '') end)`;

export function chatRunAutomaticMilestoneSource(since: Date, scope?: ChatRunMilestoneScope) {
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
    ? sql`and c.company_id = ${scope.companyId}::uuid`
    : sql``;
  const scopeIssueFilter = scope?.issueId
    ? sql`and c.issue_id = ${scope.issueId}::uuid`
    : sql``;
  return new Subquery(sql`
    with active_endpoint_issues as materialized (
      select distinct
        c.company_id,
        c.issue_id,
        c.endpoint_id
      from ${chatConversations} c
      where c.state in ('active', 'waiting')
        ${scopeCompanyFilter}
        ${scopeIssueFilter}
    ),
    active_conversations as materialized (
      select
        c.company_id,
        c.issue_id,
        c.id as conversation_id,
        c.endpoint_id,
        e.assigned_agent_id,
        (
          e.provider <> 'github'
          or not exists (
            select 1
            from ${chatGitHubConfigurations} g
            where g.company_id = e.company_id
              and g.endpoint_id = e.id
          )
        ) as allows_automatic_run_publication
      from active_endpoint_issues aei
      inner join ${chatEndpoints} e
        on e.company_id = aei.company_id
        and e.id = aei.endpoint_id
        and e.publication_mode = 'automatic'
      inner join ${chatConversations} c
        on c.company_id = aei.company_id
        and c.issue_id = aei.issue_id
        and c.endpoint_id = aei.endpoint_id
        and c.state in ('active', 'waiting')
    ),
    chat_milestone_runs as materialized (
      select hr.id, hr.company_id, hr.agent_id, hr.status,
        hr.error_code, hr.updated_at, hr.native_issue_id,
        hr.issue_id, hr.context_snapshot, hr.result_json,
        ac.issue_id as bound_issue_id,
        ac.conversation_id,
        ac.endpoint_id,
        ac.allows_automatic_run_publication
      from active_conversations ac
      inner join ${heartbeatRuns} hr
        on hr.company_id = ac.company_id
        and hr.agent_id = ac.assigned_agent_id
        and ${hrBoundIssueIdExpr} = ac.issue_id::text
        and ${hrBoundIssueIdExpr} is not null
        and hr.updated_at >= ${sinceIso}::timestamptz
    )
    select * from chat_milestone_runs
  `, selectedFields, "heartbeat_runs");
}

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
