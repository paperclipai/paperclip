import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { automaticReadRecoveryCleanupCondition } from "./issue-participation.js";
import { ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS } from "./issue-participation-candidates.js";

export type IssueUpdatedCandidate = {
  id: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function parseTimestamp(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Two-phase Top-K cutoff candidate selector for `issueService.list` when
 * ordering descending by canonical last activity (`sortField === "updated"`,
 * `sortDir !== "asc"`, bounded `limit`).
 *
 * Without a cutoff, `ORDER BY issueCanonicalLastActivityAtExpr(companyId) DESC`
 * runs two correlated `MAX()` subqueries for every matching row in the company
 * before applying `LIMIT`. Instead:
 *
 * 1. `seed_raw` takes the top `offset + limit` matching rows ordered by
 *    `(issues.updated_at DESC, issues.id DESC)` using `issues_company_updated_idx`.
 * 2. `seed_top` computes exact `latest_comment_at`, `latest_log_at`, and
 *    `canonical_at` only for those `<= offset + limit` rows via backward index
 *    probes (`ORDER BY created_at DESC LIMIT 1`).
 * 3. If `count(seed_top) < offset + limit`, every matching row in the company
 *    is already in `seed_top` — no extra comment or activity scan runs.
 * 4. Otherwise let `t_cutoff = min(seed_top.canonical_at)`. Every matching row
 *    `x` outside `seed_top` strictly loses to every row in `seed_top` on
 *    `(updated_at DESC, id DESC)`, so `x` can enter the top `offset + limit`
 *    if and only if `x.canonical_at > t_cutoff`, which requires a comment or
 *    canonical activity log entry strictly newer than `t_cutoff`.
 *
 * Returns exact `(id, latestCommentAt, latestLogAt)` in final page order so
 * `issueService.list` can skip a redundant `lastActivityStatsForIssues` pass.
 */
export async function selectUpdatedCandidatePage(
  db: Db,
  params: {
    companyId: string;
    baseConditions: SQL[];
    limit: number;
    offset: number;
  },
): Promise<IssueUpdatedCandidate[]> {
  const { companyId, baseConditions, limit, offset } = params;
  const pageWindow = offset + limit;
  const canonicalLogFilter = sql`
    ${activityLog.companyId} = ${companyId}
    AND ${activityLog.entityType} = 'issue'
    AND NOT ${automaticReadRecoveryCleanupCondition()}
    AND ${activityLog.action} NOT IN (${sql.join(
      ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    )})
  `;
  const whereClause = and(...baseConditions);

  const rows = await db.execute<{
    id: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>(sql`
    WITH
      seed_raw AS MATERIALIZED (
        SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
        FROM ${issues}
        WHERE ${whereClause}
        ORDER BY ${issues.updatedAt} DESC, ${issues.id} DESC
        LIMIT ${pageWindow}
      ),
      seed_top AS MATERIALIZED (
        SELECT
          s.id,
          s.updated_at,
          lc.latest_comment_at,
          ll.latest_log_at,
          GREATEST(
            s.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          ) AS canonical_at
        FROM seed_raw s
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = s.id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.entityId} = s.id::text
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
      ),
      seed_stats AS MATERIALIZED (
        SELECT
          count(*)::int AS cnt,
          min(canonical_at) AS t_cutoff
        FROM seed_top
      ),
      recent_comment_issues AS MATERIALIZED (
        SELECT
          ${issueComments.issueId}::text AS id_text,
          MAX(${issueComments.createdAt}) AS latest_comment_at
        FROM ${issueComments}
        WHERE (SELECT cnt FROM seed_stats) >= ${pageWindow}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.createdAt} > (SELECT t_cutoff FROM seed_stats)
        GROUP BY ${issueComments.issueId}
      ),
      recent_log_issues AS MATERIALIZED (
        SELECT
          ${activityLog.entityId} AS id_text,
          MAX(${activityLog.createdAt}) AS latest_log_at
        FROM ${activityLog}
        WHERE (SELECT cnt FROM seed_stats) >= ${pageWindow}
          AND ${canonicalLogFilter}
          AND ${activityLog.createdAt} > (SELECT t_cutoff FROM seed_stats)
        GROUP BY ${activityLog.entityId}
      ),
      extra_ranked AS MATERIALIZED (
        SELECT
          COALESCE(rc.id_text, rl.id_text) AS id_text,
          rc.latest_comment_at,
          rl.latest_log_at,
          GREATEST(
            COALESCE(rc.latest_comment_at, to_timestamp(0)),
            COALESCE(rl.latest_log_at, to_timestamp(0))
          ) AS activity_at
        FROM recent_comment_issues rc
        FULL OUTER JOIN recent_log_issues rl ON rl.id_text = rc.id_text
        WHERE COALESCE(rc.id_text, rl.id_text) NOT IN (SELECT id::text FROM seed_top)
        ORDER BY activity_at DESC
      ),
      extra_candidates AS (
        SELECT
          matched.id,
          matched.updated_at,
          er.latest_comment_at,
          er.latest_log_at,
          GREATEST(matched.updated_at, er.activity_at) AS canonical_at
        FROM extra_ranked er
        CROSS JOIN LATERAL (
          SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
          FROM ${issues}
          WHERE ${issues.id} = (
            CASE
              WHEN length(er.id_text) = 36
                AND er.id_text ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              THEN er.id_text::uuid
              ELSE NULL
            END
          )
            AND ${whereClause}
          LIMIT 1
        ) matched
        ORDER BY er.activity_at DESC
        FETCH FIRST ${pageWindow} ROWS WITH TIES
      )
    SELECT
      combined.id::text AS id,
      combined.latest_comment_at,
      combined.latest_log_at
    FROM (
      SELECT id, updated_at, latest_comment_at, latest_log_at, canonical_at
      FROM seed_top
      UNION ALL
      SELECT id, updated_at, latest_comment_at, latest_log_at, canonical_at
      FROM extra_candidates
    ) combined
    ORDER BY combined.canonical_at DESC, combined.updated_at DESC, combined.id DESC
    LIMIT ${limit} ${offset > 0 ? sql`OFFSET ${offset}` : sql``}
  `);

  const resultRows = Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>);
  return (resultRows as Array<{
    id: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>).map((row) => ({
    id: row.id,
    latestCommentAt: parseTimestamp(row.latest_comment_at),
    latestLogAt: parseTimestamp(row.latest_log_at),
  }));
}
