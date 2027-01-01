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
  directHumanCommentIndexPrefixCondition,
  directHumanCommentPostIndexCondition,
  humanCreatedIssueCondition,
  pendingUserRequestInteractionCondition,
  userParticipationActivityCondition,
} from "./issue-participation.js";
import {
  lowercaseUuidTextCondition,
  supportsPgInputIsValid,
} from "./issue-participation-candidates.js";

export function buildUnreadParticipationBaseCtesSql(params: {
  companyId: string;
  touchedByUserId: string;
  inboxArchivedByUserId?: string;
  usePgInputIsValid: boolean;
  archiveCte: SQL;
  baseConditions: SQL[];
  priorityOrder: SQL;
}): SQL {
  const {
    companyId,
    touchedByUserId,
    inboxArchivedByUserId,
    usePgInputIsValid,
    archiveCte,
    baseConditions,
    priorityOrder,
  } = params;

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
      ) al
      WHERE NOT EXISTS (
        SELECT 1
        FROM direct_issue_participants dip
        WHERE dip.id_text = al.entity_id
      )
    ),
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
        (${activityLog.details} -> 'receipt' ->> 'issueId') AS issue_id_text,
        MAX(${activityLog.createdAt}) AS latest_withdrawn_at
      FROM ${activityLog}
      WHERE ${activityLog.companyId} = ${companyId}
        AND (${activityLog.details} ->> 'handledForUserId') = ${touchedByUserId}
        AND ${activityLog.details} -> 'receipt' ->> 'outcome' = 'withdrawn'
        AND (${activityLog.details} -> 'receipt' ->> 'issueId') IS NOT NULL
      GROUP BY (${activityLog.details} -> 'receipt' ->> 'issueId')
    ),
    participant_ids AS MATERIALIZED (
      SELECT id FROM direct_issue_participants
      UNION
      SELECT id FROM activity_log_participant_ids WHERE id IS NOT NULL
      UNION
      SELECT issue_id AS id FROM user_pending_requests
      UNION
      SELECT issue_id AS id FROM user_direct_comments
    )${archiveCte},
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
      LEFT JOIN user_direct_comments _udc ON _udc.issue_id = ${issues.id}
      LEFT JOIN user_read_states _urs ON _urs.issue_id = ${issues.id}
      LEFT JOIN user_pending_requests _upr ON _upr.issue_id = ${issues.id}
      LEFT JOIN user_withdrawn_receipts _uwr ON _uwr.issue_id_text = ${issues.id}::text
      CROSS JOIN LATERAL (
        SELECT
          GREATEST(
            COALESCE(_udc.last_comment_at, to_timestamp(0)),
            COALESCE(_urs.last_read_at, to_timestamp(0)),
            COALESCE(
              CASE
                WHEN ${issues.createdByUserId} = ${touchedByUserId} AND ${humanCreatedIssueCondition()}
                THEN ${issues.createdAt}
                ELSE NULL
              END,
              to_timestamp(0)
            ),
            COALESCE(
              CASE
                WHEN ${issues.assigneeUserId} = ${touchedByUserId}
                THEN ${issues.createdAt}
                ELSE NULL
              END,
              to_timestamp(0)
            )
          ) AS my_last_touch_at,
          GREATEST(
            COALESCE(_udc.last_comment_at, to_timestamp(0)),
            COALESCE(_urs.last_read_at, to_timestamp(0))
          ) AS my_last_request_read_at
      ) _touch
      WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM participant_ids))
        AND ${and(...baseConditions)}
        AND (
          (${issues.status} NOT IN ('done', 'cancelled') AND _upr.latest_request_at > _touch.my_last_request_read_at)
          OR (_uwr.latest_withdrawn_at > _touch.my_last_request_read_at)
          OR EXISTS (
            SELECT 1
            FROM ${issueComments} _ext_c
            WHERE _ext_c.company_id = ${companyId}
              AND _ext_c.issue_id = ${issues.id}
              AND _ext_c.created_at > _touch.my_last_touch_at
              AND _ext_c.deleted_at IS NULL
              AND (
                _ext_c.author_user_id IS NULL
                OR _ext_c.author_user_id <> ${touchedByUserId}
              )
          )
        )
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
  const baseCtes = buildUnreadParticipationBaseCtesSql({
    companyId: params.companyId,
    touchedByUserId: params.touchedByUserId,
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
