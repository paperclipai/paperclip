import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { canonicalIssueActivityLogFilter } from "./issue-participation-candidates.js";
import { parseSqlTimestamp } from "./issue-comment-stats.js";
import {
  taskSearchCtes,
  taskSearchDirectScoreExpr,
  taskSearchIdentStarts,
  taskSearchIssueTerms,
  taskSearchScore,
  taskSearchTermMatch,
  taskSearchTitleTerms,
  type TaskSearch,
} from "./task-search.js";
import { visibleIssueCondition } from "./issue-visibility.js";

export type SearchCandidateLastActivity = {
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

export type SearchCandidateSelection = {
  ids: string[];
  lastActivityByIssueId: Map<string, SearchCandidateLastActivity>;
};

const RARE_TOKEN_PROBE_CAP = 500;

function toArray<T>(rows: unknown): T[] {
  return (Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>)) as T[];
}

/**
 * For multi-token Tier 3 searches (`n >= 2`), probe each token with a bounded
 * `LIMIT` across `issues`, `issue_comments`, and `issue_documents`. If ANY
 * token is uncapped (`<= RARE_TOKEN_PROBE_CAP` rows in each source), its exact
 * matching issue-ID union (plus any `identStarts` matches) is a proven superset
 * of every literal match, letting Tier 3 skip scanning tens of thousands of
 * comments for common sibling tokens (e.g. "repair").
 *
 * Returns `undefined` when every token exceeds the cap (fall back to full Tier 3).
 */
async function probeRareTokenCandidateSuperset(
  db: Db,
  companyId: string,
  taskSearch: TaskSearch,
): Promise<string[] | undefined> {
  const n = taskSearch.tokens.length;
  if (n < 2) return undefined;
  const issueTerms = taskSearchIssueTerms(taskSearch);
  const identStarts = taskSearchIdentStarts(taskSearch);
  const capPlusOne = RARE_TOKEN_PROBE_CAP + 1;

  // Probe all tokens in one parallel wave per table using GIN trigram indexes.
  // Each branch stops after `RARE_TOKEN_PROBE_CAP + 1` rows.
  const tokenBranches = Array.from({ length: n }, (_, index) => sql`
    (SELECT ${index}::int AS ord, 'i'::text AS src, issues.id::text AS id
     FROM ${issues}
     WHERE ${issues.companyId} = ${companyId}
       AND ${visibleIssueCondition()}
       AND ${issueTerms[index]!}
     LIMIT ${capPlusOne})
    UNION ALL
    (SELECT ${index}::int AS ord, 'c'::text AS src, c.issue_id::text AS id
     FROM issue_comments c
     WHERE c.company_id = ${companyId}
       AND c.deleted_at IS NULL
       AND ${taskSearchTermMatch(sql`c.body`, taskSearch, index)}
     LIMIT ${capPlusOne})
    UNION ALL
    (SELECT ${index}::int AS ord, 'd'::text AS src, d.issue_id::text AS id
     FROM issue_documents d
     JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
     WHERE d.company_id = ${companyId}
       AND (${taskSearchTermMatch(sql`body.title`, taskSearch, index)}
            OR ${taskSearchTermMatch(sql`body.latest_body`, taskSearch, index)})
     LIMIT ${capPlusOne})
  `);

  const [probeRows, identRows] = await Promise.all([
    db.execute(sql.join(tokenBranches, sql` UNION ALL `)),
    db.execute(sql`
      SELECT ${issues.id}::text AS id
      FROM ${issues}
      WHERE ${issues.companyId} = ${companyId}
        AND ${visibleIssueCondition()}
        AND ${identStarts}
      LIMIT ${capPlusOne}
    `),
  ]);

  const identList = toArray<{ id: string }>(identRows);
  if (identList.length > RARE_TOKEN_PROBE_CAP) return undefined;

  const perToken = Array.from({ length: n }, () => ({
    counts: { i: 0, c: 0, d: 0 },
    ids: new Set<string>(),
  }));
  for (const row of toArray<{ ord: number; src: "i" | "c" | "d"; id: string }>(probeRows)) {
    const bucket = perToken[Number(row.ord)];
    if (!bucket) continue;
    bucket.counts[row.src] += 1;
    bucket.ids.add(row.id);
  }

  let bestIds: Set<string> | null = null;
  for (const bucket of perToken) {
    if (
      bucket.counts.i <= RARE_TOKEN_PROBE_CAP &&
      bucket.counts.c <= RARE_TOKEN_PROBE_CAP &&
      bucket.counts.d <= RARE_TOKEN_PROBE_CAP
    ) {
      if (bestIds === null || bucket.ids.size < bestIds.size) {
        bestIds = bucket.ids;
      }
    }
  }
  if (bestIds === null) return undefined;

  for (const row of identList) bestIds.add(row.id);
  return [...bestIds];
}

type SearchPageRow = {
  id: string;
  latest_comment_at: Date | string | null;
  latest_log_at: Date | string | null;
};

/**
 * Reduces a scored candidate CTE to at most `limit` page rows entirely inside
 * PostgreSQL:
 * 1. `band_cut` uses `FETCH FIRST (offset + limit) ROWS WITH TIES` over the
 *    `(score[, priority_rank])` prefix so rows strictly below the cutoff band
 *    are never probed for canonical activity or transmitted to Node.
 * 2. When `requireFullWindow` is true (Tier 1 / Tier 2) and fewer than
 *    `offset + limit` rows matched, activity probing is skipped completely so
 *    the caller can fall through to the next tier at zero probe cost.
 * 3. For descending canonical activity, `seed_probed` probes at most
 *    `offset + limit` rows, derives `t_cutoff` across the boundary tie band,
 *    and `rest_probed` skips quiet boundary rows via backward index scans with
 *    `created_at > t_cutoff`.
 */
async function executeSearchTierPage(
  db: Db,
  params: {
    companyId: string;
    leadingWithClause: SQL;
    scoredBody: SQL;
    includePriority: boolean;
    ascendingActivity: boolean;
    limit: number;
    offset: number;
    requireFullWindow: boolean;
  },
): Promise<SearchPageRow[]> {
  const {
    companyId,
    leadingWithClause,
    scoredBody,
    includePriority,
    ascendingActivity,
    limit,
    offset,
    requireFullWindow,
  } = params;
  const pageWindow = offset + limit;
  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);
  const bandOrder = includePriority
    ? sql`score DESC, priority_rank ASC`
    : sql`score DESC`;
  const finalBandOrder = includePriority
    ? sql`p.score DESC, p.priority_rank ASC`
    : sql`p.score DESC`;
  const offsetClause = offset > 0 ? sql`OFFSET ${offset}` : sql``;

  if (ascendingActivity) {
    const fullWindowGuard = requireFullWindow
      ? sql`WHERE (SELECT count(*)::int FROM band_cut) >= ${pageWindow}`
      : sql``;
    return toArray<SearchPageRow>(
      await db.execute(sql`
        ${leadingWithClause}
        scored AS MATERIALIZED (${scoredBody}),
        band_cut AS MATERIALIZED (
          SELECT id, updated_at, priority_rank, score
          FROM scored
          ORDER BY ${bandOrder}
          FETCH FIRST ${pageWindow} ROWS WITH TIES
        )
        SELECT
          p.id::text AS id,
          p.latest_comment_at,
          p.latest_log_at
        FROM (
          SELECT
            b.id,
            b.updated_at,
            b.priority_rank,
            b.score,
            lc.latest_comment_at,
            ll.latest_log_at,
            GREATEST(
              b.updated_at,
              COALESCE(lc.latest_comment_at, to_timestamp(0)),
              COALESCE(ll.latest_log_at, to_timestamp(0))
            ) AS canonical_at
          FROM band_cut b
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
          ${fullWindowGuard}
        ) p
        ORDER BY ${finalBandOrder}, p.canonical_at ASC, p.updated_at ASC, p.id ASC
        LIMIT ${limit}
        ${offsetClause}
      `),
    );
  }

  const boundaryMatch = includePriority
    ? sql`score = (SELECT cut_score FROM cutoff_band) AND priority_rank = (SELECT cut_priority FROM cutoff_band)`
    : sql`score = (SELECT cut_score FROM cutoff_band)`;
  const seedWindowGuard = requireFullWindow
    ? sql`(SELECT cut_score FROM cutoff_band) IS NOT NULL AND r.rn <= ${pageWindow}`
    : sql`r.rn <= ${pageWindow}`;

  return toArray<SearchPageRow>(
    await db.execute(sql`
      ${leadingWithClause}
      scored AS MATERIALIZED (${scoredBody}),
      band_cut AS MATERIALIZED (
        SELECT id, updated_at, priority_rank, score
        FROM scored
        ORDER BY ${bandOrder}
        FETCH FIRST ${pageWindow} ROWS WITH TIES
      ),
      ranked_band AS MATERIALIZED (
        SELECT
          id,
          updated_at,
          priority_rank,
          score,
          row_number() OVER (
            ORDER BY ${bandOrder}, updated_at DESC, id DESC
          ) AS rn
        FROM band_cut
      ),
      cutoff_band AS MATERIALIZED (
        SELECT score AS cut_score, priority_rank AS cut_priority
        FROM ranked_band
        WHERE rn = ${pageWindow}
      ),
      seed_probed AS MATERIALIZED (
        SELECT
          r.id,
          r.updated_at,
          r.priority_rank,
          r.score,
          lc.latest_comment_at,
          ll.latest_log_at,
          GREATEST(
            r.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          ) AS canonical_at
        FROM ranked_band r
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = r.id
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.entityId} = r.id::text
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
        WHERE ${seedWindowGuard}
      ),
      boundary_cutoff AS MATERIALIZED (
        SELECT MIN(canonical_at) AS t_cutoff
        FROM seed_probed
        WHERE ${boundaryMatch}
      ),
      rest_probed AS (
        SELECT
          r.id,
          r.updated_at,
          r.priority_rank,
          r.score,
          lc.latest_comment_at,
          ll.latest_log_at,
          GREATEST(
            r.updated_at,
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          ) AS canonical_at
        FROM ranked_band r
        LEFT JOIN LATERAL (
          SELECT ${issueComments.createdAt} AS latest_comment_at
          FROM ${issueComments}
          WHERE ${issueComments.companyId} = ${companyId}
            AND ${issueComments.issueId} = r.id
            AND ${issueComments.createdAt} > (SELECT t_cutoff FROM boundary_cutoff)
          ORDER BY ${issueComments.createdAt} DESC
          LIMIT 1
        ) lc ON TRUE
        LEFT JOIN LATERAL (
          SELECT ${activityLog.createdAt} AS latest_log_at
          FROM ${activityLog}
          WHERE ${canonicalLogFilter}
            AND ${activityLog.entityId} = r.id::text
            AND ${activityLog.createdAt} > (SELECT t_cutoff FROM boundary_cutoff)
          ORDER BY ${activityLog.createdAt} DESC
          LIMIT 1
        ) ll ON TRUE
        WHERE r.rn > ${pageWindow}
          AND (SELECT t_cutoff FROM boundary_cutoff) IS NOT NULL
          AND (lc.latest_comment_at IS NOT NULL OR ll.latest_log_at IS NOT NULL)
      )
      SELECT
        p.id::text AS id,
        p.latest_comment_at,
        p.latest_log_at
      FROM (
        SELECT id, updated_at, priority_rank, score, latest_comment_at, latest_log_at, canonical_at
        FROM seed_probed
        UNION ALL
        SELECT id, updated_at, priority_rank, score, latest_comment_at, latest_log_at, canonical_at
        FROM rest_probed
      ) p
      ORDER BY ${finalBandOrder}, p.canonical_at DESC, p.updated_at DESC, p.id DESC
      LIMIT ${limit}
      ${offsetClause}
    `),
  );
}

/**
 * Tiered Top-K search candidate selector for `issueService.list` when `q` is
 * present, `limit` is bounded, and `-score` is the primary sort key.
 *
 * `taskSearchScore` uses strictly disjoint 1,000-point bands (with max bonus
 * `COMPANY_SEARCH_MAX_TOKENS * 10 + 40 = 120 < 1000`):
 * - Tier 1 (`ident_exact`, `ident_starts`, or all tokens in `title`): score `>= 4000`
 * - Tier 2 (all tokens across `title` / `identifier` / `description`): score `>= 3000`
 * - Tier 3 (comments, documents, or fuzzy title fallback): score `< 3000`
 *
 * Therefore, if Tier 1 already yields `>= offset + limit` rows matching
 * `baseConditions`, no description detoast, comment scan, document scan, or
 * fuzzy fallback can change the page. If Tier 1 + Tier 2 yields `>= offset + limit`,
 * no comment/document/fuzzy scan is needed. Only when fewer than `offset + limit`
 * rows match directly on `issues` does Tier 3 run the full bitmask-intersected
 * `taskSearchCtes`.
 *
 * All score-band reduction, boundary tie-group `t_cutoff` pruning, and final
 * pagination execute inside PostgreSQL so each tier transfers at most `limit`
 * rows to Node.
 */
export async function selectSearchCandidatePage(
  db: Db,
  params: {
    companyId: string;
    taskSearch: TaskSearch;
    baseConditions: SQL[];
    priorityOrder: SQL;
    sortField?: "updated" | undefined;
    sortDir?: "asc" | "desc" | undefined;
    limit: number;
    offset: number;
  },
): Promise<SearchCandidateSelection> {
  const {
    companyId,
    taskSearch,
    baseConditions,
    priorityOrder,
    sortField,
    sortDir,
    limit,
    offset,
  } = params;

  if (taskSearch.tokens.length === 0) {
    return { ids: [], lastActivityByIssueId: new Map() };
  }

  const whereClause = and(...baseConditions);
  const identStarts = taskSearchIdentStarts(taskSearch);
  const titleTerms = taskSearchTitleTerms(taskSearch);
  const issueTerms = taskSearchIssueTerms(taskSearch);
  const includePriority = sortField !== "updated";
  const ascendingActivity = sortField === "updated" && sortDir === "asc";

  // Tier 1: title + identifier only (keeps WHERE strictly on GIN-indexable
  // ILIKE predicates — `identStarts` already covers `identExact`; zero
  // description detoasting, zero issue_comments/documents scans).
  let pageRows = await executeSearchTierPage(db, {
    companyId,
    leadingWithClause: sql`WITH`,
    scoredBody: sql`
      SELECT
        ${issues.id} AS id,
        ${issues.updatedAt} AS updated_at,
        (${priorityOrder})::int AS priority_rank,
        ${taskSearchDirectScoreExpr(taskSearch, "title")} AS score
      FROM ${issues}
      WHERE ${whereClause}
        AND (
          ${identStarts}
          OR (${sql.join(titleTerms, sql` AND `)})
        )
    `,
    includePriority,
    ascendingActivity,
    limit,
    offset,
    requireFullWindow: true,
  });

  // Tier 2: include description (still zero issue_comments/documents scans).
  if (pageRows.length < limit) {
    pageRows = await executeSearchTierPage(db, {
      companyId,
      leadingWithClause: sql`WITH`,
      scoredBody: sql`
        SELECT
          ${issues.id} AS id,
          ${issues.updatedAt} AS updated_at,
          (${priorityOrder})::int AS priority_rank,
          ${taskSearchDirectScoreExpr(taskSearch, "issue")} AS score
        FROM ${issues}
        WHERE ${whereClause}
          AND (
            ${identStarts}
            OR (${sql.join(issueTerms, sql` AND `)})
          )
      `,
      includePriority,
      ascendingActivity,
      limit,
      offset,
      requireFullWindow: true,
    });
  }

  // Tier 3: full search (comments, documents, and fuzzy fallback).
  // For multi-token queries, first check if any single token is rare (<= 500
  // matches per source) so we avoid scanning tens of thousands of comments for
  // common sibling tokens.
  if (pageRows.length < limit) {
    const literalCandidateIds = await probeRareTokenCandidateSuperset(db, companyId, taskSearch);
    const priorityFromMatched = sql`CASE m.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
    const searchCtes = taskSearchCtes(companyId, taskSearch, true, whereClause, undefined, {
      includeDisplayStatus: false,
      scopeFilter: whereClause,
      literalCandidateIds,
    });
    pageRows = await executeSearchTierPage(db, {
      companyId,
      leadingWithClause: sql`${searchCtes},`,
      scoredBody: sql`
        SELECT
          m.id AS id,
          m.updated_at AS updated_at,
          (${priorityFromMatched})::int AS priority_rank,
          ${taskSearchScore(taskSearch)} AS score
        FROM matched m
      `,
      includePriority,
      ascendingActivity,
      limit,
      offset,
      requireFullWindow: false,
    });
  }

  const lastActivityByIssueId = new Map<string, SearchCandidateLastActivity>();
  for (const row of pageRows) {
    lastActivityByIssueId.set(row.id, {
      latestCommentAt: parseSqlTimestamp(row.latest_comment_at),
      latestLogAt: parseSqlTimestamp(row.latest_log_at),
    });
  }
  return {
    ids: pageRows.map((row) => row.id),
    lastActivityByIssueId,
  };
}
