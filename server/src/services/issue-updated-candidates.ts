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
  indexedIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD,
  PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING,
  PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP,
  supportsPgInputIsValid,
} from "./issue-participation-candidates.js";
import { positiveIntSqlLiteral } from "./issue-participation-cutoff.js";
import { toArray } from "./issue-comment-stats.js";
import {
  buildBoundedLogEntitySkipCtes,
  compareDescCandidate,
  comparePriorityCandidate,
  fetchUpdatedDeltaCandidates,
  SKIP_KEY_WALK_CAP,
  toBigInt,
  toRankedRow,
  type CandidateRowRaw,
  type PriorityRankedRow,
  type PrioritySeedRaw,
  type RankedCandidateRow,
} from "./issue-updated-delta-candidates.js";

export type IssueUpdatedCandidate = {
  id: string;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

const NARROW_INLINE_PROBE_LIMIT = PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD;
const PRIORITY_BOUNDED_CUTOFF_ROW_CAP = 500;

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
  const pageWindowSql = positiveIntSqlLiteral(pageWindow);
  const probeLimitSql = positiveIntSqlLiteral(probeLimit);
  const narrowInlineProbeLimitSql = positiveIntSqlLiteral(NARROW_INLINE_PROBE_LIMIT);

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
            LIMIT ${probeLimitSql}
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
            WHERE rn <= ${pageWindowSql}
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
            WHERE rn > ${pageWindowSql}
              AND (SELECT total_cnt FROM narrow_stats) <= ${narrowInlineProbeLimitSql}
              AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
          ),
          ${buildBoundedRecentCutoffCtes(companyId, canonicalLogFilter, {
            enablePartialWatermark: true,
            scanCap: PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP,
          })},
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
              ON ((SELECT use_recent_comments FROM recent_cutoff_flags) OR (SELECT use_partial_comments FROM recent_cutoff_flags))
              AND rc.issue_id = e.id
            LEFT JOIN LATERAL (
              SELECT "issue_comments"."created_at" AS latest_comment_at
              FROM "issue_comments"
              WHERE NOT (SELECT use_recent_comments FROM recent_cutoff_flags)
                AND rc.latest_comment_at IS NULL
                AND "issue_comments"."company_id" = ${companyId}
                AND "issue_comments"."issue_id" = e.id
                AND "issue_comments"."created_at" > (SELECT t_cutoff FROM cutoff)
                AND (
                  NOT (SELECT use_partial_comments FROM recent_cutoff_flags)
                  OR (SELECT comments_watermark FROM recent_cutoff_flags) IS NULL
                  OR "issue_comments"."created_at" <= (SELECT comments_watermark FROM recent_cutoff_flags)
                )
              ORDER BY "issue_comments"."created_at" DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN recent_logs_agg rl
              ON ((SELECT use_recent_logs FROM recent_cutoff_flags) OR (SELECT use_partial_logs FROM recent_cutoff_flags))
              AND rl.entity_id = e.id::text
            LEFT JOIN LATERAL (
              SELECT "activity_log"."created_at" AS latest_log_at
              FROM "activity_log"
              WHERE NOT (SELECT use_recent_logs FROM recent_cutoff_flags)
                AND rl.latest_log_at IS NULL
                AND ${canonicalLogFilter}
                AND "activity_log"."entity_id" = e.id::text
                AND "activity_log"."created_at" > (SELECT t_cutoff FROM cutoff)
                AND (
                  NOT (SELECT use_partial_logs FROM recent_cutoff_flags)
                  OR (SELECT logs_watermark FROM recent_cutoff_flags) IS NULL
                  OR "activity_log"."created_at" <= (SELECT logs_watermark FROM recent_cutoff_flags)
                )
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
            LIMIT ${pageWindowSql}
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
  const pageWindowSql = positiveIntSqlLiteral(pageWindow);
  const sparseBucketProbeCap = Math.min(NARROW_INLINE_PROBE_LIMIT, Math.max(pageWindow * 2, 100));
  const sparseBucketProbeCapSql = positiveIntSqlLiteral(sparseBucketProbeCap);
  const sparseBucketProbeLimitSql = positiveIntSqlLiteral(sparseBucketProbeCap + 1);
  const recentWindowLimitSql = positiveIntSqlLiteral(
    Math.min(NARROW_INLINE_PROBE_LIMIT, Math.max(pageWindow * 6, 300)),
  );
  const skewedBucketProbeCap = 5000;
  const skewedBucketProbeCapSql = positiveIntSqlLiteral(skewedBucketProbeCap);
  const skewedBucketProbeLimitSql = positiveIntSqlLiteral(skewedBucketProbeCap + 1);
  const inlineSkipKeyCapSql = positiveIntSqlLiteral(SKIP_KEY_WALK_CAP);
  const inlineSkipMinRemainingSql = positiveIntSqlLiteral(
    Math.max(PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING, SKIP_KEY_WALK_CAP * 3),
  );
  const probeCapSql = positiveIntSqlLiteral(NARROW_INLINE_PROBE_LIMIT);
  const probeLimitSql = positiveIntSqlLiteral(NARROW_INLINE_PROBE_LIMIT + 1);
  const scanCapSql = positiveIntSqlLiteral(PRIORITY_BOUNDED_CUTOFF_ROW_CAP);
  const indexedLogFilter = indexedIssueActivityLogFilter(companyId);

  const rawRows = toArray<PrioritySeedRaw>(
    await db.execute(sql`
      WITH RECURSIVE
        buckets(priority_rank, priority_val) AS (
          VALUES
            (0, ${STANDARD_PRIORITY_NAMES[0]}::text),
            (1, ${STANDARD_PRIORITY_NAMES[1]}::text),
            (2, ${STANDARD_PRIORITY_NAMES[2]}::text),
            (3, ${STANDARD_PRIORITY_NAMES[3]}::text)
        ),
        recent_window AS MATERIALIZED (
          SELECT
            ${issues.id} AS id,
            ${issues.priority} AS priority,
            ${issues.updatedAt} AS updated_at
          FROM ${issues}
          WHERE ${whereClause}
          ORDER BY ${issues.updatedAt} DESC, ${issues.id} DESC
          LIMIT ${recentWindowLimitSql}
        ),
        seed_raw AS MATERIALIZED (
          SELECT
            b.priority_rank,
            i.id,
            i.updated_at
          FROM buckets b
          CROSS JOIN LATERAL (
            WITH
              bucket_probe AS MATERIALIZED (
                SELECT
                  ${issues.id} AS id,
                  ${issues.updatedAt} AS updated_at
                FROM ${issues}
                WHERE ${whereClause}
                  AND ${issues.priority} = b.priority_val
                LIMIT ${sparseBucketProbeLimitSql}
              ),
              recent_bucket AS MATERIALIZED (
                SELECT rw.id, rw.updated_at
                FROM recent_window rw
                WHERE (SELECT count(*) FROM bucket_probe) > ${sparseBucketProbeCapSql}
                  AND rw.priority = b.priority_val
                ORDER BY rw.updated_at DESC, rw.id DESC
              ),
              skewed_bucket_probe AS MATERIALIZED (
                SELECT
                  ${issues.id} AS id,
                  ${issues.updatedAt} AS updated_at
                FROM ${issues}
                WHERE (SELECT count(*) FROM bucket_probe) > ${sparseBucketProbeCapSql}
                  AND (SELECT count(*) FROM recent_bucket) < ${pageWindowSql}
                  AND ${whereClause}
                  AND ${issues.priority} = b.priority_val
                LIMIT ${skewedBucketProbeLimitSql}
              )
            (
              SELECT bp.id, bp.updated_at
              FROM bucket_probe bp
              WHERE (SELECT count(*) FROM bucket_probe) <= ${sparseBucketProbeCapSql}
              ORDER BY bp.updated_at DESC, bp.id DESC
              LIMIT ${pageWindowSql}
            )
            UNION ALL
            (
              SELECT rb.id, rb.updated_at
              FROM recent_bucket rb
              WHERE (SELECT count(*) FROM bucket_probe) > ${sparseBucketProbeCapSql}
                AND (SELECT count(*) FROM recent_bucket) >= ${pageWindowSql}
              ORDER BY rb.updated_at DESC, rb.id DESC
              LIMIT ${pageWindowSql}
            )
            UNION ALL
            (
              SELECT sp.id, sp.updated_at
              FROM skewed_bucket_probe sp
              WHERE (SELECT count(*) FROM bucket_probe) > ${sparseBucketProbeCapSql}
                AND (SELECT count(*) FROM recent_bucket) < ${pageWindowSql}
                AND (SELECT count(*) FROM skewed_bucket_probe) <= ${skewedBucketProbeCapSql}
              ORDER BY sp.updated_at DESC, sp.id DESC
              LIMIT ${pageWindowSql}
            )
            UNION ALL
            (
              SELECT
                ${issues.id} AS id,
                ${issues.updatedAt} AS updated_at
              FROM ${issues}
              WHERE (SELECT count(*) FROM bucket_probe) > ${sparseBucketProbeCapSql}
                AND (SELECT count(*) FROM recent_bucket) < ${pageWindowSql}
                AND (SELECT count(*) FROM skewed_bucket_probe) > ${skewedBucketProbeCapSql}
                AND ${whereClause}
                AND ${issues.priority} = b.priority_val
              ORDER BY ${issues.updatedAt} DESC, ${issues.id} DESC
              LIMIT ${pageWindowSql}
            )
          ) i
          LIMIT ${pageWindowSql}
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
        other_priority_meta AS MATERIALIZED (
          SELECT EXISTS (
            SELECT 1
            FROM ${issues}
            WHERE (SELECT seed_cnt FROM boundary_meta) < ${pageWindowSql}
              AND ${whereClause}
              AND ${OTHER_PRIORITY_BUCKET_CONDITION}
            LIMIT 1
          ) AS has_other_priority
        ),
        cutoff AS MATERIALIZED (
          SELECT MIN(canonical_at) AS t_cutoff
          FROM seed_top
          WHERE priority_rank = (SELECT max_rank FROM boundary_meta)
        ),
        remaining_probe AS MATERIALIZED (
          SELECT
            ${issues.id} AS id,
            ${issues.updatedAt} AS updated_at
          FROM ${issues}
          WHERE (SELECT seed_cnt FROM boundary_meta) >= ${pageWindowSql}
            AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
            AND ${whereClause}
            AND ${issues.priority} = (
              SELECT priority_val
              FROM buckets
              WHERE priority_rank = (SELECT max_rank FROM boundary_meta)
            )
            AND NOT EXISTS (
              SELECT 1 FROM seed_top s WHERE s.id_uuid = ${issues.id}
            )
          LIMIT ${probeLimitSql}
        ),
        remaining_probe_meta AS MATERIALIZED (
          SELECT count(*)::int AS remaining_cnt FROM remaining_probe
        ),
        remaining_eligible AS MATERIALIZED (
          SELECT id, updated_at
          FROM remaining_probe
        ),
        ${buildBoundedRecentCutoffCtes(companyId, canonicalLogFilter, {
          enforceUpperBound: false,
          scanCap: PRIORITY_BOUNDED_CUTOFF_ROW_CAP,
          parameterizeScanLimit: true,
        })},
        ${buildBoundedLogEntitySkipCtes({
          companyId,
          indexedLogFilter,
          logCutoffCond: sql`${activityLog.createdAt} > (SELECT t_cutoff FROM cutoff)`,
          enableCond: sql`NOT (SELECT use_recent_logs FROM recent_cutoff_flags)
            AND (SELECT remaining_cnt FROM remaining_probe_meta) > ${inlineSkipMinRemainingSql}
            AND (SELECT remaining_cnt FROM remaining_probe_meta) <= ${probeCapSql}
            AND (SELECT t_cutoff FROM cutoff) IS NOT NULL`,
          ctePrefix: "inline_log_entity",
        })},
        inline_log_skip_meta AS MATERIALIZED (
          SELECT
            NOT (SELECT use_recent_logs FROM recent_cutoff_flags)
            AND (SELECT remaining_cnt FROM remaining_probe_meta) > ${inlineSkipMinRemainingSql}
            AND (SELECT remaining_cnt FROM remaining_probe_meta) <= ${probeCapSql}
            AND (SELECT count(*) FROM inline_log_entity_keys_mat) <= ${inlineSkipKeyCapSql} AS use_skip_logs
        ),
        inline_skip_logs_agg AS MATERIALIZED (
          SELECT
            re.id::text AS entity_id,
            CASE
              WHEN s.has_recovery_action THEN verified_log.latest_log_at
              ELSE s.raw_latest_log_at
            END AS latest_log_at
          FROM inline_log_entity_probed s
          INNER JOIN remaining_eligible re ON re.id::text = s.entity_id
          LEFT JOIN LATERAL (
            SELECT ${activityLog.createdAt} AS latest_log_at
            FROM ${activityLog}
            WHERE s.has_recovery_action
              AND ${canonicalLogFilter}
              AND ${activityLog.entityId} = re.id::text
              AND ${activityLog.createdAt} > (SELECT t_cutoff FROM cutoff)
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT 1
          ) verified_log ON TRUE
          WHERE (SELECT use_skip_logs FROM inline_log_skip_meta)
        ),
        inline_probed AS (
          SELECT
            (SELECT max_rank FROM boundary_meta) AS priority_rank,
            e.id::text AS id,
            (EXTRACT(EPOCH FROM e.updated_at) * 1000000)::bigint AS updated_at_us,
            COALESCE(rc.latest_comment_at, lc.latest_comment_at) AS latest_comment_at,
            COALESCE(rl.latest_log_at, sl.latest_log_at, ll.latest_log_at) AS latest_log_at,
            GREATEST(
              e.updated_at,
              COALESCE(rc.latest_comment_at, lc.latest_comment_at, to_timestamp(0)),
              COALESCE(rl.latest_log_at, sl.latest_log_at, ll.latest_log_at, to_timestamp(0))
            ) AS canonical_at
          FROM remaining_eligible e
          LEFT JOIN recent_comments_agg rc
            ON (SELECT use_recent_comments FROM recent_cutoff_flags)
            AND rc.issue_id = e.id
          LEFT JOIN LATERAL (
            SELECT ${issueComments.createdAt} AS latest_comment_at
            FROM ${issueComments}
            WHERE NOT (SELECT use_recent_comments FROM recent_cutoff_flags)
              AND ${issueComments.companyId} = ${companyId}
              AND ${issueComments.issueId} = e.id
              AND ${issueComments.createdAt} > (SELECT t_cutoff FROM cutoff)
            ORDER BY ${issueComments.createdAt} DESC
            LIMIT 1
          ) lc ON TRUE
          LEFT JOIN recent_logs_agg rl
            ON (SELECT use_recent_logs FROM recent_cutoff_flags)
            AND rl.entity_id = e.id::text
          LEFT JOIN inline_skip_logs_agg sl
            ON (SELECT use_skip_logs FROM inline_log_skip_meta)
            AND sl.entity_id = e.id::text
          LEFT JOIN LATERAL (
            SELECT ${activityLog.createdAt} AS latest_log_at
            FROM ${activityLog}
            WHERE NOT (SELECT use_recent_logs FROM recent_cutoff_flags)
              AND NOT (SELECT use_skip_logs FROM inline_log_skip_meta)
              AND ${canonicalLogFilter}
              AND ${activityLog.entityId} = e.id::text
              AND ${activityLog.createdAt} > (SELECT t_cutoff FROM cutoff)
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT 1
          ) ll ON TRUE
          WHERE (SELECT remaining_cnt FROM remaining_probe_meta) <= ${probeCapSql}
            AND (
              COALESCE(rc.latest_comment_at, lc.latest_comment_at) > (SELECT t_cutoff FROM cutoff)
              OR COALESCE(rl.latest_log_at, sl.latest_log_at, ll.latest_log_at) > (SELECT t_cutoff FROM cutoff)
            )
        ),
        overflow_flags AS MATERIALIZED (
          SELECT
            (SELECT count(*) FROM recent_company_comments_scan) <= ${scanCapSql} AS comments_complete,
            (SELECT count(*) FROM recent_company_logs_scan) <= ${scanCapSql} AS logs_complete,
            (
              SELECT (EXTRACT(EPOCH FROM MIN(created_at)) * 1000000)::bigint
              FROM recent_company_comments_scan
            ) AS comment_watermark_us,
            (
              SELECT (EXTRACT(EPOCH FROM MIN(created_at)) * 1000000)::bigint
              FROM recent_company_logs_scan
            ) AS log_watermark_us
        ),
        overflow_comments_agg AS MATERIALIZED (
          SELECT issue_id AS id, MAX(created_at) AS latest_comment_at
          FROM recent_company_comments_scan
          WHERE (SELECT remaining_cnt FROM remaining_probe_meta) > ${probeCapSql}
            AND created_at > (SELECT t_cutoff FROM cutoff)
          GROUP BY issue_id
        ),
        overflow_logs_agg AS MATERIALIZED (
          SELECT
            entity_id::uuid AS id,
            MAX(created_at) AS raw_latest_log_at,
            bool_or(action = 'issue.recovery_action_resolved') AS has_recovery_action
          FROM recent_company_logs_scan
          WHERE (SELECT remaining_cnt FROM remaining_probe_meta) > ${probeCapSql}
            AND created_at > (SELECT t_cutoff FROM cutoff)
            AND ${uuidCondition}
          GROUP BY entity_id
        ),
        overflow_candidates AS MATERIALIZED (
          SELECT
            COALESCE(rc.id, rl.id) AS id,
            rc.latest_comment_at,
            rl.raw_latest_log_at,
            COALESCE(rl.has_recovery_action, false) AS has_recovery_action
          FROM overflow_comments_agg rc
          FULL OUTER JOIN overflow_logs_agg rl ON rl.id = rc.id
          WHERE (SELECT remaining_cnt FROM remaining_probe_meta) > ${probeCapSql}
            AND NOT EXISTS (
              SELECT 1 FROM seed_top s WHERE s.id_uuid = COALESCE(rc.id, rl.id)
            )
        ),
        overflow_extra_in_bucket AS (
          SELECT
            (SELECT max_rank FROM boundary_meta) AS priority_rank,
            i.id::text AS id,
            (EXTRACT(EPOCH FROM i.updated_at) * 1000000)::bigint AS updated_at_us,
            GREATEST(
              i.updated_at,
              COALESCE(ec.latest_comment_at, to_timestamp(0)),
              COALESCE(
                CASE
                  WHEN ec.has_recovery_action THEN verified_log.latest_log_at
                  ELSE ec.raw_latest_log_at
                END,
                to_timestamp(0)
              )
            ) AS canonical_at,
            ec.latest_comment_at,
            CASE
              WHEN ec.has_recovery_action THEN verified_log.latest_log_at
              ELSE ec.raw_latest_log_at
            END AS latest_log_at
          FROM overflow_candidates ec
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
          LEFT JOIN LATERAL (
            SELECT ${activityLog.createdAt} AS latest_log_at
            FROM ${activityLog}
            WHERE ec.has_recovery_action
              AND ${canonicalLogFilter}
              AND ${activityLog.entityId} = i.id::text
              AND ${activityLog.createdAt} > (SELECT t_cutoff FROM cutoff)
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT 1
          ) verified_log ON TRUE
          WHERE (SELECT remaining_cnt FROM remaining_probe_meta) > ${probeCapSql}
        )
      SELECT
        'seed'::text AS row_kind,
        (SELECT seed_cnt FROM boundary_meta) AS seed_cnt,
        (SELECT max_rank FROM boundary_meta) AS max_rank,
        (SELECT remaining_cnt FROM remaining_probe_meta) AS remaining_cnt,
        (SELECT comments_complete FROM overflow_flags) AS comments_complete,
        (SELECT logs_complete FROM overflow_flags) AS logs_complete,
        (SELECT comment_watermark_us FROM overflow_flags) AS comment_watermark_us,
        (SELECT log_watermark_us FROM overflow_flags) AS log_watermark_us,
        (SELECT has_other_priority FROM other_priority_meta) AS has_other_priority,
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
        'inline'::text AS row_kind,
        (SELECT seed_cnt FROM boundary_meta) AS seed_cnt,
        (SELECT max_rank FROM boundary_meta) AS max_rank,
        (SELECT remaining_cnt FROM remaining_probe_meta) AS remaining_cnt,
        true AS comments_complete,
        true AS logs_complete,
        null::bigint AS comment_watermark_us,
        null::bigint AS log_watermark_us,
        false AS has_other_priority,
        e.priority_rank,
        e.id,
        e.updated_at_us,
        (EXTRACT(EPOCH FROM e.canonical_at) * 1000000)::bigint AS canonical_at_us,
        e.canonical_at::text AS canonical_at_iso,
        e.latest_comment_at,
        e.latest_log_at
      FROM inline_probed e
      UNION ALL
      SELECT
        'overflow'::text AS row_kind,
        (SELECT seed_cnt FROM boundary_meta) AS seed_cnt,
        (SELECT max_rank FROM boundary_meta) AS max_rank,
        (SELECT remaining_cnt FROM remaining_probe_meta) AS remaining_cnt,
        (SELECT comments_complete FROM overflow_flags) AS comments_complete,
        (SELECT logs_complete FROM overflow_flags) AS logs_complete,
        (SELECT comment_watermark_us FROM overflow_flags) AS comment_watermark_us,
        (SELECT log_watermark_us FROM overflow_flags) AS log_watermark_us,
        false AS has_other_priority,
        o.priority_rank,
        o.id,
        o.updated_at_us,
        (EXTRACT(EPOCH FROM o.canonical_at) * 1000000)::bigint AS canonical_at_us,
        o.canonical_at::text AS canonical_at_iso,
        o.latest_comment_at,
        o.latest_log_at
      FROM overflow_extra_in_bucket o
      UNION ALL
      SELECT
        'meta'::text AS row_kind,
        0::int AS seed_cnt,
        null::int AS max_rank,
        0::int AS remaining_cnt,
        true AS comments_complete,
        true AS logs_complete,
        null::bigint AS comment_watermark_us,
        null::bigint AS log_watermark_us,
        (SELECT has_other_priority FROM other_priority_meta) AS has_other_priority,
        0::int AS priority_rank,
        ''::text AS id,
        0::bigint AS updated_at_us,
        0::bigint AS canonical_at_us,
        '1970-01-01T00:00:00Z'::text AS canonical_at_iso,
        null::timestamptz AS latest_comment_at,
        null::timestamptz AS latest_log_at
      WHERE (SELECT seed_cnt FROM boundary_meta) = 0
    `),
  );

  const seedRows: PriorityRankedRow[] = [];
  const inlineExtraRows: PriorityRankedRow[] = [];
  const overflowExtraRows: PriorityRankedRow[] = [];
  let hasOtherPriority = false;
  for (const row of rawRows) {
    if (row.has_other_priority) hasOtherPriority = true;
    if (row.row_kind === "meta") continue;
    const ranked: PriorityRankedRow = {
      priorityRank: Number(row.priority_rank),
      ...toRankedRow(row),
    };
    if (row.row_kind === "seed") {
      seedRows.push(ranked);
    } else if (row.row_kind === "inline") {
      inlineExtraRows.push(ranked);
    } else {
      overflowExtraRows.push(ranked);
    }
  }

  if (seedRows.length < pageWindow) {
    seedRows.sort(comparePriorityCandidate);
    const combined: IssueUpdatedCandidate[] = seedRows.map((row) => ({
      id: row.id,
      latestCommentAt: row.latestCommentAt,
      latestLogAt: row.latestLogAt,
    }));
    if (hasOtherPriority) {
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
      for (const row of otherRows) {
        if (seenIds.has(row.id)) continue;
        seenIds.add(row.id);
        combined.push(row);
      }
    }
    return combined.slice(offset, offset + limit);
  }

  const first = rawRows[0]!;
  const maxRank = Number(first.max_rank);
  const remainingCnt = Number(first.remaining_cnt ?? 0);
  const boundaryPriority = STANDARD_PRIORITY_NAMES[maxRank]!;

  const higherRows = seedRows.filter((row) => row.priorityRank < maxRank);
  const boundaryRows = seedRows.filter((row) => row.priorityRank === maxRank);
  const boundaryNeeded = boundaryRows.length;
  const seenIds = new Set(seedRows.map((row) => row.id));

  if (remainingCnt <= NARROW_INLINE_PROBE_LIMIT) {
    for (const row of inlineExtraRows) {
      if (seenIds.has(row.id)) continue;
      seenIds.add(row.id);
      boundaryRows.push(row);
    }
    boundaryRows.sort(compareDescCandidate);
    higherRows.sort(comparePriorityCandidate);
    const finalRows = [...higherRows, ...boundaryRows.slice(0, boundaryNeeded)];
    return finalRows.slice(offset, offset + limit).map((row) => ({
      id: row.id,
      latestCommentAt: row.latestCommentAt,
      latestLogAt: row.latestLogAt,
    }));
  }

  const commentsComplete = Boolean(first.comments_complete);
  const logsComplete = Boolean(first.logs_complete);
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

  const candidatesToVerify = overflowExtraRows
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
            FETCH FIRST ${positiveIntSqlLiteral(boundaryNeeded)} ROWS WITH TIES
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
