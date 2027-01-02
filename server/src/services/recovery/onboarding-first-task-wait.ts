import { sql, type SQLWrapper } from "drizzle-orm";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND } from "@paperclipai/shared";

function noUserActivitySql(companyId: SQLWrapper, issueId: SQLWrapper) {
  return sql`NOT EXISTS (SELECT 1 FROM issue_comments c
      WHERE c.company_id = ${companyId} AND c.issue_id = ${issueId}
        AND (c.author_type = 'user' OR (c.author_type IS NULL AND c.author_user_id IS NOT NULL)))
    AND NOT EXISTS (SELECT 1 FROM issue_thread_interactions t
      WHERE t.company_id = ${companyId} AND t.issue_id = ${issueId} AND t.resolved_by_user_id IS NOT NULL)`;
}

export function onboardingFirstTaskAwaitingUserSql(companyId: SQLWrapper, issueId: SQLWrapper, originKind: SQLWrapper) {
  return sql`${originKind} = ${ONBOARDING_FIRST_TASK_ORIGIN_KIND}
    AND ${noUserActivitySql(companyId, issueId)}`;
}

/**
 * A fresh member/board voice conversation issue (`origin_kind = 'chat_channel'`
 * with a non-guest `chat_voice_sessions` row) is created when a call connects,
 * before the caller speaks and `submit_request` records their first user
 * comment and `chat:speko` wakeup. Until a user-authored comment exists,
 * liveness recovery must leave it idle so it does not prematurely start an
 * empty `issue_assigned` run that steals the conversation and drops
 * `chat:speko` publication origin.
 *
 * Guest-intake voice tasks (`caller_authority = 'guest_intake'`) are only
 * created on the first `submit_request` and land as system-authored comments,
 * so they are never pre-speech placeholders and must stay eligible for recovery.
 */
export function voiceConversationAwaitingCallerSql(companyId: SQLWrapper, issueId: SQLWrapper, originKind: SQLWrapper) {
  return sql`${originKind} = 'chat_channel'
    AND EXISTS (SELECT 1 FROM chat_voice_sessions v
      WHERE v.company_id = ${companyId} AND v.issue_id = ${issueId}
        AND v.caller_authority <> 'guest_intake')
    AND ${noUserActivitySql(companyId, issueId)}`;
}

export function awaitingFirstUserInputSql(companyId: SQLWrapper, issueId: SQLWrapper, originKind: SQLWrapper) {
  return sql`((${onboardingFirstTaskAwaitingUserSql(companyId, issueId, originKind)})
    OR (${voiceConversationAwaitingCallerSql(companyId, issueId, originKind)}))`;
}
