import { heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { textAsUuid } from "../database-id-filter.js";
import { directHumanCommentCondition } from "./issue-participation.js";

export const JS_TRIM_WHITESPACE_CHARS =
  " \t\n\r\f\v\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";

export function currentChatMessageCondition(generation: number | typeof issues.conversationSessionGeneration) {
  return sql<boolean>`(
    btrim(${issueComments.body}, ${JS_TRIM_WHITESPACE_CHARS}) <> '/new'
    and ${inCurrentChatSession(generation)}
  )`;
}

export function chatSessionSourceCondition(input: {
  companyId: string; issueId: string; agentId: string; generation: number | SQL<number>; boundaryAt: SQLWrapper; runId: SQLWrapper;
}) {
  const { companyId, issueId, agentId, generation, boundaryAt, runId } = input;
  return sql<boolean>`not exists (
    select 1 from ${heartbeatRuns}
    where ${heartbeatRuns.id} = ${runId} and ${heartbeatRuns.companyId} = ${companyId}
      and ${heartbeatRuns.agentId} = ${agentId}
      and case when coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId}) is not null
        then coalesce(${heartbeatRuns.nativeIssueId}, ${heartbeatRuns.issueId}) = ${issueId}::uuid
        else coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId') = ${issueId} end
      and coalesce(${heartbeatRuns.contextSnapshot}->>'conversationSessionGeneration' <> ${generation}::text,
        ${heartbeatRuns.createdAt} <= ${boundaryAt})
  )`;
}

export function chatHistoryConditions(input: {
  companyId: string; issueId: string; agentId: string | null; generation: number; boundaryAt?: SQL;
}) {
  const { agentId, generation, boundaryAt } = input;
  if (!agentId || !boundaryAt) return undefined;
  const source = (runId: SQLWrapper) => chatSessionSourceCondition({ ...input, agentId, boundaryAt, runId });
  const comment = sql<boolean>`(${issueComments.conversationSessionGeneration} is null
    or ${issueComments.conversationSessionGeneration} = ${generation})
    and ${source(sql`coalesce(${issueComments.createdByRunId}, ${issueComments.derivedCreatedByRunId})`)}`;
  return { comment, source };
}

export function currentChatResetCondition(generation: number | typeof issues.conversationSessionGeneration) {
  return sql<boolean>`(
    ${directHumanCommentCondition()} and ${issueComments.origin} = 'comment'
    and ${issueComments.derivedCreatedByRunId} is null and ${issueComments.onBehalfOfUserId} is null
    and ${issueComments.deletedAt} is null and ${issueComments.undoneAt} is null
    and ${issueComments.createdAt} = ${issueComments.updatedAt} and ${issueComments.conversationSessionGeneration} is null
    and btrim(${issueComments.body}, ${JS_TRIM_WHITESPACE_CHARS}) = '/new'
    and ${inCurrentChatSession(generation)}
  )`;
}

function inCurrentChatSession(generation: number | typeof issues.conversationSessionGeneration) {
  return sql<boolean>`exists (
      select 1 from ${issues} chat
      left join ${issueComments} boundary on boundary.id = chat.conversation_boundary_comment_id
        and boundary.company_id = chat.company_id and boundary.issue_id = chat.id
      where chat.company_id = ${issueComments.companyId} and chat.id = ${issueComments.issueId}
        and chat.conversation_session_generation = ${generation}
        and (${issueComments.conversationSessionGeneration} is null
          or ${issueComments.conversationSessionGeneration} = chat.conversation_session_generation)
        and (
          (chat.conversation_boundary_comment_id is null
            and (chat.conversation_session_generation = 0 or ${issueComments.conversationSessionGeneration} is not null))
          or (
            chat.conversation_session_generation > 0
            and boundary.conversation_session_generation = chat.conversation_session_generation
            and boundary.author_user_id = chat.conversation_user_id
            and coalesce(boundary.author_type, 'user') = 'user' and boundary.author_agent_id is null
            and boundary.created_by_run_id is null and boundary.derived_created_by_run_id is null
            and boundary.derived_author_agent_id is null and boundary.on_behalf_of_user_id is null
            and boundary.origin = 'comment' and boundary.deleted_at is null
            and coalesce(boundary.metadata->>'sourceChannel', '') = ''
            and btrim(boundary.body, ${JS_TRIM_WHITESPACE_CHARS}) = '/new'
            and (${issueComments.createdAt}, ${issueComments.id}) > (boundary.created_at, boundary.id)
          )
        )
    )`;
}

export function beforePendingChatResetCondition(
  since: Date | typeof heartbeatRuns.createdAt | SQL,
  runId: typeof heartbeatRuns.id | SQL = sql`chat.execution_run_id`,
) {
  const started = since instanceof Date ? since.toISOString() : since;
  const source = textAsUuid(sql`coalesce(source_run.context_snapshot->'wakeCommentIds'->>0,
    source_run.context_snapshot->>'wakeCommentId', source_run.context_snapshot->>'commentId')`);
  return sql<boolean>`not exists (
    select 1 from ${issues} chat
    left join ${heartbeatRuns} source_run on source_run.id = ${runId}
      and source_run.company_id = chat.company_id and source_run.agent_id = chat.conversation_agent_id
      and source_run.native_issue_id = chat.id
    left join ${issueComments} opening on opening.id = ${source}
      and opening.company_id = chat.company_id and opening.issue_id = chat.id
    join lateral (
      select 1 from ${issueComments} pending
      where pending.company_id = chat.company_id and pending.issue_id = chat.id
        and pending.created_at >= least(${started}::timestamptz, opening.created_at)
        and pending.created_at <= ${issueComments.createdAt}
        and (pending.created_at, pending.id) <= (${issueComments.createdAt}, ${issueComments.id})
        and pending.author_user_id = chat.conversation_user_id and pending.author_agent_id is null
        and pending.deleted_at is null and pending.conversation_session_generation is null
        and pending.origin = 'comment' and btrim(pending.body, ${JS_TRIM_WHITESPACE_CHARS}) = '/new'
      limit 1
    ) blocker on true
    where chat.id = ${issueComments.issueId} and chat.company_id = ${issueComments.companyId}
      and chat.conversation_agent_id is not null
  )`;
}
