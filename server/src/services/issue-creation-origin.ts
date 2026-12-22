import { and, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { activityLog, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";
import {
  buildParticipationOrderSpec,
  canonicalIssueActivityLogFilter,
  type ParticipationSortDir,
  type ParticipationSortField,
} from "./issue-participation-candidates.js";
import { issueComments } from "@paperclipai/db";

// The canonical text of a UUID. Only this form can equal `issues.id::text`.
const CANONICAL_UUID_PATTERN_SQL = sql.raw("'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'");

export function assertValidCreatedFromIssueId(sourceIssueId: string): void {
  if (!isUuidLike(sourceIssueId)) {
    throw unprocessable("createdFromIssueId must be a UUID");
  }
}

function runOriginIssueExpr() {
  return sql`coalesce(
    ${heartbeatRuns.nativeIssueId}::text,
    nullif(${heartbeatRuns.contextSnapshot}->>'issueId', ''),
    nullif(${heartbeatRuns.contextSnapshot}->>'taskId', ''),
    nullif(${heartbeatRuns.contextSnapshot}->>'taskKey', '')
  )`;
}

function buildCreatedFromIdsCtes(companyId: string, sourceIssueId: string): SQL {
  const source = alias(issues, "creation_source_issue");
  const created = alias(issues, "creation_candidate_issue");
  const originExpr = runOriginIssueExpr();
  // Split `IN (source.id::text, source.identifier)` into two direct equality
  // probes evaluated once as MATERIALIZED so PostgreSQL does two exact B-tree
  // probes on `heartbeat_runs_company_origin_issue_idx` instead of scanning
  // all company runs with a post-index join filter twice.
  return sql`
    creation_source AS MATERIALIZED (
      SELECT ${source.id} AS id, ${source.identifier} AS identifier
      FROM ${issues} AS ${source}
      WHERE ${source.id} = ${sourceIssueId}::uuid
        AND ${source.companyId} = ${companyId}::uuid
    ),
    originating_runs AS MATERIALIZED (
      SELECT ${heartbeatRuns.id} AS id
      FROM creation_source
      INNER JOIN ${heartbeatRuns}
        ON ${heartbeatRuns.companyId} = ${companyId}::uuid
        AND ${originExpr} = creation_source.id::text
      UNION
      SELECT ${heartbeatRuns.id} AS id
      FROM creation_source
      INNER JOIN ${heartbeatRuns}
        ON ${heartbeatRuns.companyId} = ${companyId}::uuid
        AND ${originExpr} = creation_source.identifier
      WHERE creation_source.identifier IS NOT NULL
    ),
    created_from_ids AS MATERIALIZED (
      SELECT ${created.id} AS id
      FROM creation_source
      INNER JOIN ${issues} AS ${created}
        ON ${created.companyId} = ${companyId}::uuid
        AND ${created.originIssueId} = creation_source.id
      WHERE ${created.id} <> ${sourceIssueId}::uuid
      UNION
      SELECT ${created.id} AS id
      FROM originating_runs
      INNER JOIN ${issues} AS ${created}
        ON ${created.companyId} = ${companyId}::uuid
        AND ${created.originIssueId} is null and ${created.originRunId} is not null
        AND ${created.originRunId} = originating_runs.id::text
      WHERE ${created.id} <> ${sourceIssueId}::uuid
      UNION
      SELECT ${created.id} AS id
      FROM originating_runs
      INNER JOIN ${activityLog}
        ON ${activityLog.runId} = originating_runs.id
      INNER JOIN ${issues} AS ${created}
        ON ${created.id} = CASE
          WHEN ${activityLog.entityId} ~ ${CANONICAL_UUID_PATTERN_SQL}
          THEN ${activityLog.entityId}::uuid
        END
        AND ${created.id}::text = ${activityLog.entityId}
      WHERE ${activityLog.companyId} = ${companyId}::uuid
        AND ${activityLog.entityType} = 'issue'
        AND ${activityLog.action} IN ('issue.created', 'issue.child_created')
        AND ${created.companyId} = ${companyId}::uuid
        AND ${created.originIssueId} IS NULL
        AND ${created.originRunId} IS NULL
        AND ${created.id} <> ${sourceIssueId}::uuid
    )
  `;
}

/** Creation provenance is independent of the task's current parent or project. */
export function createdFromIssueCondition(companyId: string, sourceIssueId: string) {
  assertValidCreatedFromIssueId(sourceIssueId);
  return sql<boolean>`
    ${issues.id} <> ${sourceIssueId}::uuid
    AND ${issues.id} IN (
      WITH ${buildCreatedFromIdsCtes(companyId, sourceIssueId)}
      SELECT id FROM created_from_ids
    )
  `;
}

export async function selectCreatedFromIssueCandidates(
  db: Db,
  params: {
    companyId: string;
    sourceIssueId: string;
    baseConditions: SQL[];
    priorityOrder: SQL;
    sortField?: ParticipationSortField;
    sortDir?: ParticipationSortDir;
    limit?: number;
    offset: number;
  },
): Promise<{
  ids: string[];
  parentIdByIssueId: Map<string, string | null>;
  lastActivityByIssueId: Map<string, { latestCommentAt: Date | null; latestLogAt: Date | null }> | null;
}> {
  const {
    companyId,
    sourceIssueId,
    baseConditions,
    priorityOrder,
    sortField,
    sortDir,
    limit,
    offset,
  } = params;
  assertValidCreatedFromIssueId(sourceIssueId);

  const orderSpec = buildParticipationOrderSpec(sortField, sortDir);
  const limitOffsetClause = sql`${limit !== undefined ? sql`LIMIT ${limit}` : sql``} ${offset > 0 ? sql`OFFSET ${offset}` : sql``}`;
  const originCtes = buildCreatedFromIdsCtes(companyId, sourceIssueId);

  // Resolve creation-provenance IDs first with a lightweight 3-table query.
  // Most tasks create zero follow-up tasks; returning early skips planning and
  // executing `baseConditions` (including 15-subplan `nonIdleSlackIssueCondition`)
  // and skips `pageQuery` and Wave 3/4 enrichments completely.
  const rawCreatedRows = toArray<{ id: string }>(
    await db.execute(sql`
      WITH ${originCtes}
      SELECT id::text AS id
      FROM created_from_ids
      WHERE id IS NOT NULL
    `),
  );
  if (rawCreatedRows.length === 0) {
    return {
      ids: [],
      parentIdByIssueId: new Map(),
      lastActivityByIssueId: null,
    };
  }
  const candidateIds = rawCreatedRows.map((row) => row.id);

  if (!orderSpec.needsCanonicalActivity) {
    const rows = toArray<{ id: string; parent_id: string | null }>(
      await db.execute(sql`
        WITH
          eligible AS MATERIALIZED (
            SELECT
              ${issues.id} AS id,
              ${issues.parentId} AS parent_id,
              ${issues.createdAt} AS created_at,
              ${issues.updatedAt} AS updated_at,
              ${priorityOrder} AS priority_rank
            FROM ${issues}
            WHERE ${issues.id} = ANY(${sql.param(candidateIds)}::uuid[])
              AND ${and(...baseConditions)}
          )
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

  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);
  const rows = toArray<{
    id: string;
    parent_id: string | null;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>(
    await db.execute(sql`
      WITH
        eligible AS MATERIALIZED (
          SELECT
            ${issues.id} AS id,
            ${issues.parentId} AS parent_id,
            ${issues.createdAt} AS created_at,
            ${issues.updatedAt} AS updated_at,
            ${priorityOrder} AS priority_rank
          FROM ${issues}
          WHERE ${issues.id} = ANY(${sql.param(candidateIds)}::uuid[])
            AND ${and(...baseConditions)}
        ),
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
              AND ${issueComments.createdAt} > e.updated_at
            ORDER BY ${issueComments.createdAt} DESC
            LIMIT 1
          ) lc ON TRUE
          LEFT JOIN LATERAL (
            SELECT ${activityLog.createdAt} AS latest_log_at
            FROM ${activityLog}
            WHERE ${canonicalLogFilter}
              AND ${activityLog.entityId} = e.id::text
              AND ${activityLog.createdAt} > e.updated_at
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
      ORDER BY ${orderSpec.rankedOrderBy}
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
