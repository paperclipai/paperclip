import { and, eq, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  canonicalIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  supportsPgInputIsValid,
} from "./issue-participation-candidates.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";

export type IssueUpdatedCandidate = {
  id: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

const NARROW_INLINE_PROBE_LIMIT = 4000;
const NARROW_BOUNDED_ACTIVITY_MIN_REMAINING = 300;
const ADAPTIVE_ACTIVITY_ROW_CAP = 2500;

type RankedCandidateRow = {
  id: string;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  canonicalAtIso: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

function compareDescCandidate(a: RankedCandidateRow, b: RankedCandidateRow): number {
  if (a.canonicalAtUs !== b.canonicalAtUs) return a.canonicalAtUs > b.canonicalAtUs ? -1 : 1;
  if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

/**
 * Two-phase Top-K cutoff candidate selector for `issueService.list` when
 * ordering descending by canonical last activity (`sortField === "updated"`,
 * `sortDir !== "asc"`, bounded `limit`).
 *
 * Splits seed selection from the cutoff delta scan so:
 * 1. `whereClause` (including privacy & Slack idle checks) is planned ONCE per
 *    query rather than duplicated, cutting PostgreSQL planning time in half.
 * 2. When `seed_top` already holds fewer than `offset + limit` rows, every
 *    matching issue in the company is already in `seed_top` — no extra comment
 *    or activity scan runs at all.
 * 3. When a narrow indexed filter (project, assignee, parent, priority bucket,
 *    etc.) matches `<= 1,500` rows, remaining rows are probed directly via
 *    per-issue backward index scans with `created_at > t_cutoff` (zero heap
 *    fetches for quiet rows), avoiding company-wide activity scans.
 * 4. Otherwise `t_cutoff` is bound as a concrete `timestamptz` parameter (never
 *    an opaque CTE InitPlan whose 33% default inequality selectivity forces a
 *    full `Seq Scan` on `issue_comments`), letting PostgreSQL use
 *    `issue_comments_company_created_at_idx` and `activity_log_company_created_idx`.
 * 5. Only extra candidate IDs outside `seed_top` (if any) are verified against
 *    `whereClause`.
 *
 * Microsecond-exact `bigint` epoch timestamps preserve 100% tie-breaking parity
 * with PostgreSQL `ORDER BY canonical_at DESC, updated_at DESC, id DESC`.
 */
export async function selectUpdatedCandidatePage(
  db: Db,
  params: {
    companyId: string;
    baseConditions: SQL[];
    limit: number;
    offset: number;
    hasNarrowFilter?: boolean;
  },
): Promise<IssueUpdatedCandidate[]> {
  const { companyId, baseConditions, limit, offset, hasNarrowFilter = false } = params;
  const pageWindow = offset + limit;
  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);
  const whereClause = and(...baseConditions);

  const probeLimit = hasNarrowFilter && pageWindow < NARROW_INLINE_PROBE_LIMIT
    ? NARROW_INLINE_PROBE_LIMIT + 1
    : pageWindow;

  type CandidateRowRaw = {
    total_cnt?: number;
    id: string;
    updated_at_us: string | bigint;
    canonical_at_us: string | bigint;
    canonical_at_iso: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  };

  const toRankedRow = (row: CandidateRowRaw): RankedCandidateRow => ({
    id: row.id,
    updatedAtUs: toBigInt(row.updated_at_us),
    canonicalAtUs: toBigInt(row.canonical_at_us),
    canonicalAtIso: row.canonical_at_iso,
    latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
    latestLogAt: parseSqlTimestamp(row.latest_log_at),
  });

  const usePgInputIsValid = await supportsPgInputIsValid(db);
  const uuidCondition = lowercaseUuidTextCondition(sql`entity_id`, usePgInputIsValid);

  let seedRows: RankedCandidateRow[];

  if (probeLimit > pageWindow) {
    const narrowRows = toArray<CandidateRowRaw>(
      await db.execute(sql`
        WITH
          narrow_limited AS MATERIALIZED (
            SELECT
              ${issues.id} AS id,
              ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${whereClause}
            ORDER BY ${issues.updatedAt} DESC, ${issues.id} DESC
            LIMIT ${probeLimit}
          ),
          narrow_raw AS MATERIALIZED (
            SELECT
              id,
              updated_at,
              row_number() OVER (ORDER BY updated_at DESC, id DESC) AS rn
            FROM narrow_limited
          ),
          narrow_stats AS MATERIALIZED (
            SELECT count(*)::int AS total_cnt FROM narrow_raw
          ),
          seed_raw AS MATERIALIZED (
            SELECT id, updated_at
            FROM narrow_raw
            WHERE rn <= ${pageWindow}
          ),
          seed_top AS MATERIALIZED (
            SELECT
              s.id::text AS id,
              (EXTRACT(EPOCH FROM s.updated_at) * 1000000)::bigint AS updated_at_us,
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
          seed_cutoff AS MATERIALIZED (
            SELECT MIN(canonical_at) AS t_cutoff FROM seed_top
          ),
          bounded_recent_comments AS MATERIALIZED (
            SELECT
              ${issueComments.issueId} AS id,
              ${issueComments.createdAt} AS created_at
            FROM ${issueComments}
            WHERE (SELECT total_cnt FROM narrow_stats) > ${pageWindow + NARROW_BOUNDED_ACTIVITY_MIN_REMAINING}
              AND (SELECT total_cnt FROM narrow_stats) <= ${NARROW_INLINE_PROBE_LIMIT}
              AND (SELECT t_cutoff FROM seed_cutoff) IS NOT NULL
              AND ${issueComments.companyId} = ${companyId}
              AND ${issueComments.createdAt} > (SELECT t_cutoff FROM seed_cutoff)
            ORDER BY ${issueComments.createdAt} DESC
            LIMIT ${ADAPTIVE_ACTIVITY_ROW_CAP + 1}
          ),
          bounded_recent_logs AS MATERIALIZED (
            SELECT
              ${activityLog.entityId} AS entity_id,
              ${activityLog.createdAt} AS created_at
            FROM ${activityLog}
            WHERE (SELECT total_cnt FROM narrow_stats) > ${pageWindow + NARROW_BOUNDED_ACTIVITY_MIN_REMAINING}
              AND (SELECT total_cnt FROM narrow_stats) <= ${NARROW_INLINE_PROBE_LIMIT}
              AND (SELECT t_cutoff FROM seed_cutoff) IS NOT NULL
              AND ${canonicalLogFilter}
              AND ${activityLog.createdAt} > (SELECT t_cutoff FROM seed_cutoff)
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT ${ADAPTIVE_ACTIVITY_ROW_CAP + 1}
          ),
          activity_bounds AS MATERIALIZED (
            SELECT (
              NOT (
                (SELECT total_cnt FROM narrow_stats) > ${pageWindow + NARROW_BOUNDED_ACTIVITY_MIN_REMAINING}
                AND (SELECT total_cnt FROM narrow_stats) <= ${NARROW_INLINE_PROBE_LIMIT}
              )
              OR (SELECT count(*) FROM bounded_recent_comments) > ${ADAPTIVE_ACTIVITY_ROW_CAP}
              OR (SELECT count(*) FROM bounded_recent_logs) > ${ADAPTIVE_ACTIVITY_ROW_CAP}
            ) AS use_inline_probe
          ),
          bounded_comment_issues AS MATERIALIZED (
            SELECT
              id,
              MAX(created_at) AS latest_comment_at
            FROM bounded_recent_comments
            WHERE NOT (SELECT use_inline_probe FROM activity_bounds)
            GROUP BY id
          ),
          bounded_log_issues AS MATERIALIZED (
            SELECT
              entity_id,
              MAX(created_at) AS latest_log_at
            FROM bounded_recent_logs
            WHERE NOT (SELECT use_inline_probe FROM activity_bounds)
            GROUP BY entity_id
          ),
          bounded_log_uuids AS MATERIALIZED (
            SELECT
              entity_id::uuid AS id,
              latest_log_at
            FROM bounded_log_issues
            WHERE ${uuidCondition}
          ),
          bounded_joined AS (
            SELECT
              n.id::text AS id,
              (EXTRACT(EPOCH FROM n.updated_at) * 1000000)::bigint AS updated_at_us,
              rc.latest_comment_at,
              rl.latest_log_at,
              GREATEST(
                n.updated_at,
                COALESCE(rc.latest_comment_at, to_timestamp(0)),
                COALESCE(rl.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM narrow_raw n
            LEFT JOIN bounded_comment_issues rc ON rc.id = n.id
            LEFT JOIN bounded_log_uuids rl ON rl.id = n.id
            WHERE n.rn > ${pageWindow}
              AND (SELECT total_cnt FROM narrow_stats) <= ${NARROW_INLINE_PROBE_LIMIT}
              AND (SELECT t_cutoff FROM seed_cutoff) IS NOT NULL
              AND NOT (SELECT use_inline_probe FROM activity_bounds)
              AND (rc.latest_comment_at IS NOT NULL OR rl.latest_log_at IS NOT NULL)
          ),
          inline_probed AS (
            SELECT
              n.id::text AS id,
              (EXTRACT(EPOCH FROM n.updated_at) * 1000000)::bigint AS updated_at_us,
              lc.latest_comment_at,
              ll.latest_log_at,
              GREATEST(
                n.updated_at,
                COALESCE(lc.latest_comment_at, to_timestamp(0)),
                COALESCE(ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM narrow_raw n
            LEFT JOIN LATERAL (
              SELECT ${issueComments.createdAt} AS latest_comment_at
              FROM ${issueComments}
              WHERE ${issueComments.companyId} = ${companyId}
                AND ${issueComments.issueId} = n.id
                AND ${issueComments.createdAt} > (SELECT t_cutoff FROM seed_cutoff)
              ORDER BY ${issueComments.createdAt} DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN LATERAL (
              SELECT ${activityLog.createdAt} AS latest_log_at
              FROM ${activityLog}
              WHERE ${canonicalLogFilter}
                AND ${activityLog.entityId} = n.id::text
                AND ${activityLog.createdAt} > (SELECT t_cutoff FROM seed_cutoff)
              ORDER BY ${activityLog.createdAt} DESC
              LIMIT 1
            ) ll ON TRUE
            WHERE n.rn > ${pageWindow}
              AND (SELECT total_cnt FROM narrow_stats) <= ${NARROW_INLINE_PROBE_LIMIT}
              AND (SELECT t_cutoff FROM seed_cutoff) IS NOT NULL
              AND (SELECT use_inline_probe FROM activity_bounds)
              AND (lc.latest_comment_at IS NOT NULL OR ll.latest_log_at IS NOT NULL)
          )
        SELECT
          (SELECT total_cnt FROM narrow_stats) AS total_cnt,
          r.id,
          r.updated_at_us,
          (EXTRACT(EPOCH FROM r.canonical_at) * 1000000)::bigint AS canonical_at_us,
          r.canonical_at::text AS canonical_at_iso,
          r.latest_comment_at,
          r.latest_log_at
        FROM (
          SELECT id, updated_at_us, canonical_at, latest_comment_at, latest_log_at FROM seed_top
          UNION ALL
          SELECT id, updated_at_us, canonical_at, latest_comment_at, latest_log_at FROM bounded_joined
          UNION ALL
          SELECT id, updated_at_us, canonical_at, latest_comment_at, latest_log_at FROM inline_probed
        ) r
      `),
    );
    if (narrowRows.length === 0) return [];
    const totalCnt = Number(narrowRows[0]!.total_cnt ?? narrowRows.length);
    seedRows = narrowRows.map(toRankedRow);
    if (totalCnt <= NARROW_INLINE_PROBE_LIMIT) {
      seedRows.sort(compareDescCandidate);
      return seedRows.slice(offset, offset + limit).map((row) => ({
        id: row.id,
        latestCommentAt: row.latestCommentAt,
        latestLogAt: row.latestLogAt,
      }));
    }
  } else {
    const seedRaw = toArray<CandidateRowRaw>(
      await db.execute(sql`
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
              s.id::text AS id,
              (EXTRACT(EPOCH FROM s.updated_at) * 1000000)::bigint AS updated_at_us,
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
          )
        SELECT
          id,
          updated_at_us,
          (EXTRACT(EPOCH FROM canonical_at) * 1000000)::bigint AS canonical_at_us,
          canonical_at::text AS canonical_at_iso,
          latest_comment_at,
          latest_log_at
        FROM seed_top
      `),
    );
    if (seedRaw.length === 0) return [];
    seedRows = seedRaw.map(toRankedRow);
    if (seedRows.length < pageWindow) {
      seedRows.sort(compareDescCandidate);
      return seedRows.slice(offset, offset + limit).map((row) => ({
        id: row.id,
        latestCommentAt: row.latestCommentAt,
        latestLogAt: row.latestLogAt,
      }));
    }
  }

  let minSeed = seedRows[0]!;
  for (let i = 1; i < seedRows.length; i++) {
    if (seedRows[i]!.canonicalAtUs < minSeed.canonicalAtUs) {
      minSeed = seedRows[i]!;
    }
  }
  const tCutoffIso = minSeed.canonicalAtIso;
  const seedIds = seedRows.map((row) => row.id);

  const extraMatched = toArray<CandidateRowRaw>(
    await db.execute(sql`
      WITH
        recent_comment_issues AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS id,
            MAX(${issueComments.createdAt}) AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.createdAt} > ${tCutoffIso}::timestamptz
          GROUP BY ${issueComments.issueId}
        ),
        recent_log_issues AS MATERIALIZED (
          SELECT
            ${activityLog.entityId} AS entity_id,
            MAX(${activityLog.createdAt}) AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.createdAt} > ${tCutoffIso}::timestamptz
          GROUP BY ${activityLog.entityId}
        ),
        recent_log_uuids AS MATERIALIZED (
          SELECT
            entity_id::uuid AS id,
            latest_log_at
          FROM recent_log_issues
          WHERE ${uuidCondition}
        ),
        extra_ranked AS MATERIALIZED (
          SELECT
            COALESCE(rc.id, rl.id) AS id,
            rc.latest_comment_at,
            rl.latest_log_at,
            GREATEST(
              COALESCE(rc.latest_comment_at, to_timestamp(0)),
              COALESCE(rl.latest_log_at, to_timestamp(0))
            ) AS activity_at
          FROM recent_comment_issues rc
          FULL OUTER JOIN recent_log_uuids rl ON rl.id = rc.id
          WHERE NOT (COALESCE(rc.id, rl.id) = ANY(${sql.param(seedIds)}::uuid[]))
          ORDER BY activity_at DESC
        )
      SELECT
        matched.id::text AS id,
        (EXTRACT(EPOCH FROM matched.updated_at) * 1000000)::bigint AS updated_at_us,
        (EXTRACT(EPOCH FROM GREATEST(matched.updated_at, er.activity_at)) * 1000000)::bigint AS canonical_at_us,
        GREATEST(matched.updated_at, er.activity_at)::text AS canonical_at_iso,
        er.latest_comment_at,
        er.latest_log_at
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
    `),
  );

  for (const row of extraMatched) {
    seedRows.push(toRankedRow(row));
  }

  seedRows.sort(compareDescCandidate);
  return seedRows.slice(offset, offset + limit).map((row) => ({
    id: row.id,
    latestCommentAt: row.latestCommentAt,
    latestLogAt: row.latestLogAt,
  }));
}

const PRIORITY_BUCKET_CONDITIONS: readonly SQL[] = [
  eq(issues.priority, "critical"),
  eq(issues.priority, "high"),
  eq(issues.priority, "medium"),
  eq(issues.priority, "low"),
  sql`(${issues.priority} NOT IN ('critical', 'high', 'medium', 'low') OR ${issues.priority} IS NULL)`,
];

/**
 * Two-phase Top-K candidate selector for default priority-ordered lists
 * (`sortField === undefined`, bounded `limit`): walks priority buckets
 * (`critical` -> `high` -> `medium` -> `low` -> other) lazily and stops as soon
 * as `offset + limit` rows are collected, reusing `selectUpdatedCandidatePage`
 * within each needed bucket so lower-priority buckets are never scanned or
 * probed for canonical activity.
 */
export async function selectPriorityCandidatePage(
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
  const collected: IssueUpdatedCandidate[] = [];
  const seenIds = new Set<string>();

  for (const bucketCondition of PRIORITY_BUCKET_CONDITIONS) {
    const remaining = pageWindow - collected.length;
    if (remaining <= 0) break;
    // Exclude IDs already collected in higher-priority buckets so a concurrent
    // priority downgrade between bucket queries cannot collect the same issue
    // twice and shorten the returned page.
    const excludeCollected = seenIds.size > 0
      ? [sql`NOT (${issues.id} = ANY(${sql.param([...seenIds])}::uuid[]))`]
      : [];
    const bucketRows = await selectUpdatedCandidatePage(db, {
      companyId,
      baseConditions: [...baseConditions, bucketCondition, ...excludeCollected],
      limit: remaining,
      offset: 0,
      hasNarrowFilter: true,
    });
    for (const row of bucketRows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      collected.push(row);
    }
  }

  return collected.slice(offset, offset + limit);
}
