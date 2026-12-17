import { sql, type SQL } from "drizzle-orm";
import { activityLog, issueComments } from "@paperclipai/db";

export function nonNegativeIntSqlLiteral(value: number): SQL {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite integer SQL literal, got ${String(value)}`);
  }
  const clamped = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(value)));
  const rendered = String(clamped);
  if (!/^\d+$/.test(rendered)) {
    throw new Error(`Invalid integer SQL literal: ${rendered}`);
  }
  return sql.raw(rendered);
}

export function positiveIntSqlLiteral(value: number): SQL {
  if (!Number.isFinite(value)) {
    throw new Error(`Expected finite integer SQL literal, got ${String(value)}`);
  }
  return nonNegativeIntSqlLiteral(Math.max(1, Math.trunc(value)));
}

export function buildParticipationCutoffCtes(params: {
  companyId: string;
  canonicalLogFilter: SQL;
  useUpdatedCutoff: boolean;
  usePriorityCutoff: boolean;
  pageWindow: number;
}): SQL {
  const {
    companyId,
    canonicalLogFilter,
    useUpdatedCutoff,
    usePriorityCutoff,
    pageWindow,
  } = params;

  if (useUpdatedCutoff && pageWindow > 0) {
    const pageWindowSql = positiveIntSqlLiteral(pageWindow);
    return sql`
      seed_top AS MATERIALIZED (
        SELECT
          e.id,
          e.parent_id,
          e.updated_at,
          e.completed_at,
          e.status,
          e.priority_rank,
          e.archived_at,
          lc.latest_comment_at,
          ll.latest_log_at,
          GREATEST(
            e.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          ) AS canonical_at
        FROM (
          SELECT id, parent_id, updated_at, completed_at, status, priority_rank, archived_at
          FROM eligible
          WHERE archived_at IS NULL
          ORDER BY updated_at DESC, id DESC
          LIMIT ${pageWindowSql}
        ) e
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = e.id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.entityId} = e.id::text
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
      ),
      cutoff AS MATERIALIZED (
        SELECT CASE
          WHEN s.cnt >= ${pageWindowSql} AND s.min_at > to_timestamp(0)
          THEN s.min_at
          ELSE NULL
        END AS t_cutoff
        FROM (
          SELECT count(*)::int AS cnt, min(canonical_at) AS min_at
          FROM seed_top
        ) s
      )`;
  }

  if (usePriorityCutoff && pageWindow > 0) {
    const pageWindowSql = positiveIntSqlLiteral(pageWindow);
    return sql`
      priority_buckets AS MATERIALIZED (
        SELECT
          priority_rank,
          count(*) FILTER (WHERE archived_at IS NULL)::int AS unarchived_cnt
        FROM eligible
        GROUP BY priority_rank
      ),
      priority_bounds AS MATERIALIZED (
        SELECT
          priority_rank AS boundary_rank,
          (${pageWindowSql} - cum_before)::int AS boundary_need
        FROM (
          SELECT
            priority_rank,
            SUM(unarchived_cnt) OVER (ORDER BY priority_rank) AS cum_unarchived,
            COALESCE(SUM(unarchived_cnt) OVER (ORDER BY priority_rank ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING), 0) AS cum_before
          FROM priority_buckets
        ) b
        WHERE cum_unarchived >= ${pageWindowSql}
        ORDER BY priority_rank ASC
        LIMIT 1
      ),
      seed_top AS MATERIALIZED (
        SELECT
          e.id,
          e.parent_id,
          e.updated_at,
          e.completed_at,
          e.status,
          e.priority_rank,
          e.archived_at,
          lc.latest_comment_at,
          ll.latest_log_at,
          GREATEST(
            e.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          ) AS canonical_at
        FROM (
          SELECT id, parent_id, updated_at, completed_at, status, priority_rank, archived_at
          FROM eligible
          WHERE archived_at IS NULL
            AND (SELECT boundary_rank FROM priority_bounds) IS NOT NULL
            AND priority_rank < (SELECT boundary_rank FROM priority_bounds)
          UNION ALL
          SELECT id, parent_id, updated_at, completed_at, status, priority_rank, archived_at
          FROM (
            SELECT id, parent_id, updated_at, completed_at, status, priority_rank, archived_at
            FROM eligible
            WHERE archived_at IS NULL
              AND priority_rank = (SELECT boundary_rank FROM priority_bounds)
            ORDER BY updated_at DESC, id DESC
            LIMIT COALESCE((SELECT boundary_need FROM priority_bounds), 0)
          ) boundary_seed
        ) e
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = e.id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.entityId} = e.id::text
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
      ),
      cutoff AS MATERIALIZED (
        SELECT CASE
          WHEN (SELECT boundary_rank FROM priority_bounds) IS NOT NULL
            AND s.cnt >= (SELECT boundary_need FROM priority_bounds)
            AND s.min_at > to_timestamp(0)
          THEN s.min_at
          ELSE NULL
        END AS t_cutoff
        FROM (
          SELECT
            count(*) FILTER (WHERE priority_rank = (SELECT boundary_rank FROM priority_bounds))::int AS cnt,
            min(canonical_at) FILTER (WHERE priority_rank = (SELECT boundary_rank FROM priority_bounds)) AS min_at
          FROM seed_top
        ) s
      )`;
  }

  return sql`
    seed_top AS MATERIALIZED (
      SELECT
        e.id,
        e.parent_id,
        e.updated_at,
        e.completed_at,
        e.status,
        e.priority_rank,
        e.archived_at,
        NULL::timestamptz AS latest_comment_at,
        NULL::timestamptz AS latest_log_at,
        to_timestamp(0) AS canonical_at
      FROM eligible e
      WHERE false
    ),
    cutoff AS MATERIALIZED (
      SELECT NULL::timestamptz AS t_cutoff
    )`;
}
