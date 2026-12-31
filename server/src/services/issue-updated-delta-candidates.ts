import { sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  indexedIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  supportsPgInputIsValid,
} from "./issue-participation-candidates.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";

export type RankedCandidateRow = {
  id: string;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  canonicalAtIso: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type CandidateRowRaw = {
  total_cnt?: number;
  id: string | null;
  updated_at_us: string | bigint | null;
  canonical_at_us: string | bigint | null;
  canonical_at_iso: string | null;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

export function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

export function toRankedRow(row: CandidateRowRaw): RankedCandidateRow {
  return {
    id: row.id!,
    updatedAtUs: toBigInt(row.updated_at_us!),
    canonicalAtUs: toBigInt(row.canonical_at_us!),
    canonicalAtIso: row.canonical_at_iso!,
    latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
    latestLogAt: parseSqlTimestamp(row.latest_log_at),
  };
}

export async function fetchUpdatedDeltaCandidates(
  db: Db,
  params: {
    companyId: string;
    whereClause: SQL | undefined;
    canonicalLogFilter: SQL;
    tCutoffIso: string;
    excludeIds: string[];
    pageWindow: number;
    includeComments?: boolean;
    includeLogs?: boolean;
    inclusiveCutoff?: boolean;
  },
): Promise<RankedCandidateRow[]> {
  const {
    companyId,
    whereClause,
    canonicalLogFilter,
    tCutoffIso,
    excludeIds,
    pageWindow,
    includeComments = true,
    includeLogs = true,
    inclusiveCutoff = false,
  } = params;

  if (!includeComments && !includeLogs) return [];

  const indexedLogFilter = indexedIssueActivityLogFilter(companyId);
  const commentCutoffCond = inclusiveCutoff
    ? sql`${issueComments.createdAt} >= ${tCutoffIso}::timestamptz`
    : sql`${issueComments.createdAt} > ${tCutoffIso}::timestamptz`;
  const logCutoffCond = inclusiveCutoff
    ? sql`${activityLog.createdAt} >= ${tCutoffIso}::timestamptz`
    : sql`${activityLog.createdAt} > ${tCutoffIso}::timestamptz`;

  if (includeComments && !includeLogs) {
    const extraMatched = toArray<CandidateRowRaw>(
      await db.execute(sql`
        WITH
          recent_comment_issues AS MATERIALIZED (
            SELECT
              ${issueComments.issueId} AS id,
              MAX(${issueComments.createdAt}) AS latest_comment_at
            FROM ${issueComments}
            WHERE ${issueComments.companyId} = ${companyId}
              AND ${commentCutoffCond}
            GROUP BY ${issueComments.issueId}
          ),
          extra_ranked AS MATERIALIZED (
            SELECT
              rc.id,
              rc.latest_comment_at,
              rc.latest_comment_at AS activity_at
            FROM recent_comment_issues rc
            WHERE NOT (rc.id = ANY(${sql.param(excludeIds)}::uuid[]))
            ORDER BY rc.latest_comment_at DESC
          ),
          matched_extra AS MATERIALIZED (
            SELECT
              matched.id,
              matched.updated_at,
              er.latest_comment_at,
              er.activity_at
            FROM extra_ranked er
            CROSS JOIN LATERAL (
              SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
              FROM ${issues}
              WHERE ${issues.id} = er.id
                AND ${whereClause}
              LIMIT 1
            ) matched
            ORDER BY er.activity_at DESC
            FETCH FIRST ${pageWindow} ROWS WITH TIES
          )
        SELECT
          m.id::text AS id,
          (EXTRACT(EPOCH FROM m.updated_at) * 1000000)::bigint AS updated_at_us,
          (EXTRACT(EPOCH FROM GREATEST(
            m.updated_at,
            COALESCE(m.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          )) * 1000000)::bigint AS canonical_at_us,
          GREATEST(
            m.updated_at,
            COALESCE(m.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          )::text AS canonical_at_iso,
          m.latest_comment_at,
          ll.latest_log_at
        FROM matched_extra m
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.entityId} = m.id::text
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
      `),
    );
    return extraMatched.map(toRankedRow);
  }

  const usePgInputIsValid = await supportsPgInputIsValid(db);
  const uuidCondition = lowercaseUuidTextCondition(sql`entity_id`, usePgInputIsValid);

  if (!includeComments && includeLogs) {
    const extraMatched = toArray<CandidateRowRaw>(
      await db.execute(sql`
        WITH
          recent_log_issues AS MATERIALIZED (
            SELECT
              ${activityLog.entityId} AS entity_id,
              MAX(${activityLog.createdAt}) AS raw_latest_log_at,
              bool_or(${activityLog.action} = 'issue.recovery_action_resolved') AS has_recovery_action
            FROM ${activityLog}
            WHERE ${indexedLogFilter}
              AND ${logCutoffCond}
            GROUP BY ${activityLog.entityId}
          ),
          recent_log_uuids AS MATERIALIZED (
            SELECT
              entity_id::uuid AS id,
              raw_latest_log_at,
              has_recovery_action
            FROM recent_log_issues
            WHERE ${uuidCondition}
          ),
          extra_candidates AS MATERIALIZED (
            SELECT
              matched.id,
              matched.updated_at,
              CASE
                WHEN rl.has_recovery_action THEN verified_log.latest_log_at
                ELSE rl.raw_latest_log_at
              END AS latest_log_at
            FROM recent_log_uuids rl
            CROSS JOIN LATERAL (
              SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
              FROM ${issues}
              WHERE ${issues.id} = rl.id
                AND ${whereClause}
              LIMIT 1
            ) matched
            LEFT JOIN LATERAL (
              SELECT ${activityLog.createdAt} AS latest_log_at
              FROM ${activityLog}
              WHERE rl.has_recovery_action
                AND ${canonicalLogFilter}
                AND ${activityLog.entityId} = matched.id::text
                AND ${logCutoffCond}
              ORDER BY ${activityLog.createdAt} DESC
              LIMIT 1
            ) verified_log ON TRUE
            WHERE NOT (rl.id = ANY(${sql.param(excludeIds)}::uuid[]))
          ),
          matched_extra AS MATERIALIZED (
            SELECT
              ec.id,
              ec.updated_at,
              ec.latest_log_at,
              ec.latest_log_at AS activity_at
            FROM extra_candidates ec
            WHERE ec.latest_log_at IS NOT NULL
            ORDER BY ec.latest_log_at DESC
            FETCH FIRST ${pageWindow} ROWS WITH TIES
          )
        SELECT
          m.id::text AS id,
          (EXTRACT(EPOCH FROM m.updated_at) * 1000000)::bigint AS updated_at_us,
          (EXTRACT(EPOCH FROM GREATEST(
            m.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(m.latest_log_at, to_timestamp(0))
          )) * 1000000)::bigint AS canonical_at_us,
          GREATEST(
            m.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(m.latest_log_at, to_timestamp(0))
          )::text AS canonical_at_iso,
          lc.latest_comment_at,
          m.latest_log_at
        FROM matched_extra m
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = m.id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
      `),
    );
    return extraMatched.map(toRankedRow);
  }

  const extraMatched = toArray<CandidateRowRaw>(
    await db.execute(sql`
      WITH
        recent_comment_issues AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS id,
            MAX(${issueComments.createdAt}) AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${commentCutoffCond}
          GROUP BY ${issueComments.issueId}
        ),
        recent_log_issues AS MATERIALIZED (
          SELECT
            ${activityLog.entityId} AS entity_id,
            MAX(${activityLog.createdAt}) AS raw_latest_log_at,
            bool_or(${activityLog.action} = 'issue.recovery_action_resolved') AS has_recovery_action
          FROM ${activityLog}
          WHERE ${indexedLogFilter}
            AND ${logCutoffCond}
          GROUP BY ${activityLog.entityId}
        ),
        recent_log_uuids AS MATERIALIZED (
          SELECT
            entity_id::uuid AS id,
            raw_latest_log_at,
            has_recovery_action
          FROM recent_log_issues
          WHERE ${uuidCondition}
        ),
        extra_joined AS MATERIALIZED (
          SELECT
            COALESCE(rc.id, rl.id) AS id,
            rc.latest_comment_at,
            rl.raw_latest_log_at,
            COALESCE(rl.has_recovery_action, false) AS has_recovery_action
          FROM recent_comment_issues rc
          FULL OUTER JOIN recent_log_uuids rl ON rl.id = rc.id
          WHERE NOT (COALESCE(rc.id, rl.id) = ANY(${sql.param(excludeIds)}::uuid[]))
        ),
        extra_candidates AS MATERIALIZED (
          SELECT
            matched.id,
            matched.updated_at,
            ej.latest_comment_at,
            CASE
              WHEN ej.has_recovery_action THEN verified_log.latest_log_at
              ELSE ej.raw_latest_log_at
            END AS latest_log_at
          FROM extra_joined ej
          CROSS JOIN LATERAL (
            SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${issues.id} = ej.id
              AND ${whereClause}
            LIMIT 1
          ) matched
          LEFT JOIN LATERAL (
            SELECT ${activityLog.createdAt} AS latest_log_at
            FROM ${activityLog}
            WHERE ej.has_recovery_action
              AND ${canonicalLogFilter}
              AND ${activityLog.entityId} = matched.id::text
              AND ${logCutoffCond}
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT 1
          ) verified_log ON TRUE
        )
      SELECT
        ec.id::text AS id,
        (EXTRACT(EPOCH FROM ec.updated_at) * 1000000)::bigint AS updated_at_us,
        (EXTRACT(EPOCH FROM GREATEST(
          ec.updated_at,
          COALESCE(ec.latest_comment_at, to_timestamp(0)),
          COALESCE(ec.latest_log_at, to_timestamp(0))
        )) * 1000000)::bigint AS canonical_at_us,
        GREATEST(
          ec.updated_at,
          COALESCE(ec.latest_comment_at, to_timestamp(0)),
          COALESCE(ec.latest_log_at, to_timestamp(0))
        )::text AS canonical_at_iso,
        ec.latest_comment_at,
        ec.latest_log_at
      FROM extra_candidates ec
      WHERE ec.latest_comment_at IS NOT NULL
        OR ec.latest_log_at IS NOT NULL
      ORDER BY GREATEST(
        COALESCE(ec.latest_comment_at, to_timestamp(0)),
        COALESCE(ec.latest_log_at, to_timestamp(0))
      ) DESC
      FETCH FIRST ${pageWindow} ROWS WITH TIES
    `),
  );

  return extraMatched.map(toRankedRow);
}
