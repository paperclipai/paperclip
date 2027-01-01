import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import {
  buildParticipationOrderSpec,
  canonicalIssueActivityLogFilter,
  lowercaseUuidTextCondition,
  PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD,
  PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING,
  supportsPgInputIsValid,
  type ParticipationSortDir,
  type ParticipationSortField,
} from "./issue-participation-candidates.js";
import {
  nonNegativeIntSqlLiteral,
  positiveIntSqlLiteral,
} from "./issue-participation-cutoff.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";
import {
  compareDescUpdated,
  comparePriorityDescUpdated,
  queryAdaptiveRecentExtraRows,
  toRankedRow,
  type RankedUpdatedRow,
  type RawRankedActivityRow,
} from "./issue-agent-participation-recent.js";

export type AgentParticipationCandidateLastActivity = {
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type AgentParticipationCandidateSelection = {
  ids: string[];
  parentIdByIssueId: Map<string, string | null>;
  lastActivityByIssueId: Map<string, AgentParticipationCandidateLastActivity> | null;
};

function buildAdaptiveRemainingProbedCtes(
  companyId: string,
  canonicalLogFilter: SQL,
  options?: { includePriorityRank?: boolean },
): SQL {
  const prioritySelect = options?.includePriorityRank ? sql`e.priority_rank,` : sql``;
  const adaptiveThresholdSql = positiveIntSqlLiteral(PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD);
  const minRemainingSql = positiveIntSqlLiteral(PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING);
  const deferAdaptiveExpr = sql`(
    (SELECT t_cutoff FROM cutoff) IS NOT NULL
    AND (SELECT cnt FROM remaining_stats) > ${adaptiveThresholdSql}
  )`;
  const useBulkRemainingExpr = sql`(
    NOT (SELECT defer_adaptive FROM adaptive_dispatch)
    AND (SELECT cnt FROM remaining_stats) > ${minRemainingSql}
  )`;
  const useLateralRemainingExpr = sql`(
    NOT (SELECT defer_adaptive FROM adaptive_dispatch)
    AND (SELECT cnt FROM remaining_stats) <= ${minRemainingSql}
  )`;
  return sql`
    remaining_stats AS MATERIALIZED (
      SELECT count(*)::int AS cnt FROM remaining_eligible
    ),
    adaptive_dispatch AS MATERIALIZED (
      SELECT ${deferAdaptiveExpr} AS defer_adaptive
    ),
    remaining_comments_agg AS MATERIALIZED (
      SELECT
        ${issueComments.issueId} AS issue_id,
        MAX(${issueComments.createdAt}) AS latest_comment_at
      FROM ${issueComments}
      WHERE ${useBulkRemainingExpr}
        AND ${issueComments.companyId} = ${companyId}
        AND ${issueComments.issueId} = ANY(ARRAY(SELECT id FROM remaining_eligible))
        AND ${issueComments.createdAt} >= COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)
      GROUP BY ${issueComments.issueId}
    ),
    remaining_logs_agg AS MATERIALIZED (
      SELECT
        ${activityLog.entityId} AS entity_id,
        MAX(${activityLog.createdAt}) AS latest_log_at
      FROM ${activityLog}
      WHERE ${useBulkRemainingExpr}
        AND ${canonicalLogFilter}
        AND ${activityLog.entityId} = ANY(ARRAY(SELECT id::text FROM remaining_eligible))
        AND ${activityLog.createdAt} >= COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)
      GROUP BY ${activityLog.entityId}
    ),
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
      LEFT JOIN remaining_comments_agg rc
        ON ${useBulkRemainingExpr}
        AND rc.issue_id = e.id
      LEFT JOIN remaining_logs_agg rl
        ON ${useBulkRemainingExpr}
        AND rl.entity_id = e.id::text
      ${buildLatestActivityLaterals(companyId, canonicalLogFilter, {
        commentGateSql: useLateralRemainingExpr,
        logGateSql: useLateralRemainingExpr,
        minCreatedAtSql: sql`COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)`,
      })}
      WHERE NOT (SELECT defer_adaptive FROM adaptive_dispatch)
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

export function agentParticipationIssueIdsSubquery(
  companyId: string,
  agentId: string,
  usePgInputIsValid = false,
): SQL {
  const validUuid = lowercaseUuidTextCondition(sql`_pa_al.entity_id`, usePgInputIsValid);
  return sql`
    WITH RECURSIVE
      _pa_ic_distinct AS (
        (
          SELECT _pa_ic.issue_id
          FROM ${issueComments} _pa_ic
          WHERE _pa_ic.company_id = ${companyId}
            AND _pa_ic.author_agent_id = ${agentId}
            AND _pa_ic.author_agent_id IS NOT NULL
          ORDER BY _pa_ic.issue_id ASC
          LIMIT 1
        )
        UNION ALL
        SELECT _pa_ic_next.issue_id
        FROM _pa_ic_distinct _pa_ic_prev
        CROSS JOIN LATERAL (
          SELECT _pa_ic.issue_id
          FROM ${issueComments} _pa_ic
          WHERE _pa_ic.company_id = ${companyId}
            AND _pa_ic.author_agent_id = ${agentId}
            AND _pa_ic.author_agent_id IS NOT NULL
            AND _pa_ic.issue_id > _pa_ic_prev.issue_id
          ORDER BY _pa_ic.issue_id ASC
          LIMIT 1
        ) _pa_ic_next
      ),
      _pa_al_distinct AS (
        (
          SELECT _pa_al.entity_id
          FROM ${activityLog} _pa_al
          WHERE _pa_al.company_id = ${companyId}
            AND _pa_al.entity_type = 'issue'
            AND _pa_al.agent_id = ${agentId}
            AND _pa_al.agent_id IS NOT NULL
          ORDER BY _pa_al.entity_id ASC
          LIMIT 1
        )
        UNION ALL
        SELECT _pa_al_next.entity_id
        FROM _pa_al_distinct _pa_al_prev
        CROSS JOIN LATERAL (
          SELECT _pa_al.entity_id
          FROM ${activityLog} _pa_al
          WHERE _pa_al.company_id = ${companyId}
            AND _pa_al.entity_type = 'issue'
            AND _pa_al.agent_id = ${agentId}
            AND _pa_al.agent_id IS NOT NULL
            AND _pa_al.entity_id > _pa_al_prev.entity_id
          ORDER BY _pa_al.entity_id ASC
          LIMIT 1
        ) _pa_al_next
      )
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
    SELECT _pa_ic_distinct.issue_id
    FROM _pa_ic_distinct
    UNION
    SELECT CASE
      WHEN ${validUuid}
      THEN _pa_al.entity_id::uuid
    END
    FROM _pa_al_distinct _pa_al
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
  if (limit !== undefined && limit <= 0) {
    return {
      ids: [],
      parentIdByIssueId: new Map(),
      lastActivityByIssueId: orderSpec.needsCanonicalActivity ? new Map() : null,
    };
  }
  const limitClause = limit !== undefined ? sql`LIMIT ${positiveIntSqlLiteral(limit)}` : sql``;
  const offsetClause = offset > 0 ? sql`OFFSET ${nonNegativeIntSqlLiteral(offset)}` : sql``;
  const limitOffsetClause = sql`${limitClause} ${offsetClause}`;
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
    const pageWindow = Math.max(0, Math.trunc(offset + limit));
    if (pageWindow <= 0) {
      return {
        ids: [],
        parentIdByIssueId: new Map(),
        lastActivityByIssueId: new Map(),
      };
    }
    const pageWindowSql = positiveIntSqlLiteral(pageWindow);
    const rows = toArray<{
      defer_adaptive: boolean;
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
            ${buildSeedTopSelect(companyId, canonicalLogFilter, sql`eligible`, pageWindowSql)}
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
          ),
          remaining_eligible AS MATERIALIZED (
            SELECT e.id, e.parent_id, e.updated_at
            FROM eligible e
            LEFT JOIN seed_top s ON s.id = e.id
            WHERE s.id IS NULL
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
          (SELECT defer_adaptive FROM adaptive_dispatch) AS defer_adaptive,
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

    const deferAdaptive = rows[0]!.defer_adaptive === true;
    const tCutoffIso = rows[0]!.t_cutoff_iso;

    if (deferAdaptive && tCutoffIso) {
      const seedRows: RankedUpdatedRow[] =
        offset === 0
          ? rows.map(toRankedRow)
          : toArray<RawRankedActivityRow>(
              await db.execute(sql`
                WITH
                  ${baseCtes},
                  seed_top AS (
                    ${buildSeedTopSelect(companyId, canonicalLogFilter, sql`eligible`, pageWindowSql)}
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
        agentIdsSubquery: agentParticipationIssueIdsSubquery(companyId, participantAgentId, usePgInputIsValid),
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
    const pageWindow = Math.max(0, Math.trunc(offset + limit));
    if (pageWindow <= 0) {
      return {
        ids: [],
        parentIdByIssueId: new Map(),
        lastActivityByIssueId: new Map(),
      };
    }
    const pageWindowSql = positiveIntSqlLiteral(pageWindow);
    const rows = toArray<
      RawRankedActivityRow & {
        defer_adaptive: boolean;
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
              ) rp WHERE rn = ${pageWindowSql}),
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
              sql`GREATEST(${pageWindowSql} - (SELECT cnt FROM higher_stats), 0)`,
            )}
          ),
          cutoff AS MATERIALIZED (
            SELECT CASE
              WHEN s.cnt >= GREATEST(${pageWindowSql} - (SELECT cnt FROM higher_stats), 0)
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
            LEFT JOIN boundary_seed s ON s.id = e.id
            WHERE s.id IS NULL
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
          (SELECT defer_adaptive FROM adaptive_dispatch) AS defer_adaptive,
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

    const deferAdaptive = rows[0]!.defer_adaptive === true;
    const tCutoffIso = rows[0]!.t_cutoff_iso;
    const maxPriorityRank = Number(rows[0]!.max_priority_rank ?? 4);
    const higherCnt = Number(rows[0]!.higher_cnt ?? 0);

    if (deferAdaptive && tCutoffIso) {
      const boundarySeedLimitSql = nonNegativeIntSqlLiteral(Math.max(pageWindow - higherCnt, 0));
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
                      boundarySeedLimitSql,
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
        agentIdsSubquery: agentParticipationIssueIdsSubquery(companyId, participantAgentId, usePgInputIsValid),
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

  const minRemainingSql = positiveIntSqlLiteral(PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING);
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
          WHERE (SELECT cnt FROM eligible_stats) > ${minRemainingSql}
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
          WHERE (SELECT cnt FROM eligible_stats) > ${minRemainingSql}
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
            ON (SELECT cnt FROM eligible_stats) > ${minRemainingSql}
            AND uc.issue_id = e.id
          LEFT JOIN unbounded_logs_agg ul
            ON (SELECT cnt FROM eligible_stats) > ${minRemainingSql}
            AND ul.entity_id = e.id::text
          ${buildLatestActivityLaterals(companyId, canonicalLogFilter, {
            commentGateSql: sql`(SELECT cnt FROM eligible_stats) <= ${minRemainingSql}`,
            logGateSql: sql`(SELECT cnt FROM eligible_stats) <= ${minRemainingSql}`,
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
