import { sql, type SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { activityLog, chatConversations, chatMessageLinks, issueComments, issues, issueThreadInteractions } from "@paperclipai/db";
import { HUMAN_TASK_ORIGIN_KINDS } from "@paperclipai/shared";
import { activeIssueInteractionCondition } from "./issue-question-context.js";

// Mine participation fails closed. Add new user-authored issue mutation actions
// here instead of admitting every issue activity, because reads, previews, and
// denied resource requests are audited too.
export const ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS = [
  "issue.accepted_plan_decomposition_updated",
  "issue.admin_force_release",
  "issue.approval_linked",
  "issue.approval_unlinked",
  "issue.approvers_updated",
  "issue.assigned",
  "issue.attachment_added",
  "issue.attachment_removed",
  "issue.blockers.updated",
  "issue.blockers_updated",
  "issue.checked_out",
  "issue.checkout",
  "issue.child_created",
  "issue.comment_cancelled",
  "issue.document_annotation_comment_added",
  "issue.document_annotation_comment_reaction_added",
  "issue.document_annotation_comment_reaction_removed",
  "issue.document_annotation_remapped",
  "issue.document_annotation_thread_created",
  "issue.document_annotation_thread_resolved",
  "issue.document_deleted",
  "issue.document_locked",
  "issue.document_restored",
  "issue.document_unlocked",
  "issue.document_updated",
  "issue.document_upserted",
  "issue.feedback_vote_saved",
  "issue.inbox_touched",
  "issue.low_trust_output_promoted",
  "issue.message_undone",
  "issue.monitor_cleared",
  "issue.monitor_scheduled",
  "issue.recovery_action_resolved",
  "issue.relations.updated",
  "issue.released",
  "issue.reviewers_updated",
  "issue.scheduled_retry_retry_now",
  "issue.successful_run_handoff_resolved",
  "issue.task_watchdog_fingerprint_reviewed",
  "issue.thread_interaction_accepted",
  "issue.thread_interaction_answered",
  "issue.thread_interaction_cancelled",
  "issue.thread_interaction_created",
  "issue.thread_interaction_item_verdicts_submitted",
  "issue.thread_interaction_withdrawn",
  "issue.tree_cancel_status_updated",
  "issue.tree_hold_created",
  "issue.tree_hold_released",
  "issue.tree_restore_status_updated",
  "issue.updated",
  "issue.watchdog_created",
  "issue.watchdog_removed",
  "issue.work_product_created",
  "issue.work_product_deleted",
  "issue.work_product_updated",
] as const;

// High-volume user-attributed audit actions that never establish Mine
// participation. Inlining these literals lets PostgreSQL prove eligibility for
// `activity_log_company_user_mine_participation_idx` even under generic plans
// (`DATABASE_PREPARED_STATEMENTS=true`), while still allowing future additions
// to `ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS` without changing the index.
export const ISSUE_NON_PARTICIPATION_ACTIVITY_ACTIONS = [
  "issue.read_marked",
  "issue.read_unmarked",
  "issue.inbox_archived",
  "issue.inbox_unarchived",
  "issue.execution_recovery_settled",
  "issue.comment_added",
  "issue.created",
  "issue.retry_requested",
  "issue.document_created",
  "issue.workspace_recovery_requested",
  "issue.tree_control_previewed",
] as const;

const HUMAN_TASK_ORIGIN_KINDS_LITERAL_SQL = sql.raw(
  HUMAN_TASK_ORIGIN_KINDS.map((kind) => `'${kind}'`).join(", "),
);

const NON_PARTICIPATION_ACTIONS_LITERAL_SQL = sql.raw(
  ISSUE_NON_PARTICIPATION_ACTIVITY_ACTIONS.map((action) => `'${action}'`).join(", "),
);

// Old read projections attributed this automatic cleanup to the reader. Keep
// the audit rows, but do not count them as participation or issue activity.
export function automaticReadRecoveryCleanupCondition() {
  return sql<boolean>`(
    ${activityLog.action} = 'issue.recovery_action_resolved'
    AND COALESCE(${activityLog.details}->>'source', '') = 'source_revalidation'
    AND COALESCE(${activityLog.details}->>'trigger', '') = 'read_projection'
  )`;
}

/**
 * A task a person created by hand. `table` is `issues` or an alias of it, for a
 * query that reads the same rule on another row (PAP-768: the instigator walk
 * of the personal decision history).
 */
export function humanCreatedIssueCondition(
  table: { createdByAgentId: AnyPgColumn; createdByUserId: AnyPgColumn; originKind: AnyPgColumn } = issues,
) {
  return sql<boolean>`(
    ${table.createdByAgentId} IS NULL
    AND ${table.createdByUserId} IS NOT NULL
    AND ${table.originKind} IN (${HUMAN_TASK_ORIGIN_KINDS_LITERAL_SQL})
  )`;
}

export function directHumanCommentIndexPrefixCondition() {
  return sql<boolean>`(
    ${issueComments.authorAgentId} IS NULL
    AND ${issueComments.derivedAuthorAgentId} IS NULL
    AND ${issueComments.createdByRunId} IS NULL
    AND COALESCE(${issueComments.authorType}, 'user') = 'user'
    AND (
      ${issueComments.metadata} IS NULL
      OR COALESCE(${issueComments.metadata}->>'sourceChannel', '') = ''
    )
  )`;
}

export function directHumanCommentPostIndexCondition(options?: {
  scopedIssueIds?: readonly string[];
}) {
  const scopedConversationFilter = options?.scopedIssueIds?.length
    ? sql`AND ${chatConversations.issueId} = ANY(${sql.param([...options.scopedIssueIds])}::uuid[])`
    : sql``;
  return sql<boolean>`(
    (
      ${issueComments.metadata} IS NULL
      OR NOT (${issueComments.metadata} ? 'sections')
      OR NOT jsonb_path_exists(
        ${issueComments.metadata},
        '$.sections[*] ? (@.title like_regex " sender$" && exists(@.rows[*] ? (@.type == "key_value" && @.label == "Provider ID")))'
      )
    )
    AND NOT EXISTS (
      SELECT 1 FROM ${chatMessageLinks}
      INNER JOIN ${chatConversations}
        ON ${chatConversations.companyId} = ${chatMessageLinks.companyId}
        AND ${chatConversations.endpointId} = ${chatMessageLinks.endpointId}
        AND ${chatConversations.id} = ${chatMessageLinks.conversationId}
      WHERE ${chatMessageLinks.companyId} = ${issueComments.companyId}
        AND ${chatMessageLinks.commentId} IS NOT NULL
        AND ${chatMessageLinks.commentId} = ${issueComments.id}
        AND ${chatMessageLinks.direction} = 'inbound'
        AND ${chatConversations.companyId} = ${issueComments.companyId}
        AND ${chatConversations.issueId} = ${issueComments.issueId}
        ${scopedConversationFilter}
    )
  )`;
}

export function directHumanCommentCondition(options?: {
  scopedIssueIds?: readonly string[];
}) {
  return sql<boolean>`(
    ${directHumanCommentIndexPrefixCondition()}
    AND ${directHumanCommentPostIndexCondition(options)}
  )`;
}

export function pendingUserRequestAddresseeCondition(userId: string) {
  return sql<boolean>`(
      ${issueThreadInteractions.addresseeUserId} = ${userId}
      OR (
        ${issueThreadInteractions.addresseeUserId} IS NULL
        AND EXISTS (
          SELECT 1 FROM ${issues} AS pending_request_issue
          WHERE pending_request_issue.id = ${issueThreadInteractions.issueId}
            AND pending_request_issue.responsible_user_id = ${userId}
        )
      )
  )`;
}

export function pendingUserRequestInteractionCondition(companyId: string, userId: string, after?: SQL) {
  return sql<boolean>`(${issueThreadInteractions.companyId} = ${companyId}
      AND ${issueThreadInteractions.status} = 'pending'
      AND ${activeIssueInteractionCondition()}
      AND ${pendingUserRequestAddresseeCondition(userId)}
      AND ${issueThreadInteractions.addresseeAgentId} IS NULL
      AND (
        ${issueThreadInteractions.effectiveResolverPolicy} <> 'not_creator'
        OR ${issueThreadInteractions.createdByUserId} IS DISTINCT FROM ${userId}
      )
      ${after ? sql`AND ${issueThreadInteractions.createdAt} > ${after}` : sql``}
  )`;
}

export function pendingUserRequestRowCondition(companyId: string, userId: string, after?: SQL) {
  return sql<boolean>`(${issueThreadInteractions.issueId} = ${issues.id}
      AND ${issues.status} NOT IN ('done', 'cancelled')
      AND ${pendingUserRequestInteractionCondition(companyId, userId, after)}
  )`;
}

export function pendingUserRequestCondition(companyId: string, userId: string, after?: SQL) {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM ${issueThreadInteractions}
    WHERE ${pendingUserRequestRowCondition(companyId, userId, after)}
  )`;
}

export function userParticipationActivityCondition(companyId: string, userId: string) {
  return sql<boolean>`(
    ${activityLog.entityType} = 'issue'
    AND ${activityLog.companyId} = ${companyId}
    AND ${activityLog.actorType} = 'user'
    AND ${activityLog.actorId} = ${userId}
    AND ${activityLog.action} NOT IN (${NON_PARTICIPATION_ACTIONS_LITERAL_SQL})
    AND ${activityLog.action} IN (${sql.join(
      ISSUE_USER_PARTICIPATION_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    )})
    AND NOT ${automaticReadRecoveryCleanupCondition()}
    AND COALESCE(${activityLog.details}->>'source', '') <> 'needs_you_responsibility_repair'
    AND NOT (
      ${activityLog.action} = 'issue.inbox_touched'
      AND COALESCE(${activityLog.details}->>'source', '') = 'manual_routine_run'
    )
  )`;
}

export function touchedByUserCondition(
  companyId: string,
  userId: string,
  directCommentExists?: SQL<boolean>,
  options?: { scopedIssueIds?: readonly string[] },
) {
  const scopedIds = options?.scopedIssueIds;
  const activityScope = scopedIds?.length
    ? sql`AND ${activityLog.entityId} IN (${sql.join(scopedIds.map((id) => sql`${id}`), sql`, `)})`
    : sql``;
  const commentScope = scopedIds?.length
    ? sql`AND ${issueComments.issueId} IN (${sql.join(scopedIds.map((id) => sql`${id}::uuid`), sql`, `)})`
    : sql``;
  return sql<boolean>`
    (
      (${issues.createdByUserId} = ${userId} AND ${humanCreatedIssueCondition()})
      OR ${issues.assigneeUserId} = ${userId}
      OR ${pendingUserRequestCondition(companyId, userId)}
      OR EXISTS (
        SELECT 1
        FROM ${activityLog}
        WHERE ${activityLog.entityId} = ${issues.id}::text
          ${activityScope}
          AND ${userParticipationActivityCondition(companyId, userId)}
      )
      OR ${directCommentExists ?? sql<boolean>`EXISTS (
        SELECT 1
        FROM ${issueComments}
        WHERE ${issueComments.issueId} = ${issues.id}
          ${commentScope}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.authorUserId} = ${userId}
          AND ${directHumanCommentCondition()}
      )`}
    )
  `;
}

export function withdrawnForUserReceiptFilter(companyId: string, userId: string) {
  return sql<boolean>`(
    ${activityLog.companyId} = ${companyId}
    AND (${activityLog.details} ->> 'handledForUserId') IS NOT NULL
    AND (${activityLog.details} ->> 'handledForUserId') = ${userId}
    AND ${activityLog.details} -> 'receipt' ->> 'outcome' = 'withdrawn'
  )`;
}

export function withdrawnForUserCondition(companyId: string, userId: string, readAt: SQL) {
  return sql<boolean>`EXISTS (
    SELECT 1
    FROM ${activityLog}
    WHERE ${withdrawnForUserReceiptFilter(companyId, userId)}
      AND ${activityLog.details} -> 'receipt' ->> 'issueId' = ${issues.id}::text
      AND ${activityLog.createdAt} > ${readAt}
  )`;
}

export function buildUserTouchWatermarkExprs(params: {
  userId: string;
  lastCommentAt: SQL;
  lastReadAt: SQL;
}) {
  const { userId, lastCommentAt, lastReadAt } = params;
  const myLastRequestReadAt = sql<Date>`GREATEST(
    COALESCE(${lastCommentAt}, to_timestamp(0)),
    COALESCE(${lastReadAt}, to_timestamp(0))
  )`;
  const myLastTouchAt = sql<Date>`GREATEST(
    COALESCE(${lastCommentAt}, to_timestamp(0)),
    COALESCE(${lastReadAt}, to_timestamp(0)),
    COALESCE(
      CASE
        WHEN ${issues.createdByUserId} = ${userId} AND ${humanCreatedIssueCondition()}
        THEN ${issues.createdAt}
        ELSE NULL
      END,
      to_timestamp(0)
    ),
    COALESCE(
      CASE
        WHEN ${issues.assigneeUserId} = ${userId}
        THEN ${issues.createdAt}
        ELSE NULL
      END,
      to_timestamp(0)
    )
  )`;
  return { myLastTouchAt, myLastRequestReadAt };
}

export function buildUnreadActivityFromWatermarksCondition(params: {
  companyId: string;
  userId: string;
  myLastTouchAt: SQL;
  myLastRequestReadAt: SQL;
  lastExternalCommentAt?: SQL;
  latestPendingRequestAt?: SQL;
  latestWithdrawnAt?: SQL;
}) {
  const {
    companyId,
    userId,
    myLastTouchAt,
    myLastRequestReadAt,
    lastExternalCommentAt,
    latestPendingRequestAt,
    latestWithdrawnAt,
  } = params;
  const externalCommentBranch = lastExternalCommentAt
    ? sql`${lastExternalCommentAt} > ${myLastTouchAt}`
    : sql`COALESCE((
        SELECT true
        FROM ${issueComments}
        WHERE ${issueComments.companyId} = ${companyId}
          AND ${issueComments.issueId} = ${issues.id}
          AND ${issueComments.createdAt} > ${myLastTouchAt}
          AND ${issueComments.deletedAt} IS NULL
          AND (
            ${issueComments.authorUserId} IS NULL
            OR ${issueComments.authorUserId} <> ${userId}
          )
        ORDER BY ${issueComments.createdAt} DESC
        LIMIT 1
      ), false)`;
  const pendingRequestBranch = latestPendingRequestAt
    ? sql`(${issues.status} NOT IN ('done', 'cancelled') AND ${latestPendingRequestAt} > ${myLastRequestReadAt})`
    : pendingUserRequestCondition(companyId, userId, myLastRequestReadAt);
  const withdrawnBranch = latestWithdrawnAt
    ? sql`(${latestWithdrawnAt} > ${myLastRequestReadAt})`
    : withdrawnForUserCondition(companyId, userId, myLastRequestReadAt);
  return sql<boolean>`(${pendingRequestBranch} OR ${withdrawnBranch} OR ${externalCommentBranch})`;
}
