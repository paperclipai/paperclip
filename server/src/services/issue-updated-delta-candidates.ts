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
import { positiveIntSqlLiteral } from "./issue-participation-cutoff.js";

const DELTA_DIRECT_SCAN_CAP = 1500;
const DELTA_DIRECT_SCAN_CAP_SQL = positiveIntSqlLiteral(DELTA_DIRECT_SCAN_CAP);
const DELTA_DIRECT_SCAN_PROBE_LIMIT_SQL = positiveIntSqlLiteral(DELTA_DIRECT_SCAN_CAP + 1);
export const SKIP_KEY_WALK_CAP = 300;
const SKIP_KEY_CAP_SQL = positiveIntSqlLiteral(SKIP_KEY_WALK_CAP);
const SKIP_KEY_PROBE_LIMIT_SQL = positiveIntSqlLiteral(SKIP_KEY_WALK_CAP + 1);

export function buildBoundedLogEntitySkipCtes(params: {
  companyId: string;
  indexedLogFilter: SQL;
  logCutoffCond: SQL;
  enableCond: SQL;
  ctePrefix: "log_entity" | "inline_log_entity";
}): SQL {
  const { companyId, indexedLogFilter, logCutoffCond, enableCond, ctePrefix } = params;
  const keysCte = sql.raw(`${ctePrefix}_keys`);
  const keysMatCte = sql.raw(`${ctePrefix}_keys_mat`);
  const probedCte = sql.raw(`${ctePrefix}_probed`);
  return sql`
        ${keysCte} AS (
          (
            SELECT
              1::int AS step_num,
              first_al.entity_id
            FROM (
              SELECT ${activityLog.entityId} AS entity_id
              FROM ${activityLog}
              WHERE ${enableCond}
                AND ${activityLog.companyId} = ${companyId}
                AND ${activityLog.entityType} = 'issue'
              ORDER BY ${activityLog.entityId} ASC
              LIMIT 1
            ) first_al
          )
          UNION ALL
          (
            SELECT
              prev.step_num + 1,
              next_al.entity_id
            FROM ${keysCte} prev
            CROSS JOIN LATERAL (
              SELECT ${activityLog.entityId} AS entity_id
              FROM ${activityLog}
              WHERE ${activityLog.companyId} = ${companyId}
                AND ${activityLog.entityType} = 'issue'
                AND ${activityLog.entityId} > prev.entity_id
              ORDER BY ${activityLog.entityId} ASC
              LIMIT 1
            ) next_al
            WHERE prev.step_num < ${SKIP_KEY_PROBE_LIMIT_SQL}
          )
        ),
        ${keysMatCte} AS MATERIALIZED (
          SELECT entity_id FROM ${keysCte}
        ),
        ${probedCte} AS MATERIALIZED (
          SELECT
            k.entity_id,
            latest_al.raw_latest_log_at,
            COALESCE(latest_al.action = 'issue.recovery_action_resolved', false) AS has_recovery_action
          FROM ${keysMatCte} k
          LEFT JOIN LATERAL (
            SELECT
              ${activityLog.createdAt} AS raw_latest_log_at,
              ${activityLog.action} AS action
            FROM ${activityLog}
            WHERE (SELECT count(*) FROM ${keysMatCte}) <= ${SKIP_KEY_CAP_SQL}
              AND ${indexedLogFilter}
              AND ${activityLog.entityId} = k.entity_id
              AND ${logCutoffCond}
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT 1
            OFFSET 0
          ) latest_al ON TRUE
          WHERE (SELECT count(*) FROM ${keysMatCte}) <= ${SKIP_KEY_CAP_SQL}
            AND latest_al.raw_latest_log_at IS NOT NULL
        )`;
}

function buildAdaptiveRecentCommentIssuesCtes(
  companyId: string,
  commentCutoffCond: SQL,
): SQL {
  return sql`
        bounded_comment_scan AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS id,
            ${issueComments.createdAt} AS created_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${commentCutoffCond}
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT ${DELTA_DIRECT_SCAN_PROBE_LIMIT_SQL}
        ),
        comment_issue_keys AS (
          (
            SELECT
              1::int AS step_num,
              first_ic.issue_id
            FROM (
              SELECT ${issueComments.issueId} AS issue_id
              FROM ${issueComments}
              WHERE (SELECT count(*) FROM bounded_comment_scan) > ${DELTA_DIRECT_SCAN_CAP_SQL}
                AND ${issueComments.companyId} = ${companyId}
              ORDER BY ${issueComments.issueId} ASC
              LIMIT 1
            ) first_ic
          )
          UNION ALL
          (
            SELECT
              prev.step_num + 1,
              next_ic.issue_id
            FROM comment_issue_keys prev
            CROSS JOIN LATERAL (
              SELECT ${issueComments.issueId} AS issue_id
              FROM ${issueComments}
              WHERE ${issueComments.companyId} = ${companyId}
                AND ${issueComments.issueId} > prev.issue_id
              ORDER BY ${issueComments.issueId} ASC
              LIMIT 1
            ) next_ic
            WHERE prev.step_num < ${SKIP_KEY_PROBE_LIMIT_SQL}
          )
        ),
        comment_issue_keys_mat AS MATERIALIZED (
          SELECT issue_id FROM comment_issue_keys
        ),
        comment_issue_probed AS MATERIALIZED (
          SELECT
            k.issue_id,
            latest_ic.latest_comment_at
          FROM comment_issue_keys_mat k
          LEFT JOIN LATERAL (
            SELECT ${issueComments.createdAt} AS latest_comment_at
            FROM ${issueComments}
            WHERE (SELECT count(*) FROM comment_issue_keys_mat) <= ${SKIP_KEY_CAP_SQL}
              AND ${issueComments.companyId} = ${companyId}
              AND ${issueComments.issueId} = k.issue_id
              AND ${commentCutoffCond}
            ORDER BY ${issueComments.createdAt} DESC
            LIMIT 1
            OFFSET 0
          ) latest_ic ON TRUE
          WHERE (SELECT count(*) FROM comment_issue_keys_mat) <= ${SKIP_KEY_CAP_SQL}
            AND latest_ic.latest_comment_at IS NOT NULL
        ),
        recent_comment_issues AS MATERIALIZED (
          SELECT id, MAX(created_at) AS latest_comment_at
          FROM bounded_comment_scan
          WHERE (SELECT count(*) FROM bounded_comment_scan) <= ${DELTA_DIRECT_SCAN_CAP_SQL}
          GROUP BY id
          UNION ALL
          SELECT issue_id AS id, latest_comment_at
          FROM comment_issue_probed
          WHERE (SELECT count(*) FROM bounded_comment_scan) > ${DELTA_DIRECT_SCAN_CAP_SQL}
            AND (SELECT count(*) FROM comment_issue_keys_mat) <= ${SKIP_KEY_CAP_SQL}
          UNION ALL
          SELECT
            ${issueComments.issueId} AS id,
            MAX(${issueComments.createdAt}) AS latest_comment_at
          FROM ${issueComments}
          WHERE (SELECT count(*) FROM bounded_comment_scan) > ${DELTA_DIRECT_SCAN_CAP_SQL}
            AND (SELECT count(*) FROM comment_issue_keys_mat) > ${SKIP_KEY_CAP_SQL}
            AND ${issueComments.companyId} = ${companyId}
            AND ${commentCutoffCond}
          GROUP BY ${issueComments.issueId}
        )`;
}

function buildAdaptiveRecentLogIssuesCtes(
  companyId: string,
  indexedLogFilter: SQL,
  logCutoffCond: SQL,
): SQL {
  return sql`
        bounded_log_scan AS MATERIALIZED (
          SELECT
            ${activityLog.entityId} AS entity_id,
            ${activityLog.action} AS action,
            ${activityLog.createdAt} AS created_at
          FROM ${activityLog}
          WHERE ${indexedLogFilter}
            AND ${logCutoffCond}
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT ${DELTA_DIRECT_SCAN_PROBE_LIMIT_SQL}
        ),
        ${buildBoundedLogEntitySkipCtes({
          companyId,
          indexedLogFilter,
          logCutoffCond,
          enableCond: sql`(SELECT count(*) FROM bounded_log_scan) > ${DELTA_DIRECT_SCAN_CAP_SQL}`,
          ctePrefix: "log_entity",
        })},
        recent_log_issues AS MATERIALIZED (
          SELECT
            entity_id,
            MAX(created_at) AS raw_latest_log_at,
            bool_or(action = 'issue.recovery_action_resolved') AS has_recovery_action
          FROM bounded_log_scan
          WHERE (SELECT count(*) FROM bounded_log_scan) <= ${DELTA_DIRECT_SCAN_CAP_SQL}
          GROUP BY entity_id
          UNION ALL
          SELECT
            entity_id,
            raw_latest_log_at,
            has_recovery_action
          FROM log_entity_probed
          WHERE (SELECT count(*) FROM bounded_log_scan) > ${DELTA_DIRECT_SCAN_CAP_SQL}
            AND (SELECT count(*) FROM log_entity_keys_mat) <= ${SKIP_KEY_CAP_SQL}
          UNION ALL
          SELECT
            ${activityLog.entityId} AS entity_id,
            MAX(${activityLog.createdAt}) AS raw_latest_log_at,
            bool_or(${activityLog.action} = 'issue.recovery_action_resolved') AS has_recovery_action
          FROM ${activityLog}
          WHERE (SELECT count(*) FROM bounded_log_scan) > ${DELTA_DIRECT_SCAN_CAP_SQL}
            AND (SELECT count(*) FROM log_entity_keys_mat) > ${SKIP_KEY_CAP_SQL}
            AND ${indexedLogFilter}
            AND ${logCutoffCond}
          GROUP BY ${activityLog.entityId}
        )`;
}

export type RankedCandidateRow = {
  id: string;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  canonicalAtIso: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type PriorityRankedRow = RankedCandidateRow & {
  priorityRank: number;
};

export type PrioritySeedRaw = {
  row_kind: "seed" | "inline" | "overflow" | "meta";
  seed_cnt: number;
  max_rank: number | null;
  remaining_cnt: number;
  comments_complete: boolean;
  logs_complete: boolean;
  comment_watermark_us: string | bigint | null;
  log_watermark_us: string | bigint | null;
  has_other_priority?: boolean | null;
  priority_rank: number;
  id: string;
  updated_at_us: string | bigint;
  canonical_at_us: string | bigint;
  canonical_at_iso: string;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

export function compareDescCandidate(a: RankedCandidateRow, b: RankedCandidateRow): number {
  if (a.canonicalAtUs !== b.canonicalAtUs) return a.canonicalAtUs > b.canonicalAtUs ? -1 : 1;
  if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

export function comparePriorityCandidate(a: PriorityRankedRow, b: PriorityRankedRow): number {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  return compareDescCandidate(a, b);
}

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
        WITH RECURSIVE
          ${buildAdaptiveRecentCommentIssuesCtes(companyId, commentCutoffCond)},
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
        WITH RECURSIVE
          ${buildAdaptiveRecentLogIssuesCtes(companyId, indexedLogFilter, logCutoffCond)},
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
      WITH RECURSIVE
        ${buildAdaptiveRecentCommentIssuesCtes(companyId, commentCutoffCond)},
        ${buildAdaptiveRecentLogIssuesCtes(companyId, indexedLogFilter, logCutoffCond)},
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
