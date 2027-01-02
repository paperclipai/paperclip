import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issueReadStates,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import { toArray } from "./issue-comment-stats.js";
import {
  buildUnreadActivityFromWatermarksCondition,
  buildUserTouchWatermarkExprs,
  directHumanCommentIndexPrefixCondition,
  directHumanCommentPostIndexCondition,
  humanCreatedIssueCondition,
  pendingUserRequestInteractionCondition,
  userParticipationActivityCondition,
  withdrawnForUserReceiptFilter,
} from "./issue-participation.js";
import {
  lowercaseUuidTextCondition,
  supportsPgInputIsValid,
} from "./issue-participation-candidates.js";

export function buildParticipationBaseCtesSql(params: {
  companyId: string;
  touchedByUserId: string;
  unreadOnly?: boolean;
  inboxArchivedByUserId?: string;
  usePgInputIsValid: boolean;
  archiveCte: SQL;
  baseConditions: SQL[];
  priorityOrder: SQL;
}): SQL {
  const {
    companyId,
    touchedByUserId,
    unreadOnly = false,
    inboxArchivedByUserId,
    usePgInputIsValid,
    archiveCte,
    baseConditions,
    priorityOrder,
  } = params;

  const touchWatermarks = buildUserTouchWatermarkExprs({
    userId: touchedByUserId,
    lastCommentAt: sql`_udc.last_comment_at`,
    lastReadAt: sql`_urs.last_read_at`,
  });

  const membershipTailCtes = unreadOnly
    ? sql`
    user_pending_requests AS MATERIALIZED (
      SELECT
        ${issueThreadInteractions.issueId} AS issue_id,
        MAX(${issueThreadInteractions.createdAt}) AS latest_request_at
      FROM ${issueThreadInteractions}
      INNER JOIN ${issues} i
        ON i.id = ${issueThreadInteractions.issueId}
        AND i.company_id = ${companyId}
      WHERE ${pendingUserRequestInteractionCondition(companyId, touchedByUserId)}
        AND i.status NOT IN ('done', 'cancelled')
      GROUP BY ${issueThreadInteractions.issueId}
    ),
    user_direct_comments AS MATERIALIZED (
      SELECT
        ${issueComments.issueId} AS issue_id,
        MAX(${issueComments.createdAt}) AS last_comment_at
      FROM ${issueComments}
      WHERE ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorUserId} = ${touchedByUserId}
        AND ${directHumanCommentIndexPrefixCondition()}
        AND ${directHumanCommentPostIndexCondition()}
      GROUP BY ${issueComments.issueId}
    ),
    user_read_states AS MATERIALIZED (
      SELECT
        ${issueReadStates.issueId} AS issue_id,
        MAX(${issueReadStates.lastReadAt}) AS last_read_at
      FROM ${issueReadStates}
      WHERE ${issueReadStates.companyId} = ${companyId}
        AND ${issueReadStates.userId} = ${touchedByUserId}
      GROUP BY ${issueReadStates.issueId}
    ),
    user_withdrawn_receipts AS MATERIALIZED (
      SELECT
        CASE
          WHEN ${lowercaseUuidTextCondition(sql`raw.issue_id_text`, usePgInputIsValid)}
          THEN raw.issue_id_text::uuid
        END AS issue_id,
        raw.latest_withdrawn_at
      FROM (
        SELECT
          (${activityLog.details} -> 'receipt' ->> 'issueId') AS issue_id_text,
          MAX(${activityLog.createdAt}) AS latest_withdrawn_at
        FROM ${activityLog}
        WHERE ${withdrawnForUserReceiptFilter(companyId, touchedByUserId)}
          AND (${activityLog.details} -> 'receipt' ->> 'issueId') IS NOT NULL
        GROUP BY (${activityLog.details} -> 'receipt' ->> 'issueId')
      ) raw
      WHERE ${lowercaseUuidTextCondition(sql`raw.issue_id_text`, usePgInputIsValid)}
    ),
    participant_ids AS MATERIALIZED (
      SELECT id FROM direct_issue_participants
      UNION
      SELECT id FROM activity_log_participant_ids WHERE id IS NOT NULL
      UNION
      SELECT issue_id AS id FROM user_pending_requests
      UNION
      SELECT issue_id AS id FROM user_direct_comments
    )`
    : sql`
    fast_participant_ids AS MATERIALIZED (
      SELECT DISTINCT id FROM (
        SELECT id FROM direct_issue_participants
        UNION ALL
        SELECT id FROM activity_log_participant_ids WHERE id IS NOT NULL
        UNION ALL
        SELECT i.id AS id
        FROM ${issueThreadInteractions}
        INNER JOIN ${issues} i
          ON i.id = ${issueThreadInteractions.issueId}
          AND i.company_id = ${companyId}
        WHERE ${pendingUserRequestInteractionCondition(companyId, touchedByUserId)}
          AND i.status NOT IN ('done', 'cancelled')
      ) raw_fast_participants
    ),
    participant_ids AS MATERIALIZED (
      SELECT id FROM fast_participant_ids
      UNION
      SELECT ${issueComments.issueId} AS id
      FROM ${issueComments}
      WHERE ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorUserId} = ${touchedByUserId}
        AND ${directHumanCommentIndexPrefixCondition()}
        AND NOT EXISTS (
          SELECT 1
          FROM fast_participant_ids fp
          WHERE fp.id = ${issueComments.issueId}
        )
        AND ${directHumanCommentPostIndexCondition()}
    )`;

  const eligibleUnreadJoins = unreadOnly
    ? sql`
      LEFT JOIN user_direct_comments _udc ON _udc.issue_id = ${issues.id}
      LEFT JOIN user_read_states _urs ON _urs.issue_id = ${issues.id}
      LEFT JOIN user_pending_requests _upr ON _upr.issue_id = ${issues.id}
      LEFT JOIN user_withdrawn_receipts _uwr ON _uwr.issue_id = ${issues.id}
      CROSS JOIN LATERAL (
        SELECT
          ${touchWatermarks.myLastTouchAt} AS my_last_touch_at,
          ${touchWatermarks.myLastRequestReadAt} AS my_last_request_read_at
      ) _touch`
    : sql``;

  const eligibleUnreadFilter = unreadOnly
    ? sql`AND ${buildUnreadActivityFromWatermarksCondition({
        companyId,
        userId: touchedByUserId,
        myLastTouchAt: sql`_touch.my_last_touch_at`,
        myLastRequestReadAt: sql`_touch.my_last_request_read_at`,
        latestPendingRequestAt: sql`_upr.latest_request_at`,
        latestWithdrawnAt: sql`_uwr.latest_withdrawn_at`,
      })}`
    : sql``;

  return sql`
    direct_issue_participants AS MATERIALIZED (
      SELECT DISTINCT id, id::text AS id_text FROM (
        SELECT ${issues.id} AS id
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.createdByUserId} = ${touchedByUserId}
          AND ${humanCreatedIssueCondition()}
        UNION ALL
        SELECT ${issues.id} AS id
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.assigneeUserId} = ${touchedByUserId}
      ) direct_rows
    ),
    activity_log_participant_ids AS MATERIALIZED (
      SELECT CASE
        WHEN ${lowercaseUuidTextCondition(sql`al.entity_id`, usePgInputIsValid)}
        THEN al.entity_id::uuid
      END AS id
      FROM (
        SELECT DISTINCT ${activityLog.entityId} AS entity_id
        FROM ${activityLog}
        WHERE ${userParticipationActivityCondition(companyId, touchedByUserId)}
          AND NOT EXISTS (
            SELECT 1
            FROM direct_issue_participants dip
            WHERE dip.id_text = ${activityLog.entityId}
          )
      ) al
    ),
    ${membershipTailCtes}${archiveCte},
    eligible AS MATERIALIZED (
      SELECT
        ${issues.id} AS id,
        ${issues.parentId} AS parent_id,
        ${issues.createdAt} AS created_at,
        ${issues.updatedAt} AS updated_at,
        ${issues.completedAt} AS completed_at,
        ${issues.status} AS status,
        ${priorityOrder} AS priority_rank,
        ${inboxArchivedByUserId ? sql`_mine_arch.archived_at` : sql`NULL::timestamptz`} AS archived_at
      FROM ${issues}
      ${inboxArchivedByUserId ? sql`LEFT JOIN user_archives _mine_arch ON _mine_arch.issue_id = ${issues.id}` : sql``}
      ${eligibleUnreadJoins}
      WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM participant_ids))
        AND ${and(...baseConditions)}
        ${eligibleUnreadFilter}
    )
  `;
}

export async function countUnreadParticipationCandidates(
  db: Db,
  params: {
    companyId: string;
    touchedByUserId: string;
    baseConditions: SQL[];
  },
): Promise<number> {
  const usePgInputIsValid = await supportsPgInputIsValid(db);
  const baseCtes = buildParticipationBaseCtesSql({
    companyId: params.companyId,
    touchedByUserId: params.touchedByUserId,
    unreadOnly: true,
    usePgInputIsValid,
    archiveCte: sql``,
    baseConditions: params.baseConditions,
    priorityOrder: sql`0`,
  });
  const rows = await db.execute(sql<{ count: number | string }>`
    WITH ${baseCtes}
    SELECT count(*)::int AS count FROM eligible
  `);
  const first = toArray<{ count?: number | string }>(rows)[0];
  return Number(first?.count ?? 0);
}
