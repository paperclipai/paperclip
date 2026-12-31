import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  indexedIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP,
} from "./issue-participation-candidates.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";

export const MAX_ADAPTIVE_RECENT_SLICES = 3;

export type RankedUpdatedRow = {
  id: string;
  parentId: string | null;
  priorityRank: number;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type RawRankedActivityRow = {
  id: string;
  parent_id: string | null;
  priority_rank?: number | string | null;
  updated_at_us: string | bigint;
  canonical_at_us: string | bigint;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

type AdaptiveSliceRow = RawRankedActivityRow & {
  comments_overflow: boolean;
  logs_overflow: boolean;
  next_comment_at_iso: string | null;
  next_comment_id: string | null;
  min_comment_scan_us: string | bigint | null;
  next_log_at_iso: string | null;
  next_log_id: string | null;
  min_log_scan_us: string | bigint | null;
};

type StreamCursor = {
  createdAtIso: string;
  id: string;
};

export function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

export function compareDescUpdated(a: RankedUpdatedRow, b: RankedUpdatedRow): number {
  if (a.canonicalAtUs !== b.canonicalAtUs) return a.canonicalAtUs > b.canonicalAtUs ? -1 : 1;
  if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

export function comparePriorityDescUpdated(a: RankedUpdatedRow, b: RankedUpdatedRow): number {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  return compareDescUpdated(a, b);
}

export function toRankedRow(row: RawRankedActivityRow): RankedUpdatedRow {
  return {
    id: row.id,
    parentId: row.parent_id ?? null,
    priorityRank: Number(row.priority_rank ?? 0),
    updatedAtUs: toBigInt(row.updated_at_us),
    canonicalAtUs: toBigInt(row.canonical_at_us),
    latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
    latestLogAt: parseSqlTimestamp(row.latest_log_at),
  };
}

function mergeRankedRow(existing: RankedUpdatedRow | undefined, incoming: RankedUpdatedRow): RankedUpdatedRow {
  if (!existing) return incoming;
  const latestCommentAt =
    existing.latestCommentAt && incoming.latestCommentAt
      ? existing.latestCommentAt >= incoming.latestCommentAt
        ? existing.latestCommentAt
        : incoming.latestCommentAt
      : (existing.latestCommentAt ?? incoming.latestCommentAt);
  const latestLogAt =
    existing.latestLogAt && incoming.latestLogAt
      ? existing.latestLogAt >= incoming.latestLogAt
        ? existing.latestLogAt
        : incoming.latestLogAt
      : (existing.latestLogAt ?? incoming.latestLogAt);
  const canonicalAtUs =
    existing.canonicalAtUs >= incoming.canonicalAtUs ? existing.canonicalAtUs : incoming.canonicalAtUs;
  return {
    ...existing,
    canonicalAtUs,
    latestCommentAt,
    latestLogAt,
  };
}

export async function queryAdaptiveRecentExtraRows(
  db: Db,
  params: {
    companyId: string;
    participantAgentId: string;
    agentIdsSubquery: SQL;
    baseConditions: SQL[];
    canonicalLogFilter: SQL;
    usePgInputIsValid: boolean;
    tCutoffIso: string;
    seedIds: string[];
    fetchLimit: number;
    priorityFilter?: { priorityOrder: SQL; targetPriorityRank: number };
    scanCap?: number;
    maxSlices?: number;
  },
): Promise<RankedUpdatedRow[]> {
  if (params.fetchLimit <= 0) return [];
  const scanCap = Math.max(1, params.scanCap ?? PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP);
  const maxSlices = Math.max(1, params.maxSlices ?? MAX_ADAPTIVE_RECENT_SLICES);
  const scanProbeLimit = scanCap + 1;
  const indexedLogFilter = indexedIssueActivityLogFilter(params.companyId);
  const validRecentUuid = lowercaseUuidTextCondition(
    sql`recent_log_page.entity_id`,
    params.usePgInputIsValid,
  );
  const priorityPredicate = params.priorityFilter
    ? sql`AND (${params.priorityFilter.priorityOrder}) = ${params.priorityFilter.targetPriorityRank}`
    : sql``;
  const priorityRankSelect = params.priorityFilter
    ? sql`${params.priorityFilter.targetPriorityRank}::int AS priority_rank,`
    : sql`0::int AS priority_rank,`;

  let commentsDone = false;
  let logsDone = false;
  let commentsCursor: StreamCursor | null = null;
  let logsCursor: StreamCursor | null = null;
  let commentsFloorUs: bigint | null = null;
  let logsFloorUs: bigint | null = null;
  let slicesRun = 0;
  const bestByIssueId = new Map<string, RankedUpdatedRow>();

  while ((!commentsDone || !logsDone) && slicesRun < maxSlices) {
    slicesRun += 1;
    const commentCursorFilter: SQL = commentsCursor
      ? sql`AND ${issueComments.createdAt} <= ${commentsCursor.createdAtIso}::timestamptz
            AND (${issueComments.createdAt} < ${commentsCursor.createdAtIso}::timestamptz
              OR ${issueComments.id} < ${commentsCursor.id}::uuid)`
      : sql``;
    const logCursorFilter: SQL = logsCursor
      ? sql`AND ${activityLog.createdAt} <= ${logsCursor.createdAtIso}::timestamptz
            AND (${activityLog.createdAt} < ${logsCursor.createdAtIso}::timestamptz
              OR ${activityLog.id} < ${logsCursor.id}::uuid)`
      : sql``;

    const commentScanCte: SQL = commentsDone
      ? sql`
          SELECT
            NULL::uuid AS row_id,
            NULL::uuid AS id,
            NULL::timestamptz AS created_at
          WHERE FALSE
        `
      : sql`
          SELECT
            ${issueComments.id} AS row_id,
            ${issueComments.issueId} AS id,
            ${issueComments.createdAt} AS created_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${params.companyId}
            AND ${issueComments.createdAt} >= ${params.tCutoffIso}::timestamptz
            ${commentCursorFilter}
          ORDER BY ${issueComments.createdAt} DESC, ${issueComments.id} DESC
          LIMIT ${scanProbeLimit}
        `;

    const logScanCte: SQL = logsDone
      ? sql`
          SELECT
            NULL::uuid AS row_id,
            NULL::text AS entity_id,
            NULL::text AS action,
            NULL::timestamptz AS created_at
          WHERE FALSE
        `
      : sql`
          SELECT
            ${activityLog.id} AS row_id,
            ${activityLog.entityId} AS entity_id,
            ${activityLog.action} AS action,
            ${activityLog.createdAt} AS created_at
          FROM ${activityLog}
          WHERE ${indexedLogFilter}
            AND ${activityLog.createdAt} >= ${params.tCutoffIso}::timestamptz
            ${logCursorFilter}
          ORDER BY ${activityLog.createdAt} DESC, ${activityLog.id} DESC
          LIMIT ${scanProbeLimit}
        `;

    const sliceRows: AdaptiveSliceRow[] = toArray<AdaptiveSliceRow>(
      await db.execute(sql`
        WITH
          recent_comment_scan AS MATERIALIZED (
            ${commentScanCte}
          ),
          recent_log_scan AS MATERIALIZED (
            ${logScanCte}
          ),
          recent_comment_page AS MATERIALIZED (
            SELECT row_id, id, created_at
            FROM recent_comment_scan
            ORDER BY created_at DESC, row_id DESC
            LIMIT ${scanCap}
          ),
          recent_log_page AS MATERIALIZED (
            SELECT row_id, entity_id, action, created_at
            FROM recent_log_scan
            ORDER BY created_at DESC, row_id DESC
            LIMIT ${scanCap}
          ),
          comment_tail AS MATERIALIZED (
            SELECT
              created_at::text AS next_at_iso,
              row_id::text AS next_id,
              (EXTRACT(EPOCH FROM created_at) * 1000000)::bigint AS min_scan_us
            FROM recent_comment_page
            ORDER BY created_at ASC, row_id ASC
            LIMIT 1
          ),
          log_tail AS MATERIALIZED (
            SELECT
              created_at::text AS next_at_iso,
              row_id::text AS next_id,
              (EXTRACT(EPOCH FROM created_at) * 1000000)::bigint AS min_scan_us
            FROM recent_log_page
            ORDER BY created_at ASC, row_id ASC
            LIMIT 1
          ),
          scan_meta AS MATERIALIZED (
            SELECT
              (SELECT count(*) FROM recent_comment_scan) > ${scanCap} AS comments_overflow,
              (SELECT count(*) FROM recent_log_scan) > ${scanCap} AS logs_overflow,
              (SELECT next_at_iso FROM comment_tail) AS next_comment_at_iso,
              (SELECT next_id FROM comment_tail) AS next_comment_id,
              (SELECT min_scan_us FROM comment_tail) AS min_comment_scan_us,
              (SELECT next_at_iso FROM log_tail) AS next_log_at_iso,
              (SELECT next_id FROM log_tail) AS next_log_id,
              (SELECT min_scan_us FROM log_tail) AS min_log_scan_us
          ),
          recent_comment_issues AS MATERIALIZED (
            SELECT
              id,
              MAX(created_at) AS latest_comment_at
            FROM recent_comment_page
            GROUP BY id
          ),
          agent_ids AS MATERIALIZED (
            ${params.agentIdsSubquery}
          ),
          recent_log_uuids AS MATERIALIZED (
            SELECT
              matched.id,
              MAX(matched.created_at) AS latest_log_at
            FROM (
              SELECT
                valid_logs.row_id,
                valid_logs.id,
                valid_logs.action,
                valid_logs.created_at
              FROM (
                SELECT
                  recent_log_page.row_id,
                  CASE
                    WHEN ${validRecentUuid}
                    THEN recent_log_page.entity_id::uuid
                  END AS id,
                  recent_log_page.action,
                  recent_log_page.created_at
                FROM recent_log_page
                WHERE ${validRecentUuid}
              ) valid_logs
              INNER JOIN agent_ids a ON a.id = valid_logs.id
              OFFSET 0
            ) matched
            WHERE CASE
              WHEN matched.action = 'issue.recovery_action_resolved' THEN EXISTS (
                SELECT 1
                FROM ${activityLog}
                WHERE ${activityLog.id} = matched.row_id
                  AND ${params.canonicalLogFilter}
              )
              ELSE true
            END
            GROUP BY matched.id
          ),
          matched_recent AS MATERIALIZED (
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
            INNER JOIN agent_ids a ON a.id = COALESCE(rc.id, rl.id)
            WHERE NOT (COALESCE(rc.id, rl.id) = ANY(${sql.param(params.seedIds)}::uuid[]))
            ORDER BY activity_at DESC
          ),
          matched_rows AS MATERIALIZED (
            SELECT
              matched.id::text AS id,
              matched.parent_id::text AS parent_id,
              ${priorityRankSelect}
              (EXTRACT(EPOCH FROM matched.updated_at) * 1000000)::bigint AS updated_at_us,
              (EXTRACT(EPOCH FROM GREATEST(matched.updated_at, mr.activity_at)) * 1000000)::bigint AS canonical_at_us,
              mr.latest_comment_at,
              mr.latest_log_at,
              mr.activity_at
            FROM matched_recent mr
            CROSS JOIN LATERAL (
              SELECT ${issues.id} AS id, ${issues.parentId} AS parent_id, ${issues.updatedAt} AS updated_at
              FROM ${issues}
              WHERE ${issues.id} = mr.id
                AND ${and(...params.baseConditions)}
                ${priorityPredicate}
              LIMIT 1
            ) matched
            ORDER BY mr.activity_at DESC
            FETCH FIRST ${params.fetchLimit} ROWS WITH TIES
          )
        SELECT
          m.comments_overflow,
          m.logs_overflow,
          m.next_comment_at_iso,
          m.next_comment_id,
          m.min_comment_scan_us,
          m.next_log_at_iso,
          m.next_log_id,
          m.min_log_scan_us,
          r.id,
          r.parent_id,
          r.priority_rank,
          r.updated_at_us,
          r.canonical_at_us,
          r.latest_comment_at,
          r.latest_log_at
        FROM scan_meta m
        LEFT JOIN matched_rows r ON TRUE
        ORDER BY r.activity_at DESC NULLS LAST
      `),
    );

    const meta = sliceRows[0];
    for (const row of sliceRows) {
      if (row.id === null) continue;
      const ranked = toRankedRow(row);
      bestByIssueId.set(ranked.id, mergeRankedRow(bestByIssueId.get(ranked.id), ranked));
    }

    if (!meta) break;

    if (!commentsDone) {
      if (meta.comments_overflow && meta.next_comment_at_iso && meta.next_comment_id) {
        commentsCursor = { createdAtIso: meta.next_comment_at_iso, id: meta.next_comment_id };
        commentsFloorUs = meta.min_comment_scan_us !== null ? toBigInt(meta.min_comment_scan_us) : null;
      } else {
        commentsDone = true;
        commentsFloorUs = null;
      }
    }

    if (!logsDone) {
      if (meta.logs_overflow && meta.next_log_at_iso && meta.next_log_id) {
        logsCursor = { createdAtIso: meta.next_log_at_iso, id: meta.next_log_id };
        logsFloorUs = meta.min_log_scan_us !== null ? toBigInt(meta.min_log_scan_us) : null;
      } else {
        logsDone = true;
        logsFloorUs = null;
      }
    }

    if (commentsDone && logsDone) break;

    let activeFloorUs: bigint | null = null;
    if (!commentsDone && commentsFloorUs !== null) {
      activeFloorUs = commentsFloorUs;
    }
    if (!logsDone && logsFloorUs !== null) {
      activeFloorUs = activeFloorUs === null || logsFloorUs > activeFloorUs ? logsFloorUs : activeFloorUs;
    }
    if (activeFloorUs !== null && bestByIssueId.size >= params.fetchLimit) {
      const sorted = Array.from(bestByIssueId.values()).sort(compareDescUpdated);
      if (sorted[params.fetchLimit - 1]!.canonicalAtUs > activeFloorUs) {
        commentsDone = true;
        logsDone = true;
        break;
      }
    }
  }

  if (!commentsDone || !logsDone) {
    const remainingCommentsCte: SQL =
      !commentsDone && commentsCursor
        ? sql`
            SELECT
              ${issueComments.issueId} AS id,
              MAX(${issueComments.createdAt}) AS latest_comment_at
            FROM ${issueComments}
            WHERE ${issueComments.companyId} = ${params.companyId}
              AND ${issueComments.issueId} = ANY(ARRAY(SELECT id FROM candidate_issues))
              AND ${issueComments.createdAt} >= ${params.tCutoffIso}::timestamptz
              AND ${issueComments.createdAt} <= ${commentsCursor.createdAtIso}::timestamptz
              AND (${issueComments.createdAt} < ${commentsCursor.createdAtIso}::timestamptz
                OR ${issueComments.id} < ${commentsCursor.id}::uuid)
            GROUP BY ${issueComments.issueId}
          `
        : sql`
            SELECT NULL::uuid AS id, NULL::timestamptz AS latest_comment_at WHERE FALSE
          `;
    const remainingLogsCte: SQL =
      !logsDone && logsCursor
        ? sql`
            SELECT
              ${activityLog.entityId} AS entity_id,
              MAX(${activityLog.createdAt}) AS latest_log_at
            FROM ${activityLog}
            WHERE ${params.canonicalLogFilter}
              AND ${activityLog.entityId} = ANY(ARRAY(SELECT id::text FROM candidate_issues))
              AND ${activityLog.createdAt} >= ${params.tCutoffIso}::timestamptz
              AND ${activityLog.createdAt} <= ${logsCursor.createdAtIso}::timestamptz
              AND (${activityLog.createdAt} < ${logsCursor.createdAtIso}::timestamptz
                OR ${activityLog.id} < ${logsCursor.id}::uuid)
            GROUP BY ${activityLog.entityId}
          `
        : sql`
            SELECT NULL::text AS entity_id, NULL::timestamptz AS latest_log_at WHERE FALSE
          `;

    const fallbackRows: RawRankedActivityRow[] = toArray<RawRankedActivityRow>(
      await db.execute(sql`
        WITH
          agent_ids AS MATERIALIZED (
            ${params.agentIdsSubquery}
          ),
          candidate_issues AS MATERIALIZED (
            SELECT
              ${issues.id} AS id,
              ${issues.parentId} AS parent_id,
              ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM agent_ids WHERE id IS NOT NULL))
              AND NOT (${issues.id} = ANY(${sql.param(params.seedIds)}::uuid[]))
              AND ${and(...params.baseConditions)}
              ${priorityPredicate}
          ),
          remaining_comments AS MATERIALIZED (
            ${remainingCommentsCte}
          ),
          remaining_logs AS MATERIALIZED (
            ${remainingLogsCte}
          )
        SELECT
          c.id::text AS id,
          c.parent_id::text AS parent_id,
          ${priorityRankSelect}
          (EXTRACT(EPOCH FROM c.updated_at) * 1000000)::bigint AS updated_at_us,
          (EXTRACT(EPOCH FROM GREATEST(
            c.updated_at,
            COALESCE(rc.latest_comment_at, to_timestamp(0)),
            COALESCE(rl.latest_log_at, to_timestamp(0))
          )) * 1000000)::bigint AS canonical_at_us,
          rc.latest_comment_at,
          rl.latest_log_at
        FROM candidate_issues c
        LEFT JOIN remaining_comments rc ON rc.id = c.id
        LEFT JOIN remaining_logs rl ON rl.entity_id = c.id::text
        WHERE rc.latest_comment_at IS NOT NULL OR rl.latest_log_at IS NOT NULL
        ORDER BY GREATEST(
          c.updated_at,
          COALESCE(rc.latest_comment_at, to_timestamp(0)),
          COALESCE(rl.latest_log_at, to_timestamp(0))
        ) DESC, c.updated_at DESC, c.id DESC
        FETCH FIRST ${params.fetchLimit} ROWS WITH TIES
      `),
    );
    for (const row of fallbackRows) {
      const ranked = toRankedRow(row);
      bestByIssueId.set(ranked.id, mergeRankedRow(bestByIssueId.get(ranked.id), ranked));
    }
  }

  return Array.from(bestByIssueId.values());
}
