import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issueInboxArchives,
  issues,
  issueThreadInteractions,
  type Db,
} from "@paperclipai/db";
import {
  automaticReadRecoveryCleanupCondition,
  directHumanCommentCondition,
  humanCreatedIssueCondition,
  pendingUserRequestInteractionCondition,
  userParticipationActivityCondition,
} from "./issue-participation.js";

/**
 * Local inbox audit actions that do not count as canonical task activity when
 * ranking the Mine inbox. Shared with `issueLatestLogAtExpr` in `issues.ts`.
 */
export const ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS = [
  "issue.read_marked",
  "issue.read_unmarked",
  "issue.inbox_archived",
  "issue.inbox_unarchived",
] as const;

/**
 * Adaptive crossover between per-issue backward `Index Only Scan` lookups on
 * `issue_comments_company_issue_created_at_idx` (~3.5 buffers per eligible
 * issue) and a single company-scoped aggregation over `issue_comments`
 * (~4,600 buffers on a 30k-issue / 185k-comment company). Below 1,200 eligible
 * issues targeted index probes win; above it a single scan avoids tens of
 * thousands of repeated index descents.
 */
const PARTICIPATION_ADAPTIVE_COMMENT_SCAN_THRESHOLD = 1200;

export function inboxArchiveReactivatedCondition(
  companyId: string,
  userId: string,
  ref: { issueId: SQL; status: SQL; completedAt: SQL; archivedAt: SQL },
) {
  return sql<boolean>`(
    EXISTS (
      SELECT 1
      FROM ${issueThreadInteractions}
      WHERE ${issueThreadInteractions.issueId} = ${ref.issueId}
        AND ${issueThreadInteractions.companyId} = ${companyId}
        AND ${issueThreadInteractions.createdAt} > ${ref.archivedAt}
        AND (
          ${issueThreadInteractions.kind} IN (
            'suggest_tasks',
            'ask_user_questions',
            'request_confirmation'
          )
          OR (
            ${ref.status} NOT IN ('done', 'cancelled')
            AND ${pendingUserRequestInteractionCondition(companyId, userId)}
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM ${activityLog}
      WHERE ${activityLog.companyId} = ${companyId}
        AND ${activityLog.entityType} = 'issue'
        AND ${activityLog.entityId} = ${ref.issueId}::text
        AND ${activityLog.action} = 'issue.updated'
        AND ${activityLog.createdAt} > ${ref.archivedAt}
        AND ${activityLog.details}->>'status' IN ('in_review', 'blocked', 'done')
        AND ${activityLog.details}->'_previous'->>'status'
          IS DISTINCT FROM ${activityLog.details}->>'status'
        AND NOT (
          ${activityLog.details}->>'status' = 'done'
          AND ${ref.completedAt} IS NOT NULL
          AND ${ref.archivedAt} >= ${ref.completedAt}
        )
    )
    OR EXISTS (
      SELECT 1
      FROM ${issueComments}
      WHERE ${issueComments.issueId} = ${ref.issueId}
        AND ${issueComments.companyId} = ${companyId}
        AND ${issueComments.createdAt} > ${ref.archivedAt}
        AND ${issueComments.deletedAt} IS NULL
        AND (
          (
            ${issueComments.authorUserId} IS NOT NULL
            AND ${issueComments.authorUserId} <> ${userId}
            AND ${issueComments.authorAgentId} IS NULL
            AND ${issueComments.derivedAuthorAgentId} IS NULL
          )
          OR POSITION(${`](user://${userId})`} IN ${issueComments.body}) > 0
        )
    )
  )`;
}

type ParticipationSortField = "id" | "created" | "updated" | undefined;
type ParticipationSortDir = "asc" | "desc" | undefined;

function buildParticipationOrderSpec(
  sortField: ParticipationSortField,
  sortDir: ParticipationSortDir,
) {
  const orderFor = (alias: "e" | "page"): SQL => {
    const idCol = alias === "e" ? sql`e.id` : sql`page.id`;
    const createdCol = alias === "e" ? sql`e.created_at` : sql`page.created_at`;
    const updatedCol = alias === "e" ? sql`e.updated_at` : sql`page.updated_at`;
    const priorityCol = alias === "e" ? sql`e.priority_rank` : sql`page.priority_rank`;
    const canonicalCol = alias === "e" ? sql`canonical_at` : sql`page.canonical_at`;

    if (sortField === "id") {
      return sortDir === "desc" ? sql`${idCol} DESC` : sql`${idCol} ASC`;
    }
    if (sortField === "created") {
      return sortDir === "asc"
        ? sql`${createdCol} ASC, ${idCol} ASC`
        : sql`${createdCol} DESC, ${idCol} DESC`;
    }
    if (sortField === "updated") {
      return sortDir === "asc"
        ? sql`${canonicalCol} ASC, ${updatedCol} ASC, ${idCol} ASC`
        : sql`${canonicalCol} DESC, ${updatedCol} DESC, ${idCol} DESC`;
    }
    return sql`${priorityCol} ASC, ${canonicalCol} DESC, ${updatedCol} DESC, ${idCol} DESC`;
  };

  return {
    needsCanonicalActivity: sortField !== "id" && sortField !== "created",
    rankedOrderBy: orderFor("e"),
    pageOrderBy: orderFor("page"),
  };
}

export type ParticipationCandidateLastActivity = {
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type ParticipationCandidateSelection = {
  ids: string[];
  lastActivityByIssueId: Map<string, ParticipationCandidateLastActivity> | null;
};

function parseCandidateTimestamp(value: unknown): Date | null {
  if (value == null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const parsed = new Date(String(value));
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

/**
 * Single-query CTE pipeline for `issueService.list` when
 * `touchedCandidates: "participation"` is requested.
 *
 * Scans `issues` once via Hashed SubPlan participation membership, optionally
 * bounds canonical last-activity computation using the `offset + limit`
 * guaranteed-visible unarchived seed rows, and applies archive reactivation
 * lazily behind the outer `LIMIT`/`OFFSET`.
 *
 * When canonical last activity was computed for ranking, also returns the
 * per-issue timestamps so `issueService.list` can skip a redundant
 * `lastActivityStatsForIssues` pass.
 */
export async function selectParticipationCandidates(
  db: Db,
  params: {
    companyId: string;
    touchedByUserId: string;
    inboxArchivedByUserId?: string;
    baseConditions: SQL[];
    priorityOrder: SQL;
    sortField?: ParticipationSortField;
    sortDir?: ParticipationSortDir;
    limit?: number;
    offset: number;
  },
): Promise<ParticipationCandidateSelection> {
  const {
    companyId,
    touchedByUserId,
    inboxArchivedByUserId,
    baseConditions,
    priorityOrder,
    sortField,
    sortDir,
    limit,
    offset,
  } = params;
  const orderSpec = buildParticipationOrderSpec(sortField, sortDir);
  const archiveCte = inboxArchivedByUserId
    ? sql`,
        user_archives AS MATERIALIZED (
          SELECT ${issueInboxArchives.issueId} AS issue_id, ${issueInboxArchives.archivedAt} AS archived_at
          FROM ${issueInboxArchives}
          WHERE ${issueInboxArchives.companyId} = ${companyId}
            AND ${issueInboxArchives.userId} = ${inboxArchivedByUserId}
        )`
    : sql``;
  const archiveFilterClause = inboxArchivedByUserId
    ? sql`WHERE r.archived_at IS NULL
        OR ${inboxArchiveReactivatedCondition(companyId, inboxArchivedByUserId, {
          issueId: sql`r.id`,
          status: sql`r.status`,
          completedAt: sql`r.completed_at`,
          archivedAt: sql`r.archived_at`,
        })}`
    : sql``;
  const limitOffsetClause = sql`${limit !== undefined ? sql`LIMIT ${limit}` : sql``} ${offset > 0 ? sql`OFFSET ${offset}` : sql``}`;

  const baseCtes = sql`
    ext_participants AS MATERIALIZED (
      SELECT DISTINCT id FROM (
        SELECT CASE
          WHEN length(${activityLog.entityId}) = 36
            AND ${activityLog.entityId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN ${activityLog.entityId}::uuid
        END AS id
        FROM ${activityLog}
        WHERE ${userParticipationActivityCondition(companyId, touchedByUserId)}
        UNION ALL
        SELECT ${issueComments.issueId} AS id
        FROM ${issueComments}
        WHERE ${issueComments.companyId} = ${companyId}
          AND ${issueComments.authorUserId} = ${touchedByUserId}
          AND ${directHumanCommentCondition()}
      ) participation_ext
      WHERE id IS NOT NULL
    ),
    pending_req_participants AS MATERIALIZED (
      SELECT DISTINCT ${issueThreadInteractions.issueId} AS id
      FROM ${issueThreadInteractions}
      WHERE ${pendingUserRequestInteractionCondition(companyId, touchedByUserId)}
    )${archiveCte},
    eligible AS MATERIALIZED (
      SELECT
        ${issues.id} AS id,
        ${issues.createdAt} AS created_at,
        ${issues.updatedAt} AS updated_at,
        ${issues.completedAt} AS completed_at,
        ${issues.status} AS status,
        ${priorityOrder} AS priority_rank,
        ${inboxArchivedByUserId ? sql`_mine_arch.archived_at` : sql`NULL::timestamptz`} AS archived_at
      FROM ${issues}
      ${inboxArchivedByUserId ? sql`LEFT JOIN user_archives _mine_arch ON _mine_arch.issue_id = ${issues.id}` : sql``}
      WHERE ${and(...baseConditions)}
        AND (
          (${issues.createdByUserId} = ${touchedByUserId} AND ${humanCreatedIssueCondition()})
          OR ${issues.assigneeUserId} = ${touchedByUserId}
          OR ${issues.id} IN (SELECT id FROM ext_participants)
          OR (
            ${issues.status} NOT IN ('done', 'cancelled')
            AND ${issues.id} IN (SELECT id FROM pending_req_participants)
          )
        )
    )
  `;

  if (!orderSpec.needsCanonicalActivity) {
    const rows = await db.execute(sql<{ id: string }>`
      WITH
        ${baseCtes},
        ranked AS MATERIALIZED (
          SELECT e.id, e.created_at, e.completed_at, e.status, e.archived_at
          FROM eligible e
          ORDER BY ${orderSpec.rankedOrderBy}
        )
      SELECT page.id::text AS id
      FROM (
        SELECT r.id, r.created_at
        FROM ranked r
        ${archiveFilterClause}
        ${limitOffsetClause}
      ) page
      ORDER BY ${orderSpec.pageOrderBy}
    `);
    const resultRows = Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>);
    return {
      ids: (resultRows as Array<{ id: string }>).map((row) => row.id),
      lastActivityByIssueId: null,
    };
  }

  const useCutoff = sortField === "updated" && sortDir !== "asc" && limit !== undefined;
  const pageWindow = limit !== undefined ? offset + limit : 0;
  const canonicalLogFilter = sql`
    ${activityLog.companyId} = ${companyId}
    AND ${activityLog.entityType} = 'issue'
    AND NOT ${automaticReadRecoveryCleanupCondition()}
    AND ${activityLog.action} NOT IN (${sql.join(
      ISSUE_LOCAL_INBOX_ACTIVITY_ACTIONS.map((action) => sql`${action}`),
      sql`, `,
    )})
  `;
  const cutoffCtes = useCutoff
    ? sql`
        seed_top AS (
          SELECT
            e.id,
            GREATEST(
              e.updated_at,
              COALESCE((
                SELECT MAX(${issueComments.createdAt})
                FROM ${issueComments}
                WHERE ${issueComments.companyId} = ${companyId}
                  AND ${issueComments.issueId} = e.id
              ), to_timestamp(0)),
              COALESCE((
                SELECT MAX(${activityLog.createdAt})
                FROM ${activityLog}
                WHERE ${canonicalLogFilter}
                  AND ${activityLog.entityId} = e.id::text
              ), to_timestamp(0))
            ) AS canonical_at
          FROM (
            SELECT id, updated_at
            FROM eligible
            WHERE archived_at IS NULL
            ORDER BY updated_at DESC, id DESC
            LIMIT ${pageWindow}
          ) e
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
        )`
    : sql`
        cutoff AS MATERIALIZED (
          SELECT NULL::timestamptz AS t_cutoff
        )`;

  const rows = await db.execute(sql<{ id: string }>`
    WITH
      ${baseCtes},
      eligible_stats AS MATERIALIZED (
        SELECT count(*)::int AS cnt FROM eligible
      ),
      ${cutoffCtes},
      recent_comments AS MATERIALIZED (
        SELECT
          e.id AS issue_id,
          (
            SELECT MAX(${issueComments.createdAt})
            FROM ${issueComments}
            WHERE ${issueComments.companyId} = ${companyId}
              AND ${issueComments.issueId} = e.id
              AND ${issueComments.createdAt} >= COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)
          ) AS latest_comment_at
        FROM eligible e
        WHERE (SELECT cnt FROM eligible_stats) <= ${PARTICIPATION_ADAPTIVE_COMMENT_SCAN_THRESHOLD}
        UNION ALL
        SELECT
          ${issueComments.issueId} AS issue_id,
          MAX(${issueComments.createdAt}) AS latest_comment_at
        FROM ${issueComments}
        WHERE (SELECT cnt FROM eligible_stats) > ${PARTICIPATION_ADAPTIVE_COMMENT_SCAN_THRESHOLD}
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.createdAt} >= COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)
        GROUP BY ${issueComments.issueId}
      ),
      recent_logs AS MATERIALIZED (
        SELECT
          ${activityLog.entityId} AS entity_id,
          MAX(${activityLog.createdAt}) AS latest_log_at
        FROM ${activityLog}
        WHERE (SELECT t_cutoff FROM cutoff) IS NOT NULL
          AND ${canonicalLogFilter}
          AND ${activityLog.createdAt} >= (SELECT t_cutoff FROM cutoff)
        GROUP BY ${activityLog.entityId}
        UNION ALL
        SELECT
          e.id::text AS entity_id,
          (
            SELECT MAX(${activityLog.createdAt})
            FROM ${activityLog}
            WHERE ${canonicalLogFilter}
              AND ${activityLog.entityId} = e.id::text
          ) AS latest_log_at
        FROM eligible e
        WHERE (SELECT t_cutoff FROM cutoff) IS NULL
      ),
      ranked AS MATERIALIZED (
        SELECT
          e.id,
          e.updated_at,
          e.completed_at,
          e.status,
          e.priority_rank,
          e.archived_at,
          rc.latest_comment_at,
          rl.latest_log_at,
          GREATEST(
            e.updated_at,
            COALESCE(rc.latest_comment_at, to_timestamp(0)),
            COALESCE(rl.latest_log_at, to_timestamp(0))
          ) AS canonical_at
        FROM eligible e
        LEFT JOIN recent_comments rc ON rc.issue_id = e.id AND rc.latest_comment_at IS NOT NULL
        LEFT JOIN recent_logs rl ON rl.entity_id = e.id::text AND rl.latest_log_at IS NOT NULL
        WHERE (SELECT t_cutoff FROM cutoff) IS NULL
           OR GREATEST(e.updated_at, to_timestamp(0)) >= (SELECT t_cutoff FROM cutoff)
           OR rc.latest_comment_at IS NOT NULL
           OR rl.latest_log_at IS NOT NULL
        ORDER BY ${orderSpec.rankedOrderBy}
      )
    SELECT
      page.id::text AS id,
      page.latest_comment_at,
      page.latest_log_at
    FROM (
      SELECT
        r.id,
        r.priority_rank,
        r.canonical_at,
        r.updated_at,
        r.latest_comment_at,
        r.latest_log_at
      FROM ranked r
      ${archiveFilterClause}
      ${limitOffsetClause}
    ) page
    ORDER BY ${orderSpec.pageOrderBy}
  `);
  const resultRows = Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>);
  const typedRows = resultRows as Array<{
    id: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
  }>;
  const lastActivityByIssueId = new Map<string, ParticipationCandidateLastActivity>();
  for (const row of typedRows) {
    lastActivityByIssueId.set(row.id, {
      latestCommentAt: parseCandidateTimestamp(row.latest_comment_at),
      latestLogAt: parseCandidateTimestamp(row.latest_log_at),
    });
  }
  return {
    ids: typedRows.map((row) => row.id),
    lastActivityByIssueId,
  };
}

export async function selectParticipationCandidateIds(
  db: Db,
  params: Parameters<typeof selectParticipationCandidates>[1],
): Promise<string[]> {
  return (await selectParticipationCandidates(db, params)).ids;
}
