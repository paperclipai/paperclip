import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  buildBoundedRecentCutoffCtes,
  buildParticipationOrderSpec,
  canonicalIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD,
  PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING,
  PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP,
  supportsPgInputIsValid,
  type ParticipationSortDir,
  type ParticipationSortField,
} from "./issue-participation-candidates.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";

export type AgentParticipationCandidateLastActivity = {
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type AgentParticipationCandidateSelection = {
  ids: string[];
  parentIdByIssueId: Map<string, string | null>;
  lastActivityByIssueId: Map<string, AgentParticipationCandidateLastActivity> | null;
};

type RankedUpdatedRow = {
  id: string;
  parentId: string | null;
  priorityRank: number;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

function compareDescUpdated(a: RankedUpdatedRow, b: RankedUpdatedRow): number {
  if (a.canonicalAtUs !== b.canonicalAtUs) return a.canonicalAtUs > b.canonicalAtUs ? -1 : 1;
  if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

function comparePriorityDescUpdated(a: RankedUpdatedRow, b: RankedUpdatedRow): number {
  if (a.priorityRank !== b.priorityRank) return a.priorityRank - b.priorityRank;
  return compareDescUpdated(a, b);
}

function buildAdaptiveRemainingProbedCtes(
  companyId: string,
  canonicalLogFilter: SQL,
  options?: { includePriorityRank?: boolean },
): SQL {
  const prioritySelect = options?.includePriorityRank ? sql`e.priority_rank,` : sql``;
  const adaptiveGate = sql`((SELECT cnt FROM remaining_stats) <= ${PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD} OR (SELECT t_cutoff FROM cutoff) IS NULL)`;
  return sql`
    ${buildBoundedRecentCutoffCtes(companyId, canonicalLogFilter, {
      scanCap: PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP,
    })},
    remaining_probed AS (
      SELECT
        e.id,
        e.parent_id,
        e.updated_at,
        ${prioritySelect}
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
      LEFT JOIN recent_logs_agg rl
        ON (SELECT use_recent_logs FROM recent_cutoff_flags)
        AND rl.entity_id = e.id::text
      ${buildLatestActivityLaterals(companyId, canonicalLogFilter, {
        commentGateSql: sql`${adaptiveGate} AND NOT (SELECT use_recent_comments FROM recent_cutoff_flags)`,
        logGateSql: sql`${adaptiveGate} AND NOT (SELECT use_recent_logs FROM recent_cutoff_flags)`,
        minCreatedAtSql: sql`COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)`,
      })}
      WHERE ${adaptiveGate}
        AND (
          (SELECT t_cutoff FROM cutoff) IS NULL
          OR GREATEST(e.updated_at, to_timestamp(0)) >= (SELECT t_cutoff FROM cutoff)
          OR rc.latest_comment_at IS NOT NULL
          OR lc.latest_comment_at IS NOT NULL
          OR rl.latest_log_at IS NOT NULL
          OR ll.latest_log_at IS NOT NULL
        )
    )
  `;
}

type RawRankedActivityRow = {
  id: string;
  parent_id: string | null;
  priority_rank?: number | string | null;
  updated_at_us: string | bigint;
  canonical_at_us: string | bigint;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

function toRankedRow(row: RawRankedActivityRow): RankedUpdatedRow {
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

async function queryAdaptiveRecentExtraRows(
  db: Db,
  params: {
    companyId: string;
    participantAgentId: string;
    baseConditions: SQL[];
    canonicalLogFilter: SQL;
    usePgInputIsValid: boolean;
    tCutoffIso: string;
    seedIds: string[];
    fetchLimit: number;
    priorityFilter?: { priorityOrder: SQL; targetPriorityRank: number };
  },
): Promise<RankedUpdatedRow[]> {
  if (params.fetchLimit <= 0) return [];
  const scanCap = PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP;
  const scanProbeLimit = scanCap + 1;
  const validRecentUuid = lowercaseUuidTextCondition(
    sql`recent_log_issues.entity_id`,
    params.usePgInputIsValid,
  );
  const priorityPredicate = params.priorityFilter
    ? sql`AND (${params.priorityFilter.priorityOrder}) = ${params.priorityFilter.targetPriorityRank}`
    : sql``;
  const priorityRankSelect = params.priorityFilter
    ? sql`${params.priorityFilter.targetPriorityRank}::int AS priority_rank,`
    : sql`0::int AS priority_rank,`;
  const boundedRows = toArray<
    RawRankedActivityRow & {
      comments_overflow: boolean;
      logs_overflow: boolean;
      min_comment_scan_us: string | bigint | null;
      min_log_scan_us: string | bigint | null;
    }
  >(
    await db.execute(sql`
      WITH
        recent_comment_scan AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS id,
            ${issueComments.createdAt} AS created_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${params.companyId}
            AND ${issueComments.createdAt} >= ${params.tCutoffIso}::timestamptz
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT ${scanProbeLimit}
        ),
        recent_log_scan AS MATERIALIZED (
          SELECT
            ${activityLog.entityId} AS entity_id,
            ${activityLog.createdAt} AS created_at
          FROM ${activityLog}
          WHERE ${params.canonicalLogFilter}
            AND ${activityLog.createdAt} >= ${params.tCutoffIso}::timestamptz
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT ${scanProbeLimit}
        ),
        scan_meta AS MATERIALIZED (
          SELECT
            (SELECT count(*) FROM recent_comment_scan) > ${scanCap} AS comments_overflow,
            (SELECT count(*) FROM recent_log_scan) > ${scanCap} AS logs_overflow,
            (SELECT (EXTRACT(EPOCH FROM min(created_at)) * 1000000)::bigint FROM recent_comment_scan) AS min_comment_scan_us,
            (SELECT (EXTRACT(EPOCH FROM min(created_at)) * 1000000)::bigint FROM recent_log_scan) AS min_log_scan_us
        ),
        recent_comment_issues AS MATERIALIZED (
          SELECT
            id,
            MAX(created_at) AS latest_comment_at
          FROM recent_comment_scan
          GROUP BY id
        ),
        recent_log_issues AS MATERIALIZED (
          SELECT
            entity_id,
            MAX(created_at) AS latest_log_at
          FROM recent_log_scan
          GROUP BY entity_id
        ),
        recent_log_uuids AS MATERIALIZED (
          SELECT
            CASE
              WHEN ${validRecentUuid}
              THEN entity_id::uuid
            END AS id,
            latest_log_at
          FROM recent_log_issues
          WHERE ${validRecentUuid}
        ),
        agent_ids AS MATERIALIZED (
          ${agentParticipationIssueIdsSubquery(params.companyId, params.participantAgentId, params.usePgInputIsValid)}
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
        m.min_comment_scan_us,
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

  const meta = boundedRows[0];
  const validRows = boundedRows.filter((row) => row.id !== null).map(toRankedRow);
  if (!meta || (!meta.comments_overflow && !meta.logs_overflow)) {
    return validRows;
  }

  let overflowFloorUs: bigint | null = null;
  if (meta.comments_overflow && meta.min_comment_scan_us !== null) {
    overflowFloorUs = toBigInt(meta.min_comment_scan_us);
  }
  if (meta.logs_overflow && meta.min_log_scan_us !== null) {
    const logFloor = toBigInt(meta.min_log_scan_us);
    overflowFloorUs = overflowFloorUs === null || logFloor > overflowFloorUs ? logFloor : overflowFloorUs;
  }
  if (
    overflowFloorUs !== null &&
    validRows.length >= params.fetchLimit &&
    validRows[params.fetchLimit - 1]!.canonicalAtUs > overflowFloorUs
  ) {
    return validRows;
  }

  const fallbackRows = toArray<RawRankedActivityRow>(
    await db.execute(sql`
      WITH
        agent_ids AS MATERIALIZED (
          ${agentParticipationIssueIdsSubquery(params.companyId, params.participantAgentId, params.usePgInputIsValid)}
        ),
        remaining_eligible AS MATERIALIZED (
          SELECT
            ${issues.id} AS id,
            ${issues.parentId} AS parent_id,
            ${issues.updatedAt} AS updated_at
          FROM ${issues}
          WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM agent_ids WHERE id IS NOT NULL))
            AND NOT (${issues.id} = ANY(${sql.param(params.seedIds)}::uuid[]))
            AND ${and(...params.baseConditions)}
            ${priorityPredicate}
        )
      SELECT
        e.id::text AS id,
        e.parent_id::text AS parent_id,
        ${priorityRankSelect}
        (EXTRACT(EPOCH FROM e.updated_at) * 1000000)::bigint AS updated_at_us,
        (EXTRACT(EPOCH FROM GREATEST(
          e.updated_at,
          COALESCE(lc.latest_comment_at, to_timestamp(0)),
          COALESCE(ll.latest_log_at, to_timestamp(0))
        )) * 1000000)::bigint AS canonical_at_us,
        lc.latest_comment_at,
        ll.latest_log_at
      FROM remaining_eligible e
      ${buildLatestActivityLaterals(params.companyId, params.canonicalLogFilter, {
        minCreatedAtSql: sql`${params.tCutoffIso}::timestamptz`,
      })}
      WHERE lc.latest_comment_at IS NOT NULL OR ll.latest_log_at IS NOT NULL
      ORDER BY GREATEST(
        e.updated_at,
        COALESCE(lc.latest_comment_at, to_timestamp(0)),
        COALESCE(ll.latest_log_at, to_timestamp(0))
      ) DESC, e.updated_at DESC, e.id DESC
      FETCH FIRST ${params.fetchLimit} ROWS WITH TIES
    `),
  );
  return fallbackRows.map(toRankedRow);
}

export function agentParticipationIssueIdsSubquery(
  companyId: string,
  agentId: string,
  usePgInputIsValid = false,
): SQL {
  const validUuid = lowercaseUuidTextCondition(sql`_pa_al.entity_id`, usePgInputIsValid);
  return sql`
    SELECT _pa_i.id
    FROM ${issues} _pa_i
    WHERE _pa_i.company_id = ${companyId}
      AND _pa_i.assignee_agent_id = ${agentId}
    UNION
    SELECT _pa_i.id
    FROM ${issues} _pa_i
    WHERE _pa_i.company_id = ${companyId}
      AND _pa_i.created_by_agent_id = ${agentId}
      AND _pa_i.created_by_agent_id IS NOT NULL
    UNION
    SELECT DISTINCT _pa_ic.issue_id
    FROM ${issueComments} _pa_ic
    WHERE _pa_ic.company_id = ${companyId}
      AND _pa_ic.author_agent_id = ${agentId}
      AND _pa_ic.author_agent_id IS NOT NULL
    UNION
    SELECT CASE
      WHEN ${validUuid}
      THEN _pa_al.entity_id::uuid
    END
    FROM (
      SELECT DISTINCT entity_id
      FROM ${activityLog}
      WHERE company_id = ${companyId}
        AND entity_type = 'issue'
        AND agent_id = ${agentId}
        AND agent_id IS NOT NULL
    ) _pa_al
    WHERE ${validUuid}
  `;
}

function buildAgentParticipantCtes(
  companyId: string,
  agentId: string,
  baseConditions: SQL[],
  priorityOrder: SQL,
  usePgInputIsValid: boolean,
): SQL {
  return sql`
    agent_participant_ids AS MATERIALIZED (
      ${agentParticipationIssueIdsSubquery(companyId, agentId, usePgInputIsValid)}
    ),
    eligible AS MATERIALIZED (
      SELECT
        ${issues.id} AS id,
        ${issues.parentId} AS parent_id,
        ${issues.createdAt} AS created_at,
        ${issues.updatedAt} AS updated_at,
        ${priorityOrder} AS priority_rank
      FROM ${issues}
      WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM agent_participant_ids WHERE id IS NOT NULL))
        AND ${and(...baseConditions)}
    )
  `;
}

function buildLatestActivityLaterals(
  companyId: string,
  canonicalLogFilter: SQL,
  options?: {
    minCreatedAtSql?: SQL;
    afterUpdatedAt?: boolean;
    commentGateSql?: SQL;
    logGateSql?: SQL;
  },
): SQL {
  const minCreatedAt = options?.minCreatedAtSql;
  const afterUpdatedAt = options?.afterUpdatedAt === true;
  const commentGate = options?.commentGateSql;
  const logGate = options?.logGateSql;
  return sql`
    LEFT JOIN LATERAL (
      SELECT ${issueComments.createdAt} AS latest_comment_at
      FROM ${issueComments}
      WHERE ${commentGate ? sql`${commentGate} AND` : sql``}
        ${issueComments.companyId} = ${companyId}
        AND ${issueComments.issueId} = e.id
        ${afterUpdatedAt ? sql`AND ${issueComments.createdAt} > e.updated_at` : sql``}
        ${minCreatedAt ? sql`AND ${issueComments.createdAt} >= ${minCreatedAt}` : sql``}
      ORDER BY ${issueComments.createdAt} DESC
      LIMIT 1
    ) lc ON TRUE
    LEFT JOIN LATERAL (
      SELECT ${activityLog.createdAt} AS latest_log_at
      FROM ${activityLog}
      WHERE ${logGate ? sql`${logGate} AND` : sql``}
        ${canonicalLogFilter}
        AND ${activityLog.entityId} = e.id::text
        ${afterUpdatedAt ? sql`AND ${activityLog.createdAt} > e.updated_at` : sql``}
        ${minCreatedAt ? sql`AND ${activityLog.createdAt} >= ${minCreatedAt}` : sql``}
      ORDER BY ${activityLog.createdAt} DESC
      LIMIT 1
    ) ll ON TRUE
  `;
}

function buildSeedTopSelect(
  companyId: string,
  canonicalLogFilter: SQL,
  sourceCte: SQL,
  seedLimit: SQL,
): SQL {
  return sql`
    SELECT
      e.id,
      e.parent_id,
      e.updated_at,
      e.priority_rank,
      lc.latest_comment_at,
      ll.latest_log_at,
      GREATEST(
        e.updated_at,
        COALESCE(lc.latest_comment_at, to_timestamp(0)),
        COALESCE(ll.latest_log_at, to_timestamp(0))
      ) AS canonical_at
    FROM (
      SELECT id, parent_id, updated_at, priority_rank
      FROM ${sourceCte}
      ORDER BY updated_at DESC, id DESC
      LIMIT ${seedLimit}
    ) e
    ${buildLatestActivityLaterals(companyId, canonicalLogFilter)}
  `;
}

function mapSelectionWithActivity(
  rows: Array<{
    id: string;
    parent_id: string | null;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>,
): AgentParticipationCandidateSelection {
  return {
    ids: rows.map((row) => row.id),
    parentIdByIssueId: new Map(rows.map((row) => [row.id, row.parent_id ?? null])),
    lastActivityByIssueId: new Map(
      rows.map((row) => [
        row.id,
        {
          latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
          latestLogAt: parseSqlTimestamp(row.latest_log_at),
        },
      ]),
    ),
  };
}

export async function selectAgentParticipationCandidates(
  db: Db,
  params: {
    companyId: string;
    participantAgentId: string;
    baseConditions: SQL[];
    priorityOrder: SQL;
    sortField?: ParticipationSortField;
    sortDir?: ParticipationSortDir;
    limit?: number;
    offset: number;
  },
): Promise<AgentParticipationCandidateSelection> {
  const {
    companyId,
    participantAgentId,
    baseConditions,
    priorityOrder,
    sortField,
    sortDir,
    limit,
    offset,
  } = params;
  const usePgInputIsValid = await supportsPgInputIsValid(db);
  const orderSpec = buildParticipationOrderSpec(sortField, sortDir);
  const limitOffsetClause = sql`${limit !== undefined ? sql`LIMIT ${limit}` : sql``} ${offset > 0 ? sql`OFFSET ${offset}` : sql``}`;
  const baseCtes = buildAgentParticipantCtes(
    companyId,
    participantAgentId,
    baseConditions,
    priorityOrder,
    usePgInputIsValid,
  );
  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);

  if (!orderSpec.needsCanonicalActivity) {
    const rows = toArray<{ id: string; parent_id: string | null }>(
      await db.execute(sql`
        WITH ${baseCtes}
        SELECT e.id::text AS id, e.parent_id::text AS parent_id
        FROM eligible e
        ORDER BY ${orderSpec.rankedOrderBy}
        ${limitOffsetClause}
      `),
    );
    return {
      ids: rows.map((row) => row.id),
      parentIdByIssueId: new Map(rows.map((row) => [row.id, row.parent_id ?? null])),
      lastActivityByIssueId: null,
    };
  }

  if (sortField === "updated" && sortDir !== "asc" && limit !== undefined) {
    const pageWindow = offset + limit;
    const rows = toArray<{
      remaining_cnt: number | string;
      t_cutoff_iso: string | null;
      id: string;
      parent_id: string | null;
      updated_at_us: string | bigint;
      canonical_at_us: string | bigint;
      latest_comment_at: Date | string | null;
      latest_log_at: Date | string | null;
    }>(
      await db.execute(sql`
        WITH
          ${baseCtes},
          seed_top AS MATERIALIZED (
            ${buildSeedTopSelect(companyId, canonicalLogFilter, sql`eligible`, sql`${pageWindow}`)}
          ),
          cutoff AS MATERIALIZED (
            SELECT CASE
              WHEN s.cnt >= ${pageWindow} AND s.min_at > to_timestamp(0)
              THEN s.min_at
              ELSE NULL
            END AS t_cutoff
            FROM (
              SELECT count(*)::int AS cnt, min(canonical_at) AS min_at
              FROM seed_top
            ) s
          ),
          remaining_eligible AS MATERIALIZED (
            SELECT e.id, e.parent_id, e.updated_at
            FROM eligible e
            WHERE e.id NOT IN (SELECT s.id FROM seed_top s WHERE s.id IS NOT NULL)
          ),
          ${buildAdaptiveRemainingProbedCtes(companyId, canonicalLogFilter)},
          combined AS (
            SELECT id, parent_id, updated_at, canonical_at, latest_comment_at, latest_log_at
            FROM seed_top
            UNION ALL
            SELECT id, parent_id, updated_at, canonical_at, latest_comment_at, latest_log_at
            FROM remaining_probed
          )
        SELECT
          (SELECT cnt FROM remaining_stats) AS remaining_cnt,
          (SELECT t_cutoff::text FROM cutoff) AS t_cutoff_iso,
          c.id::text AS id,
          c.parent_id::text AS parent_id,
          (EXTRACT(EPOCH FROM c.updated_at) * 1000000)::bigint AS updated_at_us,
          (EXTRACT(EPOCH FROM c.canonical_at) * 1000000)::bigint AS canonical_at_us,
          c.latest_comment_at,
          c.latest_log_at
        FROM combined c
        ORDER BY c.canonical_at DESC, c.updated_at DESC, c.id DESC
        ${limitOffsetClause}
      `),
    );

    if (rows.length === 0) {
      return {
        ids: [],
        parentIdByIssueId: new Map(),
        lastActivityByIssueId: new Map(),
      };
    }

    const remainingCnt = Number(rows[0]!.remaining_cnt ?? 0);
    const tCutoffIso = rows[0]!.t_cutoff_iso;

    if (remainingCnt > PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD && tCutoffIso) {
      const seedRows: RankedUpdatedRow[] =
        offset === 0
          ? rows.map(toRankedRow)
          : toArray<RawRankedActivityRow>(
              await db.execute(sql`
                WITH
                  ${baseCtes},
                  seed_top AS (
                    ${buildSeedTopSelect(companyId, canonicalLogFilter, sql`eligible`, sql`${pageWindow}`)}
                  )
                SELECT
                  id::text AS id,
                  parent_id::text AS parent_id,
                  (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint AS updated_at_us,
                  (EXTRACT(EPOCH FROM canonical_at) * 1000000)::bigint AS canonical_at_us,
                  latest_comment_at,
                  latest_log_at
                FROM seed_top
              `),
            ).map(toRankedRow);

      const extraRows = await queryAdaptiveRecentExtraRows(db, {
        companyId,
        participantAgentId,
        baseConditions,
        canonicalLogFilter,
        usePgInputIsValid,
        tCutoffIso,
        seedIds: seedRows.map((row) => row.id),
        fetchLimit: pageWindow,
      });

      for (const row of extraRows) {
        seedRows.push(row);
      }
      seedRows.sort(compareDescUpdated);
      const page = seedRows.slice(offset, offset + limit);
      return {
        ids: page.map((row) => row.id),
        parentIdByIssueId: new Map(page.map((row) => [row.id, row.parentId])),
        lastActivityByIssueId: new Map(
          page.map((row) => [
            row.id,
            { latestCommentAt: row.latestCommentAt, latestLogAt: row.latestLogAt },
          ]),
        ),
      };
    }

    return mapSelectionWithActivity(rows);
  }

  if (sortField === undefined && limit !== undefined) {
    const pageWindow = offset + limit;
    const rows = toArray<
      RawRankedActivityRow & {
        remaining_cnt: number | string;
        t_cutoff_iso: string | null;
        max_priority_rank: number | string;
        higher_cnt: number | string;
      }
    >(
      await db.execute(sql`
        WITH
          ${baseCtes},
          priority_cutoff AS MATERIALIZED (
            SELECT COALESCE(
              (SELECT priority_rank FROM (
                SELECT priority_rank, row_number() OVER (ORDER BY priority_rank ASC) AS rn
                FROM eligible
              ) rp WHERE rn = ${pageWindow}),
              4
            ) AS max_priority_rank
          ),
          higher_buckets AS MATERIALIZED (
            SELECT
              e.id,
              e.parent_id,
              e.updated_at,
              e.priority_rank,
              lc.latest_comment_at,
              ll.latest_log_at,
              GREATEST(
                e.updated_at,
                COALESCE(lc.latest_comment_at, to_timestamp(0)),
                COALESCE(ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM eligible e
            ${buildLatestActivityLaterals(companyId, canonicalLogFilter)}
            WHERE e.priority_rank < (SELECT max_priority_rank FROM priority_cutoff)
          ),
          higher_stats AS MATERIALIZED (
            SELECT count(*)::int AS cnt FROM higher_buckets
          ),
          boundary_bucket AS MATERIALIZED (
            SELECT e.id, e.parent_id, e.updated_at, e.priority_rank
            FROM eligible e
            WHERE e.priority_rank = (SELECT max_priority_rank FROM priority_cutoff)
          ),
          boundary_seed AS MATERIALIZED (
            ${buildSeedTopSelect(
              companyId,
              canonicalLogFilter,
              sql`boundary_bucket`,
              sql`GREATEST(${pageWindow} - (SELECT cnt FROM higher_stats), 0)`,
            )}
          ),
          cutoff AS MATERIALIZED (
            SELECT CASE
              WHEN s.cnt >= GREATEST(${pageWindow} - (SELECT cnt FROM higher_stats), 0)
                AND s.min_at > to_timestamp(0)
              THEN s.min_at
              ELSE NULL
            END AS t_cutoff
            FROM (
              SELECT count(*)::int AS cnt, min(canonical_at) AS min_at
              FROM boundary_seed
            ) s
          ),
          remaining_eligible AS MATERIALIZED (
            SELECT e.id, e.parent_id, e.updated_at, e.priority_rank
            FROM boundary_bucket e
            WHERE e.id NOT IN (SELECT s.id FROM boundary_seed s WHERE s.id IS NOT NULL)
          ),
          ${buildAdaptiveRemainingProbedCtes(companyId, canonicalLogFilter, {
            includePriorityRank: true,
          })},
          combined AS (
            SELECT id, parent_id, updated_at, priority_rank, canonical_at, latest_comment_at, latest_log_at
            FROM higher_buckets
            UNION ALL
            SELECT id, parent_id, updated_at, priority_rank, canonical_at, latest_comment_at, latest_log_at
            FROM boundary_seed
            UNION ALL
            SELECT id, parent_id, updated_at, priority_rank, canonical_at, latest_comment_at, latest_log_at
            FROM remaining_probed
          )
        SELECT
          (SELECT cnt FROM remaining_stats) AS remaining_cnt,
          (SELECT t_cutoff::text FROM cutoff) AS t_cutoff_iso,
          (SELECT max_priority_rank FROM priority_cutoff) AS max_priority_rank,
          (SELECT cnt FROM higher_stats) AS higher_cnt,
          c.id::text AS id,
          c.parent_id::text AS parent_id,
          c.priority_rank,
          (EXTRACT(EPOCH FROM c.updated_at) * 1000000)::bigint AS updated_at_us,
          (EXTRACT(EPOCH FROM c.canonical_at) * 1000000)::bigint AS canonical_at_us,
          c.latest_comment_at,
          c.latest_log_at
        FROM combined c
        ORDER BY c.priority_rank ASC, c.canonical_at DESC, c.updated_at DESC, c.id DESC
        ${limitOffsetClause}
      `),
    );

    if (rows.length === 0) {
      return {
        ids: [],
        parentIdByIssueId: new Map(),
        lastActivityByIssueId: new Map(),
      };
    }

    const remainingCnt = Number(rows[0]!.remaining_cnt ?? 0);
    const tCutoffIso = rows[0]!.t_cutoff_iso;
    const maxPriorityRank = Number(rows[0]!.max_priority_rank ?? 4);
    const higherCnt = Number(rows[0]!.higher_cnt ?? 0);

    if (remainingCnt > PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD && tCutoffIso) {
      const seedRows: RankedUpdatedRow[] =
        offset === 0
          ? rows.map(toRankedRow)
          : toArray<RawRankedActivityRow>(
              await db.execute(sql`
                WITH
                  ${baseCtes},
                  higher_buckets AS MATERIALIZED (
                    SELECT
                      e.id,
                      e.parent_id,
                      e.updated_at,
                      e.priority_rank,
                      lc.latest_comment_at,
                      ll.latest_log_at,
                      GREATEST(
                        e.updated_at,
                        COALESCE(lc.latest_comment_at, to_timestamp(0)),
                        COALESCE(ll.latest_log_at, to_timestamp(0))
                      ) AS canonical_at
                    FROM eligible e
                    ${buildLatestActivityLaterals(companyId, canonicalLogFilter)}
                    WHERE e.priority_rank < ${maxPriorityRank}
                  ),
                  boundary_bucket AS MATERIALIZED (
                    SELECT e.id, e.parent_id, e.updated_at, e.priority_rank
                    FROM eligible e
                    WHERE e.priority_rank = ${maxPriorityRank}
                  ),
                  boundary_seed AS (
                    ${buildSeedTopSelect(
                      companyId,
                      canonicalLogFilter,
                      sql`boundary_bucket`,
                      sql`${Math.max(pageWindow - higherCnt, 0)}`,
                    )}
                  )
                SELECT
                  id::text AS id,
                  parent_id::text AS parent_id,
                  priority_rank,
                  (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint AS updated_at_us,
                  (EXTRACT(EPOCH FROM canonical_at) * 1000000)::bigint AS canonical_at_us,
                  latest_comment_at,
                  latest_log_at
                FROM higher_buckets
                UNION ALL
                SELECT
                  id::text AS id,
                  parent_id::text AS parent_id,
                  priority_rank,
                  (EXTRACT(EPOCH FROM updated_at) * 1000000)::bigint AS updated_at_us,
                  (EXTRACT(EPOCH FROM canonical_at) * 1000000)::bigint AS canonical_at_us,
                  latest_comment_at,
                  latest_log_at
                FROM boundary_seed
              `),
            ).map(toRankedRow);

      const extraRows = await queryAdaptiveRecentExtraRows(db, {
        companyId,
        participantAgentId,
        baseConditions,
        canonicalLogFilter,
        usePgInputIsValid,
        tCutoffIso,
        seedIds: seedRows.map((row) => row.id),
        fetchLimit: Math.max(pageWindow - higherCnt, 0),
        priorityFilter: { priorityOrder, targetPriorityRank: maxPriorityRank },
      });

      for (const row of extraRows) {
        seedRows.push(row);
      }
      seedRows.sort(comparePriorityDescUpdated);
      const page = seedRows.slice(offset, offset + limit);
      return {
        ids: page.map((row) => row.id),
        parentIdByIssueId: new Map(page.map((row) => [row.id, row.parentId])),
        lastActivityByIssueId: new Map(
          page.map((row) => [
            row.id,
            { latestCommentAt: row.latestCommentAt, latestLogAt: row.latestLogAt },
          ]),
        ),
      };
    }

    return mapSelectionWithActivity(rows);
  }

  const rows = toArray<{
    id: string;
    parent_id: string | null;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>(
    await db.execute(sql`
      WITH
        ${baseCtes},
        eligible_stats AS MATERIALIZED (
          SELECT
            count(*)::int AS cnt,
            min(updated_at) AS min_updated_at
          FROM eligible
        ),
        unbounded_comments_agg AS MATERIALIZED (
          SELECT
            ${issueComments.issueId} AS issue_id,
            MAX(${issueComments.createdAt}) AS latest_comment_at
          FROM ${issueComments}
          INNER JOIN eligible e ON e.id = ${issueComments.issueId}
          WHERE (SELECT cnt FROM eligible_stats) > ${PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
            AND ${issueComments.companyId} = ${companyId}
            AND ${issueComments.createdAt} > (SELECT min_updated_at FROM eligible_stats)
            AND ${issueComments.createdAt} > e.updated_at
          GROUP BY ${issueComments.issueId}
        ),
        unbounded_logs_agg AS MATERIALIZED (
          SELECT
            ${activityLog.entityId} AS entity_id,
            MAX(${activityLog.createdAt}) AS latest_log_at
          FROM ${activityLog}
          INNER JOIN eligible e ON e.id::text = ${activityLog.entityId}
          WHERE (SELECT cnt FROM eligible_stats) > ${PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
            AND ${canonicalLogFilter}
            AND ${activityLog.createdAt} > (SELECT min_updated_at FROM eligible_stats)
            AND ${activityLog.createdAt} > e.updated_at
          GROUP BY ${activityLog.entityId}
        ),
        probed AS (
          SELECT
            e.id,
            e.parent_id,
            e.created_at,
            e.updated_at,
            e.priority_rank,
            COALESCE(uc.latest_comment_at, lc.latest_comment_at) AS latest_comment_at,
            COALESCE(ul.latest_log_at, ll.latest_log_at) AS latest_log_at,
            GREATEST(
              e.updated_at,
              COALESCE(uc.latest_comment_at, lc.latest_comment_at, to_timestamp(0)),
              COALESCE(ul.latest_log_at, ll.latest_log_at, to_timestamp(0))
            ) AS canonical_at
          FROM eligible e
          LEFT JOIN unbounded_comments_agg uc
            ON (SELECT cnt FROM eligible_stats) > ${PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
            AND uc.issue_id = e.id
          LEFT JOIN unbounded_logs_agg ul
            ON (SELECT cnt FROM eligible_stats) > ${PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
            AND ul.entity_id = e.id::text
          ${buildLatestActivityLaterals(companyId, canonicalLogFilter, {
            commentGateSql: sql`(SELECT cnt FROM eligible_stats) <= ${PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}`,
            logGateSql: sql`(SELECT cnt FROM eligible_stats) <= ${PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}`,
            afterUpdatedAt: true,
          })}
        )
      SELECT
        e.id::text AS id,
        e.parent_id::text AS parent_id,
        e.latest_comment_at,
        e.latest_log_at
      FROM probed e
      ORDER BY ${orderSpec.rankedOrderBy}
      ${limitOffsetClause}
    `),
  );

  return mapSelectionWithActivity(rows);
}
