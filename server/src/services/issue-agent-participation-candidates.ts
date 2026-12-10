import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { canonicalIssueActivityLogFilter } from "./issue-participation-candidates.js";
import { parseSqlTimestamp } from "./issue-comment-stats.js";

const pgInputIsValidSupportByDb = new WeakMap<object, Promise<boolean>>();

/**
 * Detect PostgreSQL 16+ once per `db` instance so PG 16/17/18 deployments can
 * use native `pg_input_is_valid(..., 'uuid')` while PG 15 stays on the pure-SQL
 * C-collation `LIKE` + `translate` predicate.
 */
async function supportsPgInputIsValid(db: Db): Promise<boolean> {
  const key = db as unknown as object;
  let cached = pgInputIsValidSupportByDb.get(key);
  if (!cached) {
    cached = Promise.resolve()
      .then(async () => {
        const rows = await db.execute(
          sql<{ version_num: string }>`SELECT current_setting('server_version_num') AS version_num`,
        );
        const first = toArray<{ version_num?: string }>(rows)[0];
        const versionNum = Number.parseInt(String(first?.version_num ?? ""), 10);
        return Number.isFinite(versionNum) && versionNum >= 160000;
      })
      .catch(() => false);
    pgInputIsValidSupportByDb.set(key, cached);
  }
  return cached;
}

/**
 * Exact canonical lowercase UUID text predicate matching `issues.id::text`
 * (`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`).
 * Never throws on malformed text and never broadens matches to uppercase,
 * braced, unhyphenated, or whitespace-padded UUID strings.
 */
function canonicalLowercaseUuidTextCondition(
  expr: SQL,
  usePgInputIsValid = false,
): SQL {
  if (usePgInputIsValid) {
    return sql`octet_length(${expr}) = 36
      AND (${expr} COLLATE "C") LIKE '________-____-____-____-____________'
      AND lower(${expr} COLLATE "C") = ${expr}
      AND pg_input_is_valid(${expr}, 'uuid')`;
  }
  return sql`octet_length(${expr}) = 36
    AND (${expr} COLLATE "C") LIKE '________-____-____-____-____________'
    AND translate(${expr}, '0123456789abcdef', '') = '----'`;
}

/**
 * Uncorrelated set-based subquery returning every issue ID in `companyId` that
 * `agentId` participated in (assigned, created, commented on, or logged issue
 * activity for).
 *
 * Callers wrap this in `issues.id = ANY(ARRAY(...))` so PostgreSQL evaluates
 * the 4-branch index UNION once as an InitPlan instead of risking per-row
 * Nested Loop re-execution under selective outer predicates (e.g. GIN search).
 */
export function agentParticipationIssueIdsSubquery(
  companyId: string,
  agentId: string,
  usePgInputIsValid = false,
): SQL {
  const entityIdExpr = sql`_pa_al.entity_id`;
  const validUuid = canonicalLowercaseUuidTextCondition(entityIdExpr, usePgInputIsValid);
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
    SELECT _pa_ic.issue_id
    FROM ${issueComments} _pa_ic
    WHERE _pa_ic.company_id = ${companyId}
      AND _pa_ic.author_agent_id = ${agentId}
      AND _pa_ic.author_agent_id IS NOT NULL
    UNION
    SELECT CASE
      WHEN ${validUuid}
      THEN _pa_al.entity_id::uuid
    END
    FROM ${activityLog} _pa_al
    WHERE _pa_al.company_id = ${companyId}
      AND _pa_al.entity_type = 'issue'
      AND _pa_al.agent_id = ${agentId}
      AND _pa_al.agent_id IS NOT NULL
      AND ${validUuid}
  `;
}

export type AgentParticipationCandidateLastActivity = {
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type AgentParticipationCandidateSelection = {
  ids: string[];
  parentIdByIssueId: Map<string, string | null>;
  lastActivityByIssueId: Map<string, AgentParticipationCandidateLastActivity> | null;
};

type AgentParticipationSortField = "id" | "created" | "updated" | undefined;
type AgentParticipationSortDir = "asc" | "desc" | undefined;

const AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD = 3000;
const AGENT_PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING = 1000;
const AGENT_PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP = 2500;

function toArray<T>(rows: unknown): T[] {
  return (Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>)) as T[];
}

function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

type RankedUpdatedRow = {
  id: string;
  parentId: string | null;
  updatedAtUs: bigint;
  canonicalAtUs: bigint;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function compareDescUpdated(a: RankedUpdatedRow, b: RankedUpdatedRow): number {
  if (a.canonicalAtUs !== b.canonicalAtUs) return a.canonicalAtUs > b.canonicalAtUs ? -1 : 1;
  if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
  return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
}

function buildAgentParticipantCtes(
  companyId: string,
  agentId: string,
  baseConditions: SQL[],
  priorityOrder: SQL,
  usePgInputIsValid: boolean,
): SQL {
  const entityIdExpr = sql`al.entity_id`;
  return sql`
    direct_agent_issues AS MATERIALIZED (
      SELECT DISTINCT id, id::text AS id_text FROM (
        SELECT ${issues.id} AS id
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.assigneeAgentId} = ${agentId}
        UNION ALL
        SELECT ${issues.id} AS id
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.createdByAgentId} = ${agentId}
          AND ${issues.createdByAgentId} IS NOT NULL
      ) direct_rows
    ),
    comment_agent_issues AS MATERIALIZED (
      SELECT DISTINCT ${issueComments.issueId} AS id
      FROM ${issueComments}
      WHERE ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorAgentId} = ${agentId}
        AND ${issueComments.authorAgentId} IS NOT NULL
    ),
    activity_agent_issues AS MATERIALIZED (
      SELECT CASE
        WHEN ${canonicalLowercaseUuidTextCondition(entityIdExpr, usePgInputIsValid)}
        THEN al.entity_id::uuid
      END AS id
      FROM (
        SELECT DISTINCT ${activityLog.entityId} AS entity_id
        FROM ${activityLog}
        WHERE ${activityLog.companyId} = ${companyId}
          AND ${activityLog.entityType} = 'issue'
          AND ${activityLog.agentId} = ${agentId}
          AND ${activityLog.agentId} IS NOT NULL
      ) al
      WHERE NOT EXISTS (
        SELECT 1
        FROM direct_agent_issues d
        WHERE d.id_text = al.entity_id
      )
    ),
    participant_ids AS MATERIALIZED (
      SELECT id FROM direct_agent_issues
      UNION
      SELECT id FROM comment_agent_issues
      UNION
      SELECT id FROM activity_agent_issues WHERE id IS NOT NULL
    ),
    eligible AS MATERIALIZED (
      SELECT
        ${issues.id} AS id,
        ${issues.parentId} AS parent_id,
        ${issues.createdAt} AS created_at,
        ${issues.updatedAt} AS updated_at,
        ${priorityOrder} AS priority_rank
      FROM ${issues}
      WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM participant_ids))
        AND ${and(...baseConditions)}
    )
  `;
}

function buildOrderBy(
  sortField: AgentParticipationSortField,
  sortDir: AgentParticipationSortDir,
): SQL {
  if (sortField === "id") {
    return sortDir === "desc" ? sql`e.id DESC` : sql`e.id ASC`;
  }
  if (sortField === "created") {
    return sortDir === "asc"
      ? sql`e.created_at ASC, e.id ASC`
      : sql`e.created_at DESC, e.id DESC`;
  }
  if (sortField === "updated") {
    return sortDir === "asc"
      ? sql`e.canonical_at ASC, e.updated_at ASC, e.id ASC`
      : sql`e.canonical_at DESC, e.updated_at DESC, e.id DESC`;
  }
  return sql`e.priority_rank ASC, e.canonical_at DESC, e.updated_at DESC, e.id DESC`;
}

/**
 * Phase 1 two-phase candidate selector for `issueService.list` when filtering
 * by `participantAgentId`.
 *
 * Collects the agent's participated issue IDs from the four participation
 * sources via index scans (`assignee_agent_id`, `created_by_agent_id`,
 * `issue_comments.author_agent_id`, `activity_log.agent_id`), filters those
 * rows once against `baseConditions`, and ranks the requested page using
 * cutoff pruning so unrelated company issues, comments, and activity logs are
 * never scanned.
 */
export async function selectAgentParticipationCandidates(
  db: Db,
  params: {
    companyId: string;
    participantAgentId: string;
    baseConditions: SQL[];
    priorityOrder: SQL;
    sortField?: AgentParticipationSortField;
    sortDir?: AgentParticipationSortDir;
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
  const baseCtes = buildAgentParticipantCtes(
    companyId,
    participantAgentId,
    baseConditions,
    priorityOrder,
    usePgInputIsValid,
  );
  const limitOffsetClause = sql`${limit !== undefined ? sql`LIMIT ${limit}` : sql``} ${offset > 0 ? sql`OFFSET ${offset}` : sql``}`;

  // Fast path 1: `id` or `created` sort needs no canonical activity probing at all.
  if (sortField === "id" || sortField === "created") {
    const orderBy = buildOrderBy(sortField, sortDir);
    const rows = toArray<{ id: string; parent_id: string | null }>(
      await db.execute(sql`
        WITH ${baseCtes}
        SELECT
          e.id::text AS id,
          e.parent_id::text AS parent_id
        FROM eligible e
        ORDER BY ${orderBy}
        ${limitOffsetClause}
      `),
    );
    return {
      ids: rows.map((row) => row.id),
      parentIdByIssueId: new Map(rows.map((row) => [row.id, row.parent_id ?? null])),
      lastActivityByIssueId: null,
    };
  }

  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);

  // Fast path 2: descending canonical activity (`sortField === "updated"`,
  // `sortDir !== "asc"`, bounded `limit`) — the primary `/issues?participantAgentId=...&view=all`
  // query shape.
  if (sortField === "updated" && sortDir !== "asc" && limit !== undefined) {
    const pageWindow = offset + limit;
    type UpdatedSeedRow = {
      remaining_cnt: number;
      t_cutoff_iso: string | null;
      id: string;
      parent_id: string | null;
      updated_at_us: string | bigint;
      canonical_at_us: string | bigint;
      latest_comment_at: Date | string | null;
      latest_log_at: Date | string | null;
    };

    const rows = toArray<UpdatedSeedRow>(
      await db.execute(sql`
        WITH
          ${baseCtes},
          seed_top AS MATERIALIZED (
            SELECT
              e.id,
              e.parent_id,
              e.updated_at,
              lc.latest_comment_at,
              ll.latest_log_at,
              GREATEST(
                e.updated_at,
                COALESCE(lc.latest_comment_at, to_timestamp(0)),
                COALESCE(ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM (
              SELECT id, parent_id, updated_at
              FROM eligible
              ORDER BY updated_at DESC, id DESC
              LIMIT ${pageWindow}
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
          remaining_stats AS MATERIALIZED (
            SELECT count(*)::int AS cnt FROM remaining_eligible
          ),
          recent_company_comments AS MATERIALIZED (
            SELECT
              ${issueComments.issueId} AS issue_id,
              ${issueComments.createdAt} AS created_at
            FROM ${issueComments}
            WHERE (SELECT cnt FROM remaining_stats) > ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
              AND (SELECT cnt FROM remaining_stats) <= ${AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD}
              AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
              AND ${issueComments.companyId} = ${companyId}
              AND ${issueComments.createdAt} >= (SELECT t_cutoff FROM cutoff)
            ORDER BY ${issueComments.createdAt} DESC
            LIMIT ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP + 1}
          ),
          recent_company_logs AS MATERIALIZED (
            SELECT
              ${activityLog.entityId} AS entity_id,
              ${activityLog.createdAt} AS created_at
            FROM ${activityLog}
            WHERE (SELECT cnt FROM remaining_stats) > ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
              AND (SELECT cnt FROM remaining_stats) <= ${AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD}
              AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
              AND ${canonicalLogFilter}
              AND ${activityLog.createdAt} >= (SELECT t_cutoff FROM cutoff)
            ORDER BY ${activityLog.createdAt} DESC
            LIMIT ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP + 1}
          ),
          recent_cutoff_flags AS MATERIALIZED (
            SELECT
              (SELECT cnt FROM remaining_stats) > ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
                AND (SELECT cnt FROM remaining_stats) <= ${AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD}
                AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
                AND (SELECT count(*) FROM recent_company_comments) <= ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP} AS use_recent_comments,
              (SELECT cnt FROM remaining_stats) > ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING}
                AND (SELECT cnt FROM remaining_stats) <= ${AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD}
                AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
                AND (SELECT count(*) FROM recent_company_logs) <= ${AGENT_PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP} AS use_recent_logs
          ),
          recent_comments_agg AS MATERIALIZED (
            SELECT issue_id, MAX(created_at) AS latest_comment_at
            FROM recent_company_comments
            WHERE (SELECT use_recent_comments FROM recent_cutoff_flags)
            GROUP BY issue_id
          ),
          recent_logs_agg AS MATERIALIZED (
            SELECT entity_id, MAX(created_at) AS latest_log_at
            FROM recent_company_logs
            WHERE (SELECT use_recent_logs FROM recent_cutoff_flags)
            GROUP BY entity_id
          ),
          remaining_probed AS (
            SELECT
              e.id,
              e.parent_id,
              e.updated_at,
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
              SELECT ${issueComments.createdAt} AS latest_comment_at
              FROM ${issueComments}
              WHERE NOT (SELECT use_recent_comments FROM recent_cutoff_flags)
                AND ${issueComments.companyId} = ${companyId}
                AND ${issueComments.issueId} = e.id
                AND ${issueComments.createdAt} >= COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)
              ORDER BY ${issueComments.createdAt} DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN recent_logs_agg rl
              ON (SELECT use_recent_logs FROM recent_cutoff_flags)
              AND rl.entity_id = e.id::text
            LEFT JOIN LATERAL (
              SELECT ${activityLog.createdAt} AS latest_log_at
              FROM ${activityLog}
              WHERE NOT (SELECT use_recent_logs FROM recent_cutoff_flags)
                AND ${canonicalLogFilter}
                AND ${activityLog.entityId} = e.id::text
                AND ${activityLog.createdAt} >= COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)
              ORDER BY ${activityLog.createdAt} DESC
              LIMIT 1
            ) ll ON TRUE
            WHERE (
                (SELECT cnt FROM remaining_stats) <= ${AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD}
                OR (SELECT t_cutoff FROM cutoff) IS NULL
              )
              AND (
                (SELECT t_cutoff FROM cutoff) IS NULL
                OR GREATEST(e.updated_at, to_timestamp(0)) >= (SELECT t_cutoff FROM cutoff)
                OR rc.latest_comment_at IS NOT NULL
                OR lc.latest_comment_at IS NOT NULL
                OR rl.latest_log_at IS NOT NULL
                OR ll.latest_log_at IS NOT NULL
              )
          ),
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

    // For mega-agents (> 3,000 remaining participated tasks beyond `seed_top`),
    // run a bounded delta query with a concrete `tCutoffIso::timestamptz`
    // parameter. Intersect `recent_activity` with `agent_ids` BEFORE touching
    // `issues` via `CROSS JOIN LATERAL ... FETCH FIRST pageWindow ROWS WITH TIES`
    // so only the top ~pageWindow matching extra rows hit `issues`.
    if (remainingCnt > AGENT_PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD && tCutoffIso) {
      const seedRows: RankedUpdatedRow[] =
        offset === 0
          ? rows.map((row) => ({
              id: row.id,
              parentId: row.parent_id ?? null,
              updatedAtUs: toBigInt(row.updated_at_us),
              canonicalAtUs: toBigInt(row.canonical_at_us),
              latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
              latestLogAt: parseSqlTimestamp(row.latest_log_at),
            }))
          : toArray<{
              id: string;
              parent_id: string | null;
              updated_at_us: string | bigint;
              canonical_at_us: string | bigint;
              latest_comment_at: Date | string | null;
              latest_log_at: Date | string | null;
            }>(
              await db.execute(sql`
                WITH ${baseCtes},
                seed_top AS (
                  SELECT
                    e.id,
                    e.parent_id,
                    e.updated_at,
                    lc.latest_comment_at,
                    ll.latest_log_at,
                    GREATEST(
                      e.updated_at,
                      COALESCE(lc.latest_comment_at, to_timestamp(0)),
                      COALESCE(ll.latest_log_at, to_timestamp(0))
                    ) AS canonical_at
                  FROM (
                    SELECT id, parent_id, updated_at
                    FROM eligible
                    ORDER BY updated_at DESC, id DESC
                    LIMIT ${pageWindow}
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
            ).map((row) => ({
              id: row.id,
              parentId: row.parent_id ?? null,
              updatedAtUs: toBigInt(row.updated_at_us),
              canonicalAtUs: toBigInt(row.canonical_at_us),
              latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
              latestLogAt: parseSqlTimestamp(row.latest_log_at),
            }));

      const seedIds = seedRows.map((row) => row.id);
      const logEntityIdExpr = sql`recent_log_issues.entity_id`;
      const extraRows = toArray<{
        id: string;
        parent_id: string | null;
        updated_at_us: string | bigint;
        canonical_at_us: string | bigint;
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
                AND ${issueComments.createdAt} >= ${tCutoffIso}::timestamptz
              GROUP BY ${issueComments.issueId}
            ),
            recent_log_issues AS MATERIALIZED (
              SELECT
                ${activityLog.entityId} AS entity_id,
                MAX(${activityLog.createdAt}) AS latest_log_at
              FROM ${activityLog}
              WHERE ${canonicalLogFilter}
                AND ${activityLog.createdAt} >= ${tCutoffIso}::timestamptz
              GROUP BY ${activityLog.entityId}
            ),
            recent_log_uuids AS MATERIALIZED (
              SELECT
                CASE
                  WHEN ${canonicalLowercaseUuidTextCondition(logEntityIdExpr, usePgInputIsValid)}
                  THEN entity_id::uuid
                END AS id,
                latest_log_at
              FROM recent_log_issues
              WHERE ${canonicalLowercaseUuidTextCondition(logEntityIdExpr, usePgInputIsValid)}
            ),
            agent_ids AS MATERIALIZED (
              ${agentParticipationIssueIdsSubquery(companyId, participantAgentId, usePgInputIsValid)}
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
              WHERE NOT (COALESCE(rc.id, rl.id) = ANY(${sql.param(seedIds)}::uuid[]))
              ORDER BY activity_at DESC
            )
          SELECT
            matched.id::text AS id,
            matched.parent_id::text AS parent_id,
            (EXTRACT(EPOCH FROM matched.updated_at) * 1000000)::bigint AS updated_at_us,
            (EXTRACT(EPOCH FROM GREATEST(matched.updated_at, mr.activity_at)) * 1000000)::bigint AS canonical_at_us,
            mr.latest_comment_at,
            mr.latest_log_at
          FROM matched_recent mr
          CROSS JOIN LATERAL (
            SELECT ${issues.id} AS id, ${issues.parentId} AS parent_id, ${issues.updatedAt} AS updated_at
            FROM ${issues}
            WHERE ${issues.id} = mr.id
              AND ${and(...baseConditions)}
            LIMIT 1
          ) matched
          ORDER BY mr.activity_at DESC
          FETCH FIRST ${pageWindow} ROWS WITH TIES
        `),
      );

      for (const row of extraRows) {
        seedRows.push({
          id: row.id,
          parentId: row.parent_id ?? null,
          updatedAtUs: toBigInt(row.updated_at_us),
          canonicalAtUs: toBigInt(row.canonical_at_us),
          latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
          latestLogAt: parseSqlTimestamp(row.latest_log_at),
        });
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

  // Fast path 3: default priority order (`sortField === undefined`) with bounded
  // `limit`: prune priority buckets strictly below the `(offset + limit)`-th row
  // and apply cutoff pruning inside the boundary priority bucket.
  if (sortField === undefined && limit !== undefined) {
    const pageWindow = offset + limit;
    const rows = toArray<{
      id: string;
      parent_id: string | null;
      latest_comment_at: Date | string | null;
      latest_log_at: Date | string | null;
    }>(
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
            SELECT e.id, e.parent_id, e.updated_at, e.priority_rank
            FROM eligible e
            WHERE e.priority_rank < (SELECT max_priority_rank FROM priority_cutoff)
          ),
          boundary_bucket AS MATERIALIZED (
            SELECT e.id, e.parent_id, e.updated_at, e.priority_rank
            FROM eligible e
            WHERE e.priority_rank = (SELECT max_priority_rank FROM priority_cutoff)
          ),
          boundary_need AS MATERIALIZED (
            SELECT GREATEST(0, ${pageWindow} - (SELECT count(*)::int FROM higher_buckets)) AS need_cnt
          ),
          boundary_seed AS MATERIALIZED (
            SELECT
              b.id,
              b.parent_id,
              b.updated_at,
              b.priority_rank,
              lc.latest_comment_at,
              ll.latest_log_at,
              GREATEST(
                b.updated_at,
                COALESCE(lc.latest_comment_at, to_timestamp(0)),
                COALESCE(ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM (
              SELECT id, parent_id, updated_at, priority_rank
              FROM boundary_bucket
              ORDER BY updated_at DESC, id DESC
              LIMIT (SELECT need_cnt FROM boundary_need)
            ) b
            LEFT JOIN LATERAL (
              SELECT ${issueComments.createdAt} AS latest_comment_at
              FROM ${issueComments}
              WHERE ${issueComments.companyId} = ${companyId}
                AND ${issueComments.issueId} = b.id
              ORDER BY ${issueComments.createdAt} DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN LATERAL (
              SELECT ${activityLog.createdAt} AS latest_log_at
              FROM ${activityLog}
              WHERE ${canonicalLogFilter}
                AND ${activityLog.entityId} = b.id::text
              ORDER BY ${activityLog.createdAt} DESC
              LIMIT 1
            ) ll ON TRUE
          ),
          boundary_cutoff AS MATERIALIZED (
            SELECT CASE
              WHEN s.cnt >= (SELECT need_cnt FROM boundary_need)
                AND (SELECT need_cnt FROM boundary_need) > 0
                AND s.min_at > to_timestamp(0)
              THEN s.min_at
              ELSE NULL
            END AS t_cutoff
            FROM (
              SELECT count(*)::int AS cnt, min(canonical_at) AS min_at
              FROM boundary_seed
            ) s
          ),
          higher_probed AS (
            SELECT
              h.id,
              h.parent_id,
              h.updated_at,
              h.priority_rank,
              lc.latest_comment_at,
              ll.latest_log_at,
              GREATEST(
                h.updated_at,
                COALESCE(lc.latest_comment_at, to_timestamp(0)),
                COALESCE(ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM higher_buckets h
            LEFT JOIN LATERAL (
              SELECT ${issueComments.createdAt} AS latest_comment_at
              FROM ${issueComments}
              WHERE ${issueComments.companyId} = ${companyId}
                AND ${issueComments.issueId} = h.id
              ORDER BY ${issueComments.createdAt} DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN LATERAL (
              SELECT ${activityLog.createdAt} AS latest_log_at
              FROM ${activityLog}
              WHERE ${canonicalLogFilter}
                AND ${activityLog.entityId} = h.id::text
              ORDER BY ${activityLog.createdAt} DESC
              LIMIT 1
            ) ll ON TRUE
          ),
          boundary_rest AS (
            SELECT
              b.id,
              b.parent_id,
              b.updated_at,
              b.priority_rank,
              lc.latest_comment_at,
              ll.latest_log_at,
              GREATEST(
                b.updated_at,
                COALESCE(lc.latest_comment_at, to_timestamp(0)),
                COALESCE(ll.latest_log_at, to_timestamp(0))
              ) AS canonical_at
            FROM boundary_bucket b
            LEFT JOIN LATERAL (
              SELECT ${issueComments.createdAt} AS latest_comment_at
              FROM ${issueComments}
              WHERE ${issueComments.companyId} = ${companyId}
                AND ${issueComments.issueId} = b.id
                AND ${issueComments.createdAt} >= COALESCE((SELECT t_cutoff FROM boundary_cutoff), '-infinity'::timestamptz)
              ORDER BY ${issueComments.createdAt} DESC
              LIMIT 1
            ) lc ON TRUE
            LEFT JOIN LATERAL (
              SELECT ${activityLog.createdAt} AS latest_log_at
              FROM ${activityLog}
              WHERE ${canonicalLogFilter}
                AND ${activityLog.entityId} = b.id::text
                AND ${activityLog.createdAt} >= COALESCE((SELECT t_cutoff FROM boundary_cutoff), '-infinity'::timestamptz)
              ORDER BY ${activityLog.createdAt} DESC
              LIMIT 1
            ) ll ON TRUE
            WHERE b.id NOT IN (SELECT s.id FROM boundary_seed s WHERE s.id IS NOT NULL)
              AND (
                (SELECT t_cutoff FROM boundary_cutoff) IS NULL
                OR GREATEST(b.updated_at, to_timestamp(0)) >= (SELECT t_cutoff FROM boundary_cutoff)
                OR lc.latest_comment_at IS NOT NULL
                OR ll.latest_log_at IS NOT NULL
              )
          )
        SELECT
          e.id::text AS id,
          e.parent_id::text AS parent_id,
          e.latest_comment_at,
          e.latest_log_at
        FROM (
          SELECT id, parent_id, updated_at, priority_rank, canonical_at, latest_comment_at, latest_log_at FROM higher_probed
          UNION ALL
          SELECT id, parent_id, updated_at, priority_rank, canonical_at, latest_comment_at, latest_log_at FROM boundary_seed
          UNION ALL
          SELECT id, parent_id, updated_at, priority_rank, canonical_at, latest_comment_at, latest_log_at FROM boundary_rest
        ) e
        ORDER BY e.priority_rank ASC, e.canonical_at DESC, e.updated_at DESC, e.id DESC
        ${limitOffsetClause}
      `),
    );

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

  // General path: ascending `updated` or unbounded (`limit === undefined`, e.g.
  // AgentDetail). Probes only the agent's eligible issues via backward
  // `LATERAL ... LIMIT 1` index scans.
  const orderBy = buildOrderBy(sortField, sortDir);
  const rows = toArray<{
    id: string;
    parent_id: string | null;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>(
    await db.execute(sql`
      WITH ${baseCtes},
      probed AS (
        SELECT
          e.id,
          e.parent_id,
          e.created_at,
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
      )
      SELECT
        e.id::text AS id,
        e.parent_id::text AS parent_id,
        e.latest_comment_at,
        e.latest_log_at
      FROM probed e
      ORDER BY ${orderBy}
      ${limitOffsetClause}
    `),
  );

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
