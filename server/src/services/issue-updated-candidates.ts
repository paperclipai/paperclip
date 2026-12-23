import { and, eq, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  buildBoundedRecentCutoffCtes,
  canonicalIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD,
  supportsPgInputIsValid,
} from "./issue-participation-candidates.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";

export type IssueUpdatedCandidate = {
  id: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

const NARROW_INLINE_PROBE_LIMIT = PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD;
const PRIORITY_BOUNDED_CUTOFF_ROW_CAP = 500;

type RankedCandidateRow = {
  id: string;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  canonicalAtIso: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

type PriorityRankedRow = RankedCandidateRow & {
  priorityRank: number;
};

function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

function compareDescCandidate(a: RankedCandidateRow, b: RankedCandidateRow): number {
  if (a.canonicalAtUs !== b.canonicalAtUs) return a.canonicalAtUs > b.canonicalAtUs ? -1 : 1;
  if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

function comparePriorityCandidate(a: PriorityRankedRow, b: PriorityRankedRow): number {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  return compareDescCandidate(a, b);
}

type CandidateRowRaw = {
  total_cnt?: number;
  id: string;
  updated_at_us: string | bigint;
  canonical_at_us: string | bigint;
  canonical_at_iso: string;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

function toRankedRow(row: CandidateRowRaw): RankedCandidateRow {
  return {
    id: row.id,
    updatedAtUs: toBigInt(row.updated_at_us),
    canonicalAtUs: toBigInt(row.canonical_at_us),
    canonicalAtIso: row.canonical_at_iso,
    latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
    latestLogAt: parseSqlTimestamp(row.latest_log_at),
  };
}

async function fetchUpdatedDeltaCandidates(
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
              MAX(${activityLog.createdAt}) AS latest_log_at
            FROM ${activityLog}
            WHERE ${canonicalLogFilter}
              AND ${logCutoffCond}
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
              rl.id,
              rl.latest_log_at,
              rl.latest_log_at AS activity_at
            FROM recent_log_uuids rl
            WHERE NOT (rl.id = ANY(${sql.param(excludeIds)}::uuid[]))
            ORDER BY rl.latest_log_at DESC
          ),
          matched_extra AS MATERIALIZED (
            SELECT
              matched.id,
              matched.updated_at,
              er.latest_log_at,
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
            MAX(${activityLog.createdAt}) AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${logCutoffCond}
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
          WHERE NOT (COALESCE(rc.id, rl.id) = ANY(${sql.param(excludeIds)}::uuid[]))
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

  return extraMatched.map(toRankedRow);
}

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

  let seedRows: RankedCandidateRow[];

  if (probeLimit > pageWindow) {
    const narrowRows = toArray<CandidateRowRaw>(
      await db.execute(sql`
        WITH
          narrow_limited AS MATERIALIZED (
            SELECT
              "issues"."id" AS id,
              "issues"."updated_at" AS updated_at
            FROM "issues"
            WHERE ${whereClause}
            ORDER BY "issues"."updated_at" DESC, "issues"."id" DESC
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
              SELECT "issue_comments"."created_at" AS latest_comment_at
              FROM "issue_comments"
              WHERE "issue_comments"."company_id" = ${companyId}
                AND "issue_comments"."issue_id" = s.id
              ORDER BY "issue_comments"."created_at" DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN LATERAL (
              SELECT "activity_log"."created_at" AS latest_log_at
              FROM "activity_log"
              WHERE ${canonicalLogFilter}
                AND "activity_log"."entity_id" = s.id::text
              ORDER BY "activity_log"."created_at" DESC
              LIMIT 1
            ) ll ON TRUE
          ),
          cutoff AS MATERIALIZED (
            SELECT MIN(canonical_at) AS t_cutoff FROM seed_top
          ),
          remaining_eligible AS MATERIALIZED (
            SELECT id, updated_at
            FROM narrow_raw
            WHERE rn > ${pageWindow}
              AND (SELECT total_cnt FROM narrow_stats) <= ${NARROW_INLINE_PROBE_LIMIT}
              AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
          ),
          ${buildBoundedRecentCutoffCtes(companyId, canonicalLogFilter)},
          inline_probed AS (
            SELECT
              e.id::text AS id,
              (EXTRACT(EPOCH FROM e.updated_at) * 1000000)::bigint AS updated_at_us,
              COALESCE(rc.latest_comment_at, lc.latest_comment_at) AS latest_comment_at,
              COALESCE(rl.latest_log_at, ll.latest_log_at) AS latest_log_at,
              GREATEST(
                e.updated_at,
                COALESCE(rc.latest_comment_at, lc.latest_comment_at, to_timestamp(0)),
                COALESCE(rl.latest_log_at, ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM remaining_eligible e
            LEFT JOIN recent_comments_agg rc
              ON (SELECT use_recent_comments FROM recent_cutoff_flags)
              AND rc.issue_id = e.id
            LEFT JOIN LATERAL (
              SELECT "issue_comments"."created_at" AS latest_comment_at
              FROM "issue_comments"
              WHERE NOT (SELECT use_recent_comments FROM recent_cutoff_flags)
                AND "issue_comments"."company_id" = ${companyId}
                AND "issue_comments"."issue_id" = e.id
                AND "issue_comments"."created_at" > (SELECT t_cutoff FROM cutoff)
              ORDER BY "issue_comments"."created_at" DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN recent_logs_agg rl
              ON (SELECT use_recent_logs FROM recent_cutoff_flags)
              AND rl.entity_id = e.id::text
            LEFT JOIN LATERAL (
              SELECT "activity_log"."created_at" AS latest_log_at
              FROM "activity_log"
              WHERE NOT (SELECT use_recent_logs FROM recent_cutoff_flags)
                AND ${canonicalLogFilter}
                AND "activity_log"."entity_id" = e.id::text
                AND "activity_log"."created_at" > (SELECT t_cutoff FROM cutoff)
              ORDER BY "activity_log"."created_at" DESC
              LIMIT 1
            ) ll ON TRUE
            WHERE (
              COALESCE(rc.latest_comment_at, lc.latest_comment_at) > (SELECT t_cutoff FROM cutoff)
              OR COALESCE(rl.latest_log_at, ll.latest_log_at) > (SELECT t_cutoff FROM cutoff)
            )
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
            SELECT "issues"."id" AS id, "issues"."updated_at" AS updated_at
            FROM "issues"
            WHERE ${whereClause}
            ORDER BY "issues"."updated_at" DESC, "issues"."id" DESC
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
              SELECT "issue_comments"."created_at" AS latest_comment_at
              FROM "issue_comments"
              WHERE "issue_comments"."company_id" = ${companyId}
                AND "issue_comments"."issue_id" = s.id
              ORDER BY "issue_comments"."created_at" DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN LATERAL (
              SELECT "activity_log"."created_at" AS latest_log_at
              FROM "activity_log"
              WHERE ${canonicalLogFilter}
                AND "activity_log"."entity_id" = s.id::text
              ORDER BY "activity_log"."created_at" DESC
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
  const extraMatched = await fetchUpdatedDeltaCandidates(db, {
    companyId,
    whereClause,
    canonicalLogFilter,
    tCutoffIso: minSeed.canonicalAtIso,
    excludeIds: seedRows.map((row) => row.id),
    pageWindow,
  });

  for (const row of extraMatched) {
    seedRows.push(row);
  }

  seedRows.sort(compareDescCandidate);
  return seedRows.slice(offset, offset + limit).map((row) => ({
    id: row.id,
    latestCommentAt: row.latestCommentAt,
    latestLogAt: row.latestLogAt,
  }));
}

const STANDARD_PRIORITY_NAMES = ["critical", "high", "medium", "low"] as const;
const OTHER_PRIORITY_BUCKET_CONDITION = sql`(${issues.priority} NOT IN ('critical', 'high', 'medium', 'low') OR ${issues.priority} IS NULL)`;

type PrioritySeedRaw = {
  row_kind: "seed" | "extra";
  seed_cnt: number;
  max_rank: number;
  comments_complete: boolean;
  logs_complete: boolean;
  comment_watermark_us: string | bigint | null;
  log_watermark_us: string | bigint | null;
  priority_rank: number;
  id: string;
  updated_at_us: string | bigint;
  canonical_at_us: string | bigint;
  canonical_at_iso: string;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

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
  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);
  const whereClause = and(...baseConditions);
  const usePgInputIsValid = await supportsPgInputIsValid(db);
  const uuidCondition = lowercaseUuidTextCondition(sql`entity_id`, usePgInputIsValid);

  const rawRows = toArray<PrioritySeedRaw>(
    await db.execute(sql`
      WITH
        buckets(priority_rank, priority_val) AS (
          VALUES
            (0, ${STANDARD_PRIORITY_NAMES[0]}::text),
            (1, ${STANDARD_PRIORITY_NAMES[1]}::text),
            (2, ${STANDARD_PRIORITY_NAMES[2]}::text),
            (3, ${STANDARD_PRIORITY_NAMES[3]}::text)
        ),
        seed_raw AS MATERIALIZED (
          SELECT
            b.priority_rank,
            i.id,
            i.updated_at
          FROM buckets b
          CROSS JOIN LATERAL (
            SELECT
              ${issues.id} AS id,
              ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${whereClause}
              AND ${issues.priority} = b.priority_val
            ORDER BY ${issues.updatedAt} DESC, ${issues.id} DESC
            LIMIT ${pageWindow}
          ) i
          LIMIT ${pageWindow}
        ),
        seed_top AS MATERIALIZED (
          SELECT
            s.priority_rank,
            s.id::text AS id,
            s.id AS id_uuid,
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
        boundary_meta AS MATERIALIZED (
          SELECT
            count(*)::int AS seed_cnt,
            MAX(priority_rank)::int AS max_rank
          FROM seed_top
        ),
        boundary_cutoff AS MATERIALIZED (
          SELECT MIN(canonical_at) AS t_cutoff
          FROM seed_top
          WHERE priority_rank = (SELECT max_rank FROM boundary_meta)
        ),
        recent_company_comments AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS issue_id,
            ${issueComments.createdAt} AS created_at
          FROM ${issueComments}
          WHERE (SELECT seed_cnt FROM boundary_meta) >= ${pageWindow}
            AND (SELECT t_cutoff FROM boundary_cutoff) IS NOT NULL
            AND ${issueComments.companyId} = ${companyId}
            AND ${issueComments.createdAt} > (SELECT t_cutoff FROM boundary_cutoff)
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT ${PRIORITY_BOUNDED_CUTOFF_ROW_CAP + 1}
        ),
        recent_company_logs AS MATERIALIZED (
          SELECT
            ${activityLog.entityId} AS entity_id,
            ${activityLog.createdAt} AS created_at
          FROM ${activityLog}
          WHERE (SELECT seed_cnt FROM boundary_meta) >= ${pageWindow}
            AND (SELECT t_cutoff FROM boundary_cutoff) IS NOT NULL
            AND ${canonicalLogFilter}
            AND ${activityLog.createdAt} > (SELECT t_cutoff FROM boundary_cutoff)
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT ${PRIORITY_BOUNDED_CUTOFF_ROW_CAP + 1}
        ),
        cutoff_flags AS MATERIALIZED (
          SELECT
            (SELECT seed_cnt FROM boundary_meta) >= ${pageWindow}
              AND (SELECT t_cutoff FROM boundary_cutoff) IS NOT NULL
              AND (SELECT count(*) FROM recent_company_comments) <= ${PRIORITY_BOUNDED_CUTOFF_ROW_CAP} AS comments_complete,
            (SELECT seed_cnt FROM boundary_meta) >= ${pageWindow}
              AND (SELECT t_cutoff FROM boundary_cutoff) IS NOT NULL
              AND (SELECT count(*) FROM recent_company_logs) <= ${PRIORITY_BOUNDED_CUTOFF_ROW_CAP} AS logs_complete,
            (
              SELECT (EXTRACT(EPOCH FROM MIN(created_at)) * 1000000)::bigint
              FROM recent_company_comments
            ) AS comment_watermark_us,
            (
              SELECT (EXTRACT(EPOCH FROM MIN(created_at)) * 1000000)::bigint
              FROM recent_company_logs
            ) AS log_watermark_us
        ),
        recent_comments_agg AS MATERIALIZED (
          SELECT issue_id AS id, MAX(created_at) AS latest_comment_at
          FROM recent_company_comments
          GROUP BY issue_id
        ),
        recent_logs_agg AS MATERIALIZED (
          SELECT entity_id::uuid AS id, MAX(created_at) AS latest_log_at
          FROM recent_company_logs
          WHERE ${uuidCondition}
          GROUP BY entity_id
        ),
        extra_candidates AS MATERIALIZED (
          SELECT
            COALESCE(rc.id, rl.id) AS id,
            rc.latest_comment_at,
            rl.latest_log_at
          FROM recent_comments_agg rc
          FULL OUTER JOIN recent_logs_agg rl ON rl.id = rc.id
          WHERE NOT EXISTS (
            SELECT 1 FROM seed_top s WHERE s.id_uuid = COALESCE(rc.id, rl.id)
          )
        ),
        extra_in_bucket AS MATERIALIZED (
          SELECT
            (SELECT max_rank FROM boundary_meta) AS priority_rank,
            i.id::text AS id,
            (EXTRACT(EPOCH FROM i.updated_at) * 1000000)::bigint AS updated_at_us,
            GREATEST(
              i.updated_at,
              COALESCE(ec.latest_comment_at, to_timestamp(0)),
              COALESCE(ec.latest_log_at, to_timestamp(0))
            ) AS canonical_at,
            ec.latest_comment_at,
            ec.latest_log_at
          FROM extra_candidates ec
          CROSS JOIN LATERAL (
            SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${issues.id} = ec.id
              AND ${issues.companyId} = ${companyId}
              AND ${issues.priority} = (
                SELECT priority_val
                FROM buckets
                WHERE priority_rank = (SELECT max_rank FROM boundary_meta)
              )
            LIMIT 1
          ) i
        )
      SELECT
        'seed'::text AS row_kind,
        (SELECT seed_cnt FROM boundary_meta) AS seed_cnt,
        (SELECT max_rank FROM boundary_meta) AS max_rank,
        (SELECT comments_complete FROM cutoff_flags) AS comments_complete,
        (SELECT logs_complete FROM cutoff_flags) AS logs_complete,
        (SELECT comment_watermark_us FROM cutoff_flags) AS comment_watermark_us,
        (SELECT log_watermark_us FROM cutoff_flags) AS log_watermark_us,
        s.priority_rank,
        s.id,
        s.updated_at_us,
        (EXTRACT(EPOCH FROM s.canonical_at) * 1000000)::bigint AS canonical_at_us,
        s.canonical_at::text AS canonical_at_iso,
        s.latest_comment_at,
        s.latest_log_at
      FROM seed_top s
      UNION ALL
      SELECT
        'extra'::text AS row_kind,
        (SELECT seed_cnt FROM boundary_meta) AS seed_cnt,
        (SELECT max_rank FROM boundary_meta) AS max_rank,
        (SELECT comments_complete FROM cutoff_flags) AS comments_complete,
        (SELECT logs_complete FROM cutoff_flags) AS logs_complete,
        (SELECT comment_watermark_us FROM cutoff_flags) AS comment_watermark_us,
        (SELECT log_watermark_us FROM cutoff_flags) AS log_watermark_us,
        e.priority_rank,
        e.id,
        e.updated_at_us,
        (EXTRACT(EPOCH FROM e.canonical_at) * 1000000)::bigint AS canonical_at_us,
        e.canonical_at::text AS canonical_at_iso,
        e.latest_comment_at,
        e.latest_log_at
      FROM extra_in_bucket e
    `),
  );

  const seedRows: PriorityRankedRow[] = [];
  const extraCandidateRows: PriorityRankedRow[] = [];
  for (const row of rawRows) {
    const ranked: PriorityRankedRow = {
      priorityRank: Number(row.priority_rank),
      ...toRankedRow(row),
    };
    if (row.row_kind === "seed") {
      seedRows.push(ranked);
    } else {
      extraCandidateRows.push(ranked);
    }
  }

  if (seedRows.length < pageWindow) {
    seedRows.sort(comparePriorityCandidate);
    const seenIds = new Set(seedRows.map((row) => row.id));
    const remaining = pageWindow - seedRows.length;
    const excludeCollected = seenIds.size > 0
      ? [sql`NOT (${issues.id} = ANY(${sql.param([...seenIds])}::uuid[]))`]
      : [];
    const otherRows = await selectUpdatedCandidatePage(db, {
      companyId,
      baseConditions: [...baseConditions, OTHER_PRIORITY_BUCKET_CONDITION, ...excludeCollected],
      limit: remaining,
      offset: 0,
      hasNarrowFilter: true,
    });
    const combined: IssueUpdatedCandidate[] = seedRows.map((row) => ({
      id: row.id,
      latestCommentAt: row.latestCommentAt,
      latestLogAt: row.latestLogAt,
    }));
    for (const row of otherRows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      combined.push(row);
    }
    return combined.slice(offset, offset + limit);
  }

  const first = rawRows[0]!;
  const maxRank = Number(first.max_rank);
  const commentsComplete = Boolean(first.comments_complete);
  const logsComplete = Boolean(first.logs_complete);
  const boundaryPriority = STANDARD_PRIORITY_NAMES[maxRank]!;

  const higherRows = seedRows.filter((row) => row.priorityRank < maxRank);
  const boundaryRows = seedRows.filter((row) => row.priorityRank === maxRank);
  const boundaryNeeded = boundaryRows.length;

  let tCutoffRow = boundaryRows[0]!;
  for (let i = 1; i < boundaryRows.length; i++) {
    if (boundaryRows[i]!.canonicalAtUs < tCutoffRow.canonicalAtUs) {
      tCutoffRow = boundaryRows[i]!;
    }
  }

  let watermarkUs = tCutoffRow.canonicalAtUs;
  if (!commentsComplete && first.comment_watermark_us != null) {
    const cw = toBigInt(first.comment_watermark_us);
    if (cw > watermarkUs) watermarkUs = cw;
  }
  if (!logsComplete && first.log_watermark_us != null) {
    const lw = toBigInt(first.log_watermark_us);
    if (lw > watermarkUs) watermarkUs = lw;
  }

  const seenIds = new Set(seedRows.map((row) => row.id));
  const candidatesToVerify = extraCandidateRows
    .filter((row) => !seenIds.has(row.id) && row.canonicalAtUs > tCutoffRow.canonicalAtUs)
    .sort(compareDescCandidate);

  if (candidatesToVerify.length > 0) {
    const verifyIds = candidatesToVerify.map((row) => row.id);
    const verifyCanonicalUs = candidatesToVerify.map((row) => row.canonicalAtUs.toString());
    const verifiedRows = toArray<CandidateRowRaw>(
      await db.execute(sql`
        WITH
          ordered_extra AS (
            SELECT
              u.id,
              u.canonical_at_us,
              u.ord
            FROM unnest(
              ${sql.param(verifyIds)}::uuid[],
              ${sql.param(verifyCanonicalUs)}::bigint[]
            ) WITH ORDINALITY AS u(id, canonical_at_us, ord)
          ),
          matched_extra AS MATERIALIZED (
            SELECT
              matched.id,
              matched.updated_at,
              o.canonical_at_us
            FROM ordered_extra o
            CROSS JOIN LATERAL (
              SELECT ${issues.id} AS id, ${issues.updatedAt} AS updated_at
              FROM ${issues}
              WHERE ${issues.id} = o.id
                AND ${whereClause}
                AND ${issues.priority} = ${boundaryPriority}
              LIMIT 1
            ) matched
            ORDER BY o.canonical_at_us DESC
            FETCH FIRST ${boundaryNeeded} ROWS WITH TIES
          )
        SELECT
          m.id::text AS id,
          (EXTRACT(EPOCH FROM m.updated_at) * 1000000)::bigint AS updated_at_us,
          (EXTRACT(EPOCH FROM GREATEST(
            m.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          )) * 1000000)::bigint AS canonical_at_us,
          GREATEST(
            m.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          )::text AS canonical_at_iso,
          lc.latest_comment_at,
          ll.latest_log_at
        FROM matched_extra m
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = m.id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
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

    for (const row of verifiedRows) {
      const ranked = toRankedRow(row);
      if (seenIds.has(ranked.id)) continue;
      seenIds.add(ranked.id);
      boundaryRows.push({ priorityRank: maxRank, ...ranked });
    }
  }

  boundaryRows.sort(compareDescCandidate);
  const boundaryKth = boundaryRows[boundaryNeeded - 1]!;

  if (!(commentsComplete && logsComplete) && boundaryKth.canonicalAtUs <= watermarkUs) {
    const boundaryWhere = and(
      ...baseConditions,
      eq(issues.priority, boundaryPriority),
    );
    const deltaRows = await fetchUpdatedDeltaCandidates(db, {
      companyId,
      whereClause: boundaryWhere,
      canonicalLogFilter,
      tCutoffIso: boundaryKth.canonicalAtIso,
      excludeIds: [...seenIds],
      pageWindow: boundaryNeeded,
      includeComments: !commentsComplete,
      includeLogs: !logsComplete,
      inclusiveCutoff: boundaryKth.canonicalAtUs > tCutoffRow.canonicalAtUs,
    });
    for (const row of deltaRows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      boundaryRows.push({ priorityRank: maxRank, ...row });
    }
    boundaryRows.sort(compareDescCandidate);
  }

  higherRows.sort(comparePriorityCandidate);
  const finalRows = [...higherRows, ...boundaryRows.slice(0, boundaryNeeded)];
  return finalRows.slice(offset, offset + limit).map((row) => ({
    id: row.id,
    latestCommentAt: row.latestCommentAt,
    latestLogAt: row.latestLogAt,
  }));
}
