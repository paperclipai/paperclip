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
  directHumanCommentIndexPrefixCondition,
  directHumanCommentPostIndexCondition,
  humanCreatedIssueCondition,
  pendingUserRequestInteractionCondition,
  userParticipationActivityCondition,
} from "./issue-participation.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";
import {
  buildParticipationCutoffCtes,
  nonNegativeIntSqlLiteral,
  positiveIntSqlLiteral,
} from "./issue-participation-cutoff.js";
import { buildUnreadParticipationBaseCtesSql } from "./issue-unread-participation-ctes.js";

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
 * Partial-index-aligned issue activity predicate matching
 * `activity_log_company_issue_created_idx` without touching `activity_log.details`
 * (avoiding out-of-line `pg_toast` reads during company-wide recent-cutoff scans).
 */
export function indexedIssueActivityLogFilter(companyId: string): SQL {
  return sql`
    ${activityLog.companyId} = ${companyId}
    AND ${activityLog.entityType} = 'issue'
    AND ${activityLog.action} NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')
  `;
}

/**
 * Literal-action SQL predicate matching canonical issue activity log entries.
 * Inlining the four local-inbox action literals lets PostgreSQL prove partial-index
 * eligibility even under `DATABASE_PREPARED_STATEMENTS=true` (`force_generic_plan`).
 */
export function canonicalIssueActivityLogFilter(companyId: string): SQL {
  return sql`
    ${indexedIssueActivityLogFilter(companyId)}
    AND NOT ${automaticReadRecoveryCleanupCondition()}
  `;
}

/**
 * Adaptive crossover between per-issue backward `LATERAL ... LIMIT 1` probes
 * (`issue_comments_company_issue_created_at_idx` and
 * `activity_log_company_entity_created_idx`, which do zero heap fetches when an
 * issue has no activity `>= t_cutoff`) and a company-scoped cutoff scan.
 * Below 3,000 remaining eligible issues, targeted per-issue probes avoid
 * scanning tens or hundreds of thousands of unrelated company comments and
 * activity logs; above it, a user with >3,000 participated issues typically has
 * a very recent `t_cutoff`, so a bounded company scan wins.
 */
export const PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD = 3000;
export const PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING = 300;
export const PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP = 2500;
export const PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP = 10000;

const pgInputIsValidSupportByDb = new WeakMap<object, Promise<boolean>>();

export async function supportsPgInputIsValid(db: Db): Promise<boolean> {
  const key = db as unknown as object;
  let cached = pgInputIsValidSupportByDb.get(key);
  if (!cached) {
    cached = Promise.resolve()
      .then(async () => {
        const rows = await db.execute(sql<{ version_num: string }>`SELECT current_setting('server_version_num') AS version_num`);
        const first = toArray<{ version_num?: string }>(rows)[0];
        const versionNum = Number.parseInt(String(first?.version_num ?? ""), 10);
        return Number.isFinite(versionNum) && versionNum >= 160000;
      })
      .catch(() => false);
    pgInputIsValidSupportByDb.set(key, cached);
  }
  return cached;
}

export function lowercaseUuidTextCondition(expr: SQL, usePgInputIsValid: boolean): SQL {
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
 * Builds bounded recent-activity CTEs for `remaining_eligible` issues when
 * `t_cutoff` is known and `remaining_eligible` exceeds
 * `PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING`.
 *
 * Each company-wide index scan (`issue_comments_company_created_at_idx` and
 * `activity_log_company_issue_created_idx`) is strictly bounded to
 * `PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP + 1` rows in a materialized CTE so
 * PostgreSQL never scans unbounded company history and never pushes `re.id`
 * down into an O(N) Nested Loop under generic prepared plans.
 *
 * `recent_company_logs_scan` uses `indexedIssueActivityLogFilter` so unrelated
 * company-wide `issue.recovery_action_resolved` rows never detoast
 * `activity_log.details`; `canonicalLogFilter` (which refines
 * `indexedIssueActivityLogFilter`) is verified via primary key only for rows
 * that match `remaining_eligible` and carry `action = 'issue.recovery_action_resolved'`.
 * When `scanCap` overflows while distinct matched `remaining_eligible` rows stay
 * within `PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP`, matches strictly newer than the
 * scan watermark (`MIN(created_at)`) remain available in `recent_comments_agg` /
 * `recent_logs_agg` (`use_partial_comments` / `use_partial_logs`) so callers that
 * opt in can skip per-issue LATERAL lookups for those issues and bound remaining
 * probes to `created_at <= watermark`.
 */
export function buildBoundedRecentCutoffCtes(
  companyId: string,
  canonicalLogFilter: SQL,
  options?: {
    enforceUpperBound?: boolean;
    scanCap?: number;
    enablePartialWatermark?: boolean;
    parameterizeScanLimit?: boolean;
  },
): SQL {
  const adaptiveThresholdSql = positiveIntSqlLiteral(PARTICIPATION_ADAPTIVE_PROBE_THRESHOLD);
  const minRemainingSql = positiveIntSqlLiteral(PARTICIPATION_BOUNDED_CUTOFF_MIN_REMAINING);
  const rowCapSql = positiveIntSqlLiteral(PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP);
  const rowCapProbeLimitSql = positiveIntSqlLiteral(PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP + 1);
  const scanCap = options?.scanCap ?? PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP;
  const scanCapSql = positiveIntSqlLiteral(scanCap);
  const scanCapProbeLimitSql = options?.parameterizeScanLimit
    ? sql`${scanCap + 1}`
    : positiveIntSqlLiteral(scanCap + 1);
  const enablePartialWatermark = options?.enablePartialWatermark === true;
  const indexedLogFilter = indexedIssueActivityLogFilter(companyId);
  const upperBoundClause = options?.enforceUpperBound === false
    ? sql``
    : sql`AND (SELECT cnt FROM remaining_stats) <= ${adaptiveThresholdSql}`;
  const commentsJoinScanBound = enablePartialWatermark
    ? sql``
    : sql`WHERE (SELECT count(*) FROM recent_company_comments_scan) <= ${scanCapSql}`;
  const logsJoinScanBound = enablePartialWatermark
    ? sql``
    : sql`WHERE (SELECT count(*) FROM recent_company_logs_scan) <= ${scanCapSql}`;
  const partialCommentsFlagExpr = enablePartialWatermark
    ? sql`(SELECT cnt FROM remaining_stats) > ${minRemainingSql}
            ${upperBoundClause}
            AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
            AND (SELECT count(*) FROM recent_company_comments_scan) > ${scanCapSql}
            AND (SELECT count(*) FROM recent_company_comments) <= ${rowCapSql}`
    : sql`false`;
  const partialLogsFlagExpr = enablePartialWatermark
    ? sql`(SELECT cnt FROM remaining_stats) > ${minRemainingSql}
            ${upperBoundClause}
            AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
            AND (SELECT count(*) FROM recent_company_logs_scan) > ${scanCapSql}
            AND (SELECT count(*) FROM recent_company_logs) <= ${rowCapSql}`
    : sql`false`;
  return sql`
      remaining_stats AS MATERIALIZED (
        SELECT count(*)::int AS cnt FROM remaining_eligible
      ),
      recent_company_comments_scan AS MATERIALIZED (
        SELECT
          ${issueComments.id} AS id,
          ${issueComments.issueId} AS issue_id,
          ${issueComments.createdAt} AS created_at
        FROM ${issueComments}
        WHERE (SELECT cnt FROM remaining_stats) > ${minRemainingSql}
          ${upperBoundClause}
          AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
          AND ${issueComments.companyId} = ${companyId}
          AND ${issueComments.createdAt} >= (SELECT t_cutoff FROM cutoff)
        ORDER BY ${issueComments.createdAt} DESC
        LIMIT ${scanCapProbeLimitSql}
      ),
      recent_company_comments AS MATERIALIZED (
        SELECT
          c.issue_id,
          MAX(c.created_at) AS latest_comment_at
        FROM recent_company_comments_scan c
        INNER JOIN remaining_eligible re ON re.id = c.issue_id
        ${commentsJoinScanBound}
        GROUP BY c.issue_id
        LIMIT ${rowCapProbeLimitSql}
      ),
      recent_company_logs_scan AS MATERIALIZED (
        SELECT
          ${activityLog.id} AS id,
          ${activityLog.entityId} AS entity_id,
          ${activityLog.action} AS action,
          ${activityLog.createdAt} AS created_at
        FROM ${activityLog}
        WHERE (SELECT cnt FROM remaining_stats) > ${minRemainingSql}
          ${upperBoundClause}
          AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
          AND ${indexedLogFilter}
          AND ${activityLog.createdAt} >= (SELECT t_cutoff FROM cutoff)
        ORDER BY ${activityLog.createdAt} DESC
        LIMIT ${scanCapProbeLimitSql}
      ),
      recent_company_logs AS MATERIALIZED (
        SELECT
          matched.entity_id,
          MAX(matched.created_at) AS latest_log_at
        FROM (
          SELECT
            al.id,
            al.entity_id,
            al.action,
            al.created_at
          FROM recent_company_logs_scan al
          INNER JOIN remaining_eligible re ON re.id::text = al.entity_id
          ${logsJoinScanBound}
          OFFSET 0
        ) matched
        WHERE CASE
          WHEN matched.action = 'issue.recovery_action_resolved' THEN EXISTS (
            SELECT 1
            FROM ${activityLog}
            WHERE ${activityLog.id} = matched.id
              AND ${canonicalLogFilter}
          )
          ELSE true
        END
        GROUP BY matched.entity_id
        LIMIT ${rowCapProbeLimitSql}
      ),
      recent_cutoff_flags AS MATERIALIZED (
        SELECT
          (SELECT cnt FROM remaining_stats) > ${minRemainingSql}
            ${upperBoundClause}
            AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
            AND (SELECT count(*) FROM recent_company_comments_scan) <= ${scanCapSql}
            AND (SELECT count(*) FROM recent_company_comments) <= ${rowCapSql} AS use_recent_comments,
          ${partialCommentsFlagExpr} AS use_partial_comments,
          (SELECT MIN(created_at) FROM recent_company_comments_scan) AS comments_watermark,
          (SELECT cnt FROM remaining_stats) > ${minRemainingSql}
            ${upperBoundClause}
            AND (SELECT t_cutoff FROM cutoff) IS NOT NULL
            AND (SELECT count(*) FROM recent_company_logs_scan) <= ${scanCapSql}
            AND (SELECT count(*) FROM recent_company_logs) <= ${rowCapSql} AS use_recent_logs,
          ${partialLogsFlagExpr} AS use_partial_logs,
          (SELECT MIN(created_at) FROM recent_company_logs_scan) AS logs_watermark
      ),
      recent_comments_agg AS MATERIALIZED (
        SELECT issue_id, latest_comment_at
        FROM recent_company_comments
        WHERE (SELECT use_recent_comments FROM recent_cutoff_flags)
          OR (
            (SELECT use_partial_comments FROM recent_cutoff_flags)
            AND (SELECT comments_watermark FROM recent_cutoff_flags) IS NOT NULL
            AND latest_comment_at > (SELECT comments_watermark FROM recent_cutoff_flags)
          )
      ),
      recent_logs_agg AS MATERIALIZED (
        SELECT entity_id, latest_log_at
        FROM recent_company_logs
        WHERE (SELECT use_recent_logs FROM recent_cutoff_flags)
          OR (
            (SELECT use_partial_logs FROM recent_cutoff_flags)
            AND (SELECT logs_watermark FROM recent_cutoff_flags) IS NOT NULL
            AND latest_log_at > (SELECT logs_watermark FROM recent_cutoff_flags)
          )
      )`;
}

function archiveReactivationInteractionPredicate(
  companyId: string,
  userId: string,
  statusExpr: SQL,
) {
  return sql`(
    ${issueThreadInteractions.kind} IN (
      'suggest_tasks',
      'ask_user_questions',
      'request_confirmation'
    )
    OR (
      ${statusExpr} NOT IN ('done', 'cancelled')
      AND ${pendingUserRequestInteractionCondition(companyId, userId)}
    )
  )`;
}

function archiveReactivationStatusLogFilter(companyId: string) {
  return sql`${activityLog.companyId} = ${companyId}
    AND ${activityLog.entityType} = 'issue'
    AND ${activityLog.action} = 'issue.updated'
    AND (${activityLog.details}->>'status') IN ('in_review', 'blocked', 'done')
    AND (${activityLog.details}->'_previous'->>'status')
      IS DISTINCT FROM (${activityLog.details}->>'status')`;
}

function archiveReactivationDoneAllowedCondition(archivedAtExpr: SQL, completedAtExpr: SQL) {
  return sql`(${completedAtExpr} IS NULL OR ${archivedAtExpr} < ${completedAtExpr})`;
}

function archiveReactivationOtherHumanCommentFilter(companyId: string, userId: string) {
  return sql`${issueComments.companyId} = ${companyId}
    AND ${issueComments.deletedAt} IS NULL
    AND ${issueComments.authorUserId} IS NOT NULL
    AND ${issueComments.authorUserId} <> ${userId}
    AND ${issueComments.authorAgentId} IS NULL
    AND ${issueComments.derivedAuthorAgentId} IS NULL`;
}

function archiveReactivationUserMentionFilter(companyId: string, userId: string) {
  return sql`${issueComments.companyId} = ${companyId}
    AND ${issueComments.deletedAt} IS NULL
    AND POSITION('](user://' IN ${issueComments.body}) > 0
    AND POSITION(${`](user://${userId})`} IN ${issueComments.body}) > 0`;
}

function inboxArchiveReactivationBranchConditions(
  companyId: string,
  userId: string,
  ref: { issueId: SQL; status: SQL; completedAt: SQL; archivedAt: SQL },
): readonly [SQL, SQL, SQL, SQL] {
  return [
    sql`EXISTS (
      SELECT 1
      FROM ${issueThreadInteractions}
      WHERE ${issueThreadInteractions.issueId} = ${ref.issueId}
        AND ${issueThreadInteractions.companyId} = ${companyId}
        AND ${issueThreadInteractions.createdAt} > ${ref.archivedAt}
        AND ${archiveReactivationInteractionPredicate(companyId, userId, ref.status)}
    )`,
    sql`EXISTS (
      SELECT 1
      FROM ${activityLog}
      WHERE ${archiveReactivationStatusLogFilter(companyId)}
        AND ${activityLog.entityId} = ${ref.issueId}::text
        AND ${activityLog.createdAt} > ${ref.archivedAt}
        AND (
          (${activityLog.details}->>'status') <> 'done'
          OR ${archiveReactivationDoneAllowedCondition(ref.archivedAt, ref.completedAt)}
        )
    )`,
    sql`EXISTS (
      SELECT 1
      FROM ${issueComments}
      WHERE ${archiveReactivationOtherHumanCommentFilter(companyId, userId)}
        AND ${issueComments.issueId} = ${ref.issueId}
        AND ${issueComments.createdAt} > ${ref.archivedAt}
    )`,
    sql`EXISTS (
      SELECT 1
      FROM ${issueComments}
      WHERE ${archiveReactivationUserMentionFilter(companyId, userId)}
        AND ${issueComments.issueId} = ${ref.issueId}
        AND ${issueComments.createdAt} > ${ref.archivedAt}
    )`,
  ];
}

export function inboxArchiveReactivatedCondition(
  companyId: string,
  userId: string,
  ref: { issueId: SQL; status: SQL; completedAt: SQL; archivedAt: SQL },
) {
  const [interaction, statusLog, otherHumanComment, userMention] =
    inboxArchiveReactivationBranchConditions(companyId, userId, ref);
  return sql<boolean>`(${interaction} OR ${statusLog} OR ${otherHumanComment} OR ${userMention})`;
}

export type ParticipationSortField = "id" | "created" | "updated" | undefined;
export type ParticipationSortDir = "asc" | "desc" | undefined;

export function buildParticipationOrderSpec(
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

export type ParticipationCandidateArchiveRow = {
  issueId: string;
  archivedAt: Date;
  archivedByActorType: "user" | "agent";
  archivedByAgentId: string | null;
  archivedByRunId: string | null;
};

export type ParticipationCandidateSelection = {
  ids: string[];
  parentIdByIssueId: Map<string, string | null>;
  lastActivityByIssueId: Map<string, ParticipationCandidateLastActivity> | null;
  archivedIssueIds: string[] | null;
  archiveRowsByIssueId: Map<string, ParticipationCandidateArchiveRow> | null;
};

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
    unreadOnly?: boolean;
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
    unreadOnly = false,
    inboxArchivedByUserId,
    baseConditions,
    priorityOrder,
    sortField,
    sortDir,
    limit,
    offset,
  } = params;
  const usePgInputIsValid = await supportsPgInputIsValid(db);
  const orderSpec = buildParticipationOrderSpec(sortField, sortDir);
  const archiveCte = inboxArchivedByUserId
    ? sql`,
        user_archives AS MATERIALIZED (
          SELECT
            ${issueInboxArchives.issueId} AS issue_id,
            ${issueInboxArchives.archivedAt} AS archived_at,
            ${issueInboxArchives.archivedByActorType} AS archived_by_actor_type,
            ${issueInboxArchives.archivedByAgentId} AS archived_by_agent_id,
            ${issueInboxArchives.archivedByRunId} AS archived_by_run_id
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
  const limitClause =
    limit !== undefined
      ? limit > 0
        ? sql`LIMIT ${positiveIntSqlLiteral(limit)}`
        : sql`LIMIT 0`
      : sql``;
  const offsetClause = offset > 0 ? sql`OFFSET ${nonNegativeIntSqlLiteral(offset)}` : sql``;
  const limitOffsetClause = sql`${limitClause} ${offsetClause}`;

  const baseCtes = unreadOnly
    ? buildUnreadParticipationBaseCtesSql({
        companyId,
        touchedByUserId,
        inboxArchivedByUserId,
        usePgInputIsValid,
        archiveCte,
        baseConditions,
        priorityOrder,
      })
    : sql`
    direct_issue_participants AS MATERIALIZED (
      SELECT DISTINCT id, id::text AS id_text FROM (
        SELECT ${issues.id} AS id
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.createdByUserId} = ${touchedByUserId}
          AND ${humanCreatedIssueCondition()}
        UNION ALL
        SELECT ${issues.id} AS id
        FROM ${issues}
        WHERE ${issues.companyId} = ${companyId}
          AND ${issues.assigneeUserId} = ${touchedByUserId}
      ) direct_rows
    ),
    activity_log_participant_ids AS MATERIALIZED (
      SELECT CASE
        WHEN ${lowercaseUuidTextCondition(sql`al.entity_id`, usePgInputIsValid)}
        THEN al.entity_id::uuid
      END AS id
      FROM (
        SELECT DISTINCT ${activityLog.entityId} AS entity_id
        FROM ${activityLog}
        WHERE ${userParticipationActivityCondition(companyId, touchedByUserId)}
      ) al
      WHERE NOT EXISTS (
        SELECT 1
        FROM direct_issue_participants dip
        WHERE dip.id_text = al.entity_id
      )
    ),
    fast_participant_ids AS MATERIALIZED (
      SELECT DISTINCT id FROM (
        SELECT id FROM direct_issue_participants
        UNION ALL
        SELECT id FROM activity_log_participant_ids WHERE id IS NOT NULL
        UNION ALL
        SELECT i.id AS id
        FROM ${issueThreadInteractions}
        INNER JOIN ${issues} i
          ON i.id = ${issueThreadInteractions.issueId}
          AND i.company_id = ${companyId}
        WHERE ${pendingUserRequestInteractionCondition(companyId, touchedByUserId)}
          AND i.status NOT IN ('done', 'cancelled')
      ) raw_fast_participants
    ),
    participant_ids AS MATERIALIZED (
      SELECT id FROM fast_participant_ids
      UNION
      SELECT ${issueComments.issueId} AS id
      FROM ${issueComments}
      WHERE ${issueComments.companyId} = ${companyId}
        AND ${issueComments.authorUserId} = ${touchedByUserId}
        AND ${directHumanCommentIndexPrefixCondition()}
        AND NOT EXISTS (
          SELECT 1
          FROM fast_participant_ids fp
          WHERE fp.id = ${issueComments.issueId}
        )
        AND ${directHumanCommentPostIndexCondition()}
    )${archiveCte},
    eligible AS MATERIALIZED (
      SELECT
        ${issues.id} AS id,
        ${issues.parentId} AS parent_id,
        ${issues.createdAt} AS created_at,
        ${issues.updatedAt} AS updated_at,
        ${issues.completedAt} AS completed_at,
        ${issues.status} AS status,
        ${priorityOrder} AS priority_rank,
        ${inboxArchivedByUserId ? sql`_mine_arch.archived_at` : sql`NULL::timestamptz`} AS archived_at
      FROM ${issues}
      ${inboxArchivedByUserId ? sql`LEFT JOIN user_archives _mine_arch ON _mine_arch.issue_id = ${issues.id}` : sql``}
      WHERE ${issues.id} = ANY(ARRAY(SELECT id FROM participant_ids))
        AND ${and(...baseConditions)}
    )
  `;

  const archivePageSelect = inboxArchivedByUserId
    ? sql`,
      _pa.archived_at AS archived_at,
      _pa.archived_by_actor_type AS archived_by_actor_type,
      _pa.archived_by_agent_id::text AS archived_by_agent_id,
      _pa.archived_by_run_id::text AS archived_by_run_id`
    : sql`,
      NULL::timestamptz AS archived_at,
      NULL::text AS archived_by_actor_type,
      NULL::text AS archived_by_agent_id,
      NULL::text AS archived_by_run_id`;
  const archivePageJoin = inboxArchivedByUserId
    ? sql`LEFT JOIN user_archives _pa ON _pa.issue_id = page.id`
    : sql``;

  const buildArchiveRowsMap = (
    typedRows: Array<{
      id: string;
      has_archive: boolean;
      archived_at: Date | string | null;
      archived_by_actor_type: string | null;
      archived_by_agent_id: string | null;
      archived_by_run_id: string | null;
    }>,
  ): Map<string, ParticipationCandidateArchiveRow> | null => {
    if (!inboxArchivedByUserId) return null;
    const map = new Map<string, ParticipationCandidateArchiveRow>();
    for (const row of typedRows) {
      if (row.has_archive !== true) continue;
      const archivedAt = parseSqlTimestamp(row.archived_at);
      if (!archivedAt) continue;
      map.set(row.id, {
        issueId: row.id,
        archivedAt,
        archivedByActorType: row.archived_by_actor_type === "agent" ? "agent" : "user",
        archivedByAgentId: row.archived_by_agent_id ?? null,
        archivedByRunId: row.archived_by_run_id ?? null,
      });
    }
    return map;
  };

  if (!orderSpec.needsCanonicalActivity) {
    const rows = await db.execute(sql<{
      id: string;
      parent_id: string | null;
      has_archive: boolean;
      archived_at: Date | string | null;
      archived_by_actor_type: string | null;
      archived_by_agent_id: string | null;
      archived_by_run_id: string | null;
    }>`
      WITH
        ${baseCtes},
        ranked AS MATERIALIZED (
          SELECT e.id, e.parent_id, e.created_at, e.completed_at, e.status, e.archived_at
          FROM eligible e
          ORDER BY ${orderSpec.rankedOrderBy}
        )
      SELECT
        page.id::text AS id,
        page.parent_id::text AS parent_id,
        page.has_archive${archivePageSelect}
      FROM (
        SELECT r.id, r.parent_id, r.created_at, (r.archived_at IS NOT NULL) AS has_archive
        FROM ranked r
        ${archiveFilterClause}
        ${limitOffsetClause}
      ) page
      ${archivePageJoin}
      ORDER BY ${orderSpec.pageOrderBy}
    `);
    const resultRows = Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>);
    const typedRows = resultRows as Array<{
      id: string;
      parent_id: string | null;
      has_archive: boolean;
      archived_at: Date | string | null;
      archived_by_actor_type: string | null;
      archived_by_agent_id: string | null;
      archived_by_run_id: string | null;
    }>;
    return {
      ids: typedRows.map((row) => row.id),
      parentIdByIssueId: new Map(typedRows.map((row) => [row.id, row.parent_id ?? null])),
      lastActivityByIssueId: null,
      archivedIssueIds: inboxArchivedByUserId
        ? typedRows.filter((row) => row.has_archive === true).map((row) => row.id)
        : null,
      archiveRowsByIssueId: buildArchiveRowsMap(typedRows),
    };
  }

  const pageWindow = limit !== undefined ? Math.max(0, Math.trunc(offset + limit)) : 0;
  const useUpdatedCutoff = sortField === "updated" && sortDir !== "asc" && limit !== undefined && pageWindow > 0;
  const usePriorityCutoff = sortField === undefined && limit !== undefined && pageWindow > 0;
  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);
  const cutoffCtes = buildParticipationCutoffCtes({
    companyId,
    canonicalLogFilter,
    useUpdatedCutoff,
    usePriorityCutoff,
    pageWindow,
  });

  const priorityRangeGuard = usePriorityCutoff
    ? inboxArchivedByUserId
      ? sql`AND ((SELECT boundary_rank FROM priority_bounds) IS NULL OR e.priority_rank <= (SELECT boundary_rank FROM priority_bounds))`
      : sql`AND ((SELECT boundary_rank FROM priority_bounds) IS NULL OR e.priority_rank = (SELECT boundary_rank FROM priority_bounds))`
    : sql``;
  const hasAboveBoundaryRemaining = usePriorityCutoff && Boolean(inboxArchivedByUserId);
  const aboveBoundaryExpr = hasAboveBoundaryRemaining
    ? sql`COALESCE(e.priority_rank < (SELECT boundary_rank FROM priority_bounds), false)`
    : sql`false`;
  const effectiveCutoffExpr = hasAboveBoundaryRemaining
    ? sql`CASE WHEN ${aboveBoundaryExpr} THEN '-infinity'::timestamptz ELSE COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz) END`
    : sql`COALESCE((SELECT t_cutoff FROM cutoff), '-infinity'::timestamptz)`;

  const earlyArchiveBranches = inboxArchivedByUserId
    ? inboxArchiveReactivationBranchConditions(companyId, inboxArchivedByUserId, {
        issueId: sql`ea.id`,
        status: sql`ea.status`,
        completedAt: sql`ea.completed_at`,
        archivedAt: sql`ea.archived_at`,
      })
    : null;
  const earlyArchiveCtes = earlyArchiveBranches
    ? sql`,
      early_archived AS MATERIALIZED (
        SELECT e.id, e.status, e.completed_at, e.archived_at
        FROM eligible e
        WHERE e.archived_at IS NOT NULL
          ${priorityRangeGuard}
          AND (
            (SELECT t_cutoff FROM cutoff) IS NULL
            ${usePriorityCutoff ? sql`OR ${aboveBoundaryExpr}` : sql``}
            OR e.archived_at >= (SELECT t_cutoff FROM cutoff)
          )
      ),
      early_reactivated AS MATERIALIZED (
        SELECT ea.id FROM early_archived ea WHERE ${earlyArchiveBranches[0]}
        UNION
        SELECT ea.id FROM early_archived ea WHERE ${earlyArchiveBranches[1]}
        UNION
        SELECT ea.id FROM early_archived ea WHERE ${earlyArchiveBranches[2]}
        UNION
        SELECT ea.id FROM early_archived ea WHERE ${earlyArchiveBranches[3]}
      )`
    : sql``;

  const remainingVisibilityGuard = inboxArchivedByUserId
    ? sql`AND (
        e.archived_at IS NULL
        OR (
          (SELECT t_cutoff FROM cutoff) IS NOT NULL
          ${usePriorityCutoff ? sql`AND NOT ${aboveBoundaryExpr}` : sql``}
          AND e.archived_at < (SELECT t_cutoff FROM cutoff)
        )
        OR e.id IN (SELECT er.id FROM early_reactivated er)
      )`
    : sql``;

  const remainingNeedsArchiveCheckExpr = inboxArchivedByUserId
    ? sql`(e.archived_at IS NOT NULL AND (SELECT t_cutoff FROM cutoff) IS NOT NULL ${usePriorityCutoff ? sql`AND NOT ${aboveBoundaryExpr}` : sql``} AND e.archived_at < (SELECT t_cutoff FROM cutoff))`
    : sql`false`;

  const finalArchiveFilterClause = inboxArchivedByUserId
    ? sql`WHERE NOT r.needs_archive_check
        OR ${inboxArchiveReactivatedCondition(companyId, inboxArchivedByUserId, {
          issueId: sql`r.id`,
          status: sql`r.status`,
          completedAt: sql`r.completed_at`,
          archivedAt: sql`r.archived_at`,
        })}`
    : sql``;

  const rows = await db.execute(sql<{
    id: string;
    parent_id: string | null;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
    has_archive: boolean;
    archived_at: Date | string | null;
    archived_by_actor_type: string | null;
    archived_by_agent_id: string | null;
    archived_by_run_id: string | null;
  }>`
    WITH
      ${baseCtes},
      ${cutoffCtes}${earlyArchiveCtes},
      remaining_eligible AS MATERIALIZED (
        SELECT
          e.id,
          e.parent_id,
          e.updated_at,
          e.completed_at,
          e.status,
          e.priority_rank,
          e.archived_at,
          ${remainingNeedsArchiveCheckExpr} AS needs_archive_check
        FROM eligible e
        WHERE e.id NOT IN (SELECT s.id FROM seed_top s WHERE s.id IS NOT NULL)
          ${priorityRangeGuard}
          ${remainingVisibilityGuard}
        ORDER BY e.id
      ),
      ${buildBoundedRecentCutoffCtes(companyId, canonicalLogFilter, {
        enforceUpperBound: false,
        enablePartialWatermark: true,
        scanCap: useUpdatedCutoff
          ? PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP
          : PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP,
      })},
      remaining_probed AS (
        SELECT
          e.id,
          e.parent_id,
          e.updated_at,
          e.completed_at,
          e.status,
          e.priority_rank,
          e.archived_at,
          e.needs_archive_check,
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
          ${hasAboveBoundaryRemaining ? sql`AND NOT ${aboveBoundaryExpr}` : sql``}
          AND rc.issue_id = e.id
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ((NOT (SELECT use_recent_comments FROM recent_cutoff_flags) AND rc.latest_comment_at IS NULL)${hasAboveBoundaryRemaining ? sql` OR ${aboveBoundaryExpr}` : sql``})
            AND ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = e.id
            AND ${issueComments.createdAt} >= ${effectiveCutoffExpr}
            AND (
              NOT (SELECT use_partial_comments FROM recent_cutoff_flags)
              ${hasAboveBoundaryRemaining ? sql`OR ${aboveBoundaryExpr}` : sql``}
              OR (SELECT comments_watermark FROM recent_cutoff_flags) IS NULL
              OR ${issueComments.createdAt} <= (SELECT comments_watermark FROM recent_cutoff_flags)
            )
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN recent_logs_agg rl
          ON ((SELECT use_recent_logs FROM recent_cutoff_flags) OR (SELECT use_partial_logs FROM recent_cutoff_flags))
          ${hasAboveBoundaryRemaining ? sql`AND NOT ${aboveBoundaryExpr}` : sql``}
          AND rl.entity_id = e.id::text
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ((NOT (SELECT use_recent_logs FROM recent_cutoff_flags) AND rl.latest_log_at IS NULL)${hasAboveBoundaryRemaining ? sql` OR ${aboveBoundaryExpr}` : sql``})
            AND ${canonicalLogFilter}
            AND ${activityLog.entityId} = e.id::text
            AND ${activityLog.createdAt} >= ${effectiveCutoffExpr}
            AND (
              NOT (SELECT use_partial_logs FROM recent_cutoff_flags)
              ${hasAboveBoundaryRemaining ? sql`OR ${aboveBoundaryExpr}` : sql``}
              OR (SELECT logs_watermark FROM recent_cutoff_flags) IS NULL
              OR ${activityLog.createdAt} <= (SELECT logs_watermark FROM recent_cutoff_flags)
            )
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
        WHERE (
            (SELECT t_cutoff FROM cutoff) IS NULL
            ${hasAboveBoundaryRemaining ? sql`OR ${aboveBoundaryExpr}` : sql``}
            OR GREATEST(e.updated_at, to_timestamp(0)) >= (SELECT t_cutoff FROM cutoff)
            OR rc.latest_comment_at IS NOT NULL
            OR lc.latest_comment_at IS NOT NULL
            OR rl.latest_log_at IS NOT NULL
            OR ll.latest_log_at IS NOT NULL
          )
      ),
      ranked AS MATERIALIZED (
        SELECT e.*
        FROM (
          SELECT
            s.id,
            s.parent_id,
            s.updated_at,
            s.completed_at,
            s.status,
            s.priority_rank,
            s.archived_at,
            false AS needs_archive_check,
            s.latest_comment_at,
            s.latest_log_at,
            s.canonical_at
          FROM seed_top s
          UNION ALL
          SELECT
            rp.id,
            rp.parent_id,
            rp.updated_at,
            rp.completed_at,
            rp.status,
            rp.priority_rank,
            rp.archived_at,
            rp.needs_archive_check,
            rp.latest_comment_at,
            rp.latest_log_at,
            rp.canonical_at
          FROM remaining_probed rp
        ) e
        ORDER BY ${orderSpec.rankedOrderBy}
      )
    SELECT
      page.id::text AS id,
      page.parent_id::text AS parent_id,
      page.latest_comment_at,
      page.latest_log_at,
      page.has_archive${archivePageSelect}
    FROM (
      SELECT
        r.id,
        r.parent_id,
        r.priority_rank,
        r.canonical_at,
        r.updated_at,
        r.latest_comment_at,
        r.latest_log_at,
        (r.archived_at IS NOT NULL) AS has_archive
      FROM ranked r
      ${finalArchiveFilterClause}
      ${limitOffsetClause}
    ) page
    ${archivePageJoin}
    ORDER BY ${orderSpec.pageOrderBy}
  `);
  const resultRows = Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>);
  const typedRows = resultRows as Array<{
    id: string;
    parent_id: string | null;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
    has_archive: boolean;
    archived_at: Date | string | null;
    archived_by_actor_type: string | null;
    archived_by_agent_id: string | null;
    archived_by_run_id: string | null;
  }>;
  const lastActivityByIssueId = new Map<string, ParticipationCandidateLastActivity>();
  const parentIdByIssueId = new Map<string, string | null>();
  for (const row of typedRows) {
    lastActivityByIssueId.set(row.id, {
      latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
      latestLogAt: parseSqlTimestamp(row.latest_log_at),
    });
    parentIdByIssueId.set(row.id, row.parent_id ?? null);
  }
  return {
    ids: typedRows.map((row) => row.id),
    parentIdByIssueId,
    lastActivityByIssueId,
    archivedIssueIds: inboxArchivedByUserId
      ? typedRows.filter((row) => row.has_archive === true).map((row) => row.id)
      : null,
    archiveRowsByIssueId: buildArchiveRowsMap(typedRows),
  };
}

export async function selectParticipationCandidateIds(
  db: Db,
  params: Parameters<typeof selectParticipationCandidates>[1],
): Promise<string[]> {
  return (await selectParticipationCandidates(db, params)).ids;
}
