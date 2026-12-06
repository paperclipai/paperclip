import { and, eq, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { canonicalIssueActivityLogFilter } from "./issue-participation-candidates.js";
import { parseSqlTimestamp } from "./issue-comment-stats.js";

export type IssueUpdatedCandidate = {
  id: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

/**
 * Maximum matching-row count for which a selectively filtered list (e.g. a
 * single project, assignee, parent, or priority bucket) probes per-issue
 * comments/logs directly instead of scanning company-wide activity since
 * `t_cutoff`.
 */
const NARROW_INLINE_PROBE_LIMIT = 1500;

/** Canonical lowercase UUID text check matching `issues.id::text`. */
const CANONICAL_UUID_REGEX = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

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

function toArray<T>(rows: unknown): T[] {
  return (Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>)) as T[];
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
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

  type SeedRowRaw = {
    id: string;
    updated_at_us: string | bigint;
    canonical_at_us: string | bigint;
    canonical_at_iso: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  };

  let seedRows: RankedCandidateRow[];
  let inlineRemainingIds: Array<{ id: string; updatedAtUs: bigint }> | null = null;

  if (probeLimit > pageWindow) {
    // Narrow indexed filter: collect up to NARROW_INLINE_PROBE_LIMIT + 1 matching
    // ids first, compute exact seed_top for the first `pageWindow`, and if total
    // matches <= NARROW_INLINE_PROBE_LIMIT keep the remainder for targeted
    // per-issue cutoff probes instead of a company-wide scan.
    const rawMatched = toArray<{ id: string; updated_at_us: string | bigint }>(
      await db.execute(sql`
        SELECT
          ${issues.id}::text AS id,
          (EXTRACT(EPOCH FROM ${issues.updatedAt}) * 1000000)::bigint AS updated_at_us
        FROM ${issues}
        WHERE ${whereClause}
        ORDER BY ${issues.updatedAt} DESC, ${issues.id} DESC
        LIMIT ${probeLimit}
      `),
    );
    if (rawMatched.length === 0) return [];
    const topSlice = rawMatched.slice(0, pageWindow);
    const topIds = topSlice.map((r) => r.id);
    const seedRaw = toArray<SeedRowRaw>(
      await db.execute(sql`
        WITH
          seed_raw AS MATERIALIZED (
            SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ANY(${sql.param(topIds)}::uuid[])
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
    seedRows = seedRaw.map((row) => ({
      id: row.id,
      updatedAtUs: toBigInt(row.updated_at_us),
      canonicalAtUs: toBigInt(row.canonical_at_us),
      canonicalAtIso: row.canonical_at_iso,
      latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
      latestLogAt: parseSqlTimestamp(row.latest_log_at),
    }));
    if (rawMatched.length <= pageWindow) {
      seedRows.sort(compareDescCandidate);
      return seedRows.slice(offset, offset + limit).map((row) => ({
        id: row.id,
        latestCommentAt: row.latestCommentAt,
        latestLogAt: row.latestLogAt,
      }));
    }
    if (rawMatched.length <= NARROW_INLINE_PROBE_LIMIT) {
      inlineRemainingIds = rawMatched.slice(pageWindow).map((r) => ({
        id: r.id,
        updatedAtUs: toBigInt(r.updated_at_us),
      }));
    }
  } else {
    const seedRaw = toArray<SeedRowRaw>(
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
    seedRows = seedRaw.map((row) => ({
      id: row.id,
      updatedAtUs: toBigInt(row.updated_at_us),
      canonicalAtUs: toBigInt(row.canonical_at_us),
      canonicalAtIso: row.canonical_at_iso,
      latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
      latestLogAt: parseSqlTimestamp(row.latest_log_at),
    }));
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

  // Narrow inline path: probe ONLY the remaining <= 1,500 already-verified rows
  // with `created_at > t_cutoff` (zero heap fetches for rows quiet since cutoff).
  if (inlineRemainingIds !== null) {
    if (inlineRemainingIds.length > 0) {
      const remIds = inlineRemainingIds.map((r) => r.id);
      const remUpdatedById = new Map(inlineRemainingIds.map((r) => [r.id, r.updatedAtUs]));
      const probed = toArray<{
        id: string;
        latest_comment_at: Date | string | null;
        latest_log_at: Date | string | null;
        activity_at_us: string | bigint;
        activity_at_iso: string;
      }>(
        await db.execute(sql`
          SELECT
            target.id::text AS id,
            lc.latest_comment_at,
            ll.latest_log_at,
            (EXTRACT(EPOCH FROM GREATEST(
              COALESCE(lc.latest_comment_at, to_timestamp(0)),
              COALESCE(ll.latest_log_at, to_timestamp(0))
            )) * 1000000)::bigint AS activity_at_us,
            GREATEST(
              COALESCE(lc.latest_comment_at, to_timestamp(0)),
              COALESCE(ll.latest_log_at, to_timestamp(0))
            )::text AS activity_at_iso
          FROM unnest(${sql.param(remIds)}::uuid[]) AS target(id)
          LEFT JOIN LATERAL (
            SELECT ${issueComments.createdAt} AS latest_comment_at
            FROM ${issueComments}
            WHERE ${issueComments.companyId} = ${companyId}
              AND ${issueComments.issueId} = target.id
              AND ${issueComments.createdAt} > ${tCutoffIso}::timestamptz
            ORDER BY ${issueComments.createdAt} DESC
            LIMIT 1
          ) lc ON TRUE
          LEFT JOIN LATERAL (
            SELECT ${activityLog.createdAt} AS latest_log_at
            FROM ${activityLog}
            WHERE ${canonicalLogFilter}
              AND ${activityLog.entityId} = target.id::text
              AND ${activityLog.createdAt} > ${tCutoffIso}::timestamptz
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT 1
          ) ll ON TRUE
          WHERE lc.latest_comment_at IS NOT NULL OR ll.latest_log_at IS NOT NULL
        `),
      );
      for (const row of probed) {
        const updatedAtUs = remUpdatedById.get(row.id) ?? 0n;
        const activityAtUs = toBigInt(row.activity_at_us);
        seedRows.push({
          id: row.id,
          updatedAtUs,
          canonicalAtUs: maxBigInt(updatedAtUs, activityAtUs),
          canonicalAtIso: row.activity_at_iso,
          latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
          latestLogAt: parseSqlTimestamp(row.latest_log_at),
        });
      }
    }
    seedRows.sort(compareDescCandidate);
    return seedRows.slice(offset, offset + limit).map((row) => ({
      id: row.id,
      latestCommentAt: row.latestCommentAt,
      latestLogAt: row.latestLogAt,
    }));
  }

  // Query 2: single round-trip bounded delta scan using the concrete
  // `tCutoffIso::timestamptz` parameter (avoiding the InitPlan 33% selectivity
  // trap that forced a full Seq Scan on `issue_comments`). `recent_log_issues`
  // is materialized BEFORE the canonical UUID regex runs on the small distinct
  // `entity_id` set so PostgreSQL keeps accurate selectivity and uses
  // Bitmap Heap Scan + HashAggregate on `activity_log`.
  const seedIds = seedRows.map((row) => row.id);
  const extraMatched = toArray<{
    id: string;
    updated_at_us: string | bigint;
    canonical_at_us: string | bigint;
    canonical_at_iso: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>(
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
          WHERE length(entity_id) = 36
            AND entity_id ~ ${CANONICAL_UUID_REGEX}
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
    seedRows.push({
      id: row.id,
      updatedAtUs: toBigInt(row.updated_at_us),
      canonicalAtUs: toBigInt(row.canonical_at_us),
      canonicalAtIso: row.canonical_at_iso,
      latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
      latestLogAt: parseSqlTimestamp(row.latest_log_at),
    });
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
    hasNarrowFilter?: boolean;
  },
): Promise<IssueUpdatedCandidate[]> {
  const { companyId, baseConditions, limit, offset } = params;
  const pageWindow = offset + limit;
  const collected: IssueUpdatedCandidate[] = [];

  for (const bucketCondition of PRIORITY_BUCKET_CONDITIONS) {
    const remaining = pageWindow - collected.length;
    if (remaining <= 0) break;
    const bucketRows = await selectUpdatedCandidatePage(db, {
      companyId,
      baseConditions: [...baseConditions, bucketCondition],
      limit: remaining,
      offset: 0,
      hasNarrowFilter: true,
    });
    collected.push(...bucketRows);
  }

  return collected.slice(offset, offset + limit);
}
