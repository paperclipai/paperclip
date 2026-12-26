import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { agentWakeupRequests, heartbeatRuns, issueComments } from "@paperclipai/db";
import { canonicalExecutionUuid } from "./execution-identity.js";
import { acceptedFirstTurnCommentIdsSql } from "./queued-comment-delivery.js";

function persistedUserInput(issueId: SQL<string>, companyId: SQLWrapper, refs: SQL) {
  return sql<boolean>`exists (select 1 from jsonb_array_elements_text(${refs}) input(id)
    join ${issueComments} on ${issueComments.id} = ${canonicalExecutionUuid(sql`input.id`)}
    where ${issueComments.companyId} = ${companyId}
      and ${issueComments.issueId} = ${canonicalExecutionUuid(issueId)}
      and ${issueComments.authorUserId} is not null and ${issueComments.authorAgentId} is null
      and ${issueComments.derivedAuthorAgentId} is null
      and ${issueComments.deletedAt} is null
      and (${issueComments.authorType} = 'user' or ${issueComments.authorType} is null)
      and ${issueComments.presentation}->>'kind' is distinct from 'system_notice')`;
}

function jsonArray(value: SQL) {
  return sql`case when jsonb_typeof(${value}) = 'array' then ${value} else '[]'::jsonb end`;
}

export function hasSavedRunInput(issueId: SQL<string>) {
  const run = heartbeatRuns;
  const refs = sql`${jsonArray(sql`${run.contextSnapshot}->'wakeCommentIds'`)}
    || coalesce(${acceptedFirstTurnCommentIdsSql(run)}, '[]'::jsonb)
    || jsonb_build_array(${run.contextSnapshot}->>'commentId', ${run.contextSnapshot}->>'wakeCommentId')`;
  return sql<boolean>`case when ${run.status} in ('failed', 'cancelled', 'interrupted', 'timed_out', 'scheduled_retry')
    then ${persistedUserInput(issueId, run.companyId, refs)}
    else false end`;
}

export function hasSavedWakeInput(issueId: SQL<string>) {
  const wake = agentWakeupRequests;
  const refs = sql`${jsonArray(sql`${wake.payload}#>'{_paperclipWakeContext,wakeCommentIds}'`)}
    || jsonb_build_array(${wake.payload}->>'commentId')`;
  return persistedUserInput(issueId, wake.companyId, refs);
}

export function hasSavedRetryInput() {
  const wake = agentWakeupRequests, run = heartbeatRuns;
  const issueId = sql<string>`${wake.payload}->>'issueId'`;
  return sql<boolean>`(${hasSavedWakeInput(issueId)} or exists (select 1 from ${run}
    where ${run.companyId} = ${wake.companyId}
      and ${run.id} = ${canonicalExecutionUuid(sql`${wake.payload}#>>'{taskRetry,sourceRunId}'`)}
      and ${hasSavedRunInput(issueId)}))`;
}

export function savedInputCopy(message: string, hasSavedInput: boolean | undefined): string {
  return hasSavedInput ? message : message.replace(/ Your message is saved\.$/, "");
}
