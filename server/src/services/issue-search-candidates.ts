import { and, sql, type SQL } from "drizzle-orm";
import {
  activityLog,
  issueComments,
  issues,
  type Db,
} from "@paperclipai/db";
import { canonicalIssueActivityLogFilter } from "./issue-participation-candidates.js";
import { parseSqlTimestamp, toArray } from "./issue-comment-stats.js";
import {
  computeFuzzyTrgmThreshold,
  probeBroadTaskSearchContext,
  probeRareTokenCandidateSuperset,
  taskSearchAny,
  taskSearchBitmaskOf,
  taskSearchContextMaskQueries,
  taskSearchCtes,
  taskSearchDirectScoreExpr,
  taskSearchFuzzyCondition,
  taskSearchIdentStarts,
  taskSearchIssueBitmask,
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
  lastActivityByIssueId: Map<string, SearchCandidateLastActivity> | null;
};

const RARE_TOKEN_PROBE_CAP = 150;
const ORDER_CUTOFF_REMAINING_CAP = 1000;
const ORDER_PREFIX_BATCH_MAX = 500;
const ORDER_PREFIX_BATCH_MIN = 200;

export type SearchCandidateCaps = {
  rareTokenProbeCap?: number;
  cutoffRemainingCap?: number;
  prefixBatchMax?: number;
  prefixBatchMin?: number;
};

async function runInSearchReadTransaction<T>(
  db: Db,
  taskSearch: TaskSearch,
  run: (execDb: Db, useFuzzyTrgmPrefilter: boolean, inTransaction: boolean) => Promise<T>,
): Promise<T> {
  if (typeof db.transaction !== "function") {
    return run(db, false, false);
  }
  const fuzzyThreshold = computeFuzzyTrgmThreshold(taskSearch);
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL random_page_cost = 2.0`);
      if (fuzzyThreshold !== null) {
        await tx.execute(sql.raw(`SET LOCAL pg_trgm.word_similarity_threshold = ${fuzzyThreshold.toFixed(2)}`));
      }
      return run(tx as unknown as Db, fuzzyThreshold !== null, true);
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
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

type OrderSeedRow = {
  id: string;
  created_at_text: string;
};

type SearchOrderSortField = "created" | "id";

function buildSearchOrderSpec(
  sortField: SearchOrderSortField,
  sortDir: "asc" | "desc" | undefined,
) {
  // Matches `issueListOrderBy` defaults in `issues.ts`:
  // `id` defaults to ASC unless `desc`; `created` defaults to DESC unless `asc`.
  const descending = sortField === "id" ? sortDir === "desc" : sortDir !== "asc";
  const orderByIssues = sortField === "id"
    ? (descending ? sql`${issues.id} DESC` : sql`${issues.id} ASC`)
    : (descending ? sql`${issues.createdAt} DESC, ${issues.id} DESC` : sql`${issues.createdAt} ASC, ${issues.id} ASC`);
  const orderByRow = sortField === "id"
    ? (descending ? sql`id DESC` : sql`id ASC`)
    : (descending ? sql`created_at DESC, id DESC` : sql`created_at ASC, id ASC`);

  const cutoffCondition = (cutoff: OrderSeedRow, inclusive: boolean): SQL => {
    const idCmp = descending
      ? (inclusive ? sql`${issues.id} >= ${cutoff.id}::uuid` : sql`${issues.id} > ${cutoff.id}::uuid`)
      : (inclusive ? sql`${issues.id} <= ${cutoff.id}::uuid` : sql`${issues.id} < ${cutoff.id}::uuid`);
    if (sortField === "id") return idCmp;
    return descending
      ? sql`(${issues.createdAt} >= ${cutoff.created_at_text}::timestamptz AND (${issues.createdAt} > ${cutoff.created_at_text}::timestamptz OR ${idCmp}))`
      : sql`(${issues.createdAt} <= ${cutoff.created_at_text}::timestamptz AND (${issues.createdAt} < ${cutoff.created_at_text}::timestamptz OR ${idCmp}))`;
  };

  return { orderByIssues, orderByRow, cutoffCondition };
}

function buildCandidateContextMatchCtes(
  companyId: string,
  taskSearch: TaskSearch,
  candidateIssuesCte: SQL,
): SQL {
  const n = taskSearch.tokens.length;
  const fullTokenMask = (1 << n) - 1;
  const identBit = 1 << n;
  const commentBitmask = taskSearchBitmaskOf(
    taskSearch.patterns.map((_, index) => taskSearchTermMatch(sql`c.body`, taskSearch, index)),
  );
  const documentBitmask = taskSearchBitmaskOf(
    taskSearch.patterns.map((_, index) => sql`(${taskSearchTermMatch(sql`body.title`, taskSearch, index)} OR ${taskSearchTermMatch(sql`body.latest_body`, taskSearch, index)})`),
  );
  return sql`
    candidate_issues AS MATERIALIZED (${candidateIssuesCte}),
    needs_context AS MATERIALIZED (
      SELECT id, issue_mask FROM candidate_issues
      WHERE (issue_mask & ${fullTokenMask}) <> ${fullTokenMask} AND (issue_mask & ${identBit}) = 0
    ),
    comment_masks AS MATERIALIZED (
      SELECT c.issue_id AS id, bit_or(${commentBitmask})::int AS mask
      FROM issue_comments c JOIN needs_context nc ON nc.id = c.issue_id
      WHERE c.company_id = ${companyId} AND c.deleted_at IS NULL
      GROUP BY c.issue_id
    ),
    document_masks AS MATERIALIZED (
      SELECT d.issue_id AS id, bit_or(${documentBitmask})::int AS mask
      FROM issue_documents d
      JOIN needs_context nc ON nc.id = d.issue_id
      JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
      WHERE d.company_id = ${companyId}
      GROUP BY d.issue_id
    ),
    matched_remaining AS (
      SELECT id FROM candidate_issues
      WHERE (issue_mask & ${fullTokenMask}) = ${fullTokenMask} OR (issue_mask & ${identBit}) <> 0
      UNION
      SELECT nc.id FROM needs_context nc
      LEFT JOIN comment_masks cm ON cm.id = nc.id
      LEFT JOIN document_masks dm ON dm.id = nc.id
      WHERE ((nc.issue_mask | COALESCE(cm.mask, 0) | COALESCE(dm.mask, 0)) & ${fullTokenMask}) = ${fullTokenMask}
    )
  `;
}

async function selectLiteralOrFuzzyOrderPage(
  db: Db,
  params: {
    whereClause: SQL;
    literalMatchesCtes: SQL;
    fuzzy: { allowed: boolean; predicate: SQL<boolean> };
    hasKnownLiteralMatch: boolean;
    orderByRow: SQL;
    limit: number;
    offsetClause: SQL;
  },
): Promise<SearchCandidateSelection> {
  const { whereClause, literalMatchesCtes, fuzzy, hasKnownLiteralMatch, orderByRow, limit, offsetClause } = params;
  if (hasKnownLiteralMatch || !fuzzy.allowed) {
    const rows = toArray<{ id: string }>(
      await db.execute(sql`
        ${literalMatchesCtes}
        SELECT id::text AS id FROM literal_matches
        ORDER BY ${orderByRow} LIMIT ${limit} ${offsetClause}
      `),
    );
    return { ids: rows.map((row) => row.id), lastActivityByIssueId: null };
  }
  const rows = toArray<{ id: string }>(
    await db.execute(sql`
      ${literalMatchesCtes},
      fuzzy_matches AS (
        SELECT ${issues.id} AS id, ${issues.createdAt} AS created_at
        FROM ${issues}
        WHERE NOT EXISTS (SELECT 1 FROM literal_matches) AND ${whereClause} AND ${fuzzy.predicate}
      )
      SELECT id::text AS id FROM (
        SELECT id, created_at FROM literal_matches
        UNION ALL
        SELECT id, created_at FROM fuzzy_matches
      ) matched_rows
      ORDER BY ${orderByRow} LIMIT ${limit} ${offsetClause}
    `),
  );
  return { ids: rows.map((row) => row.id), lastActivityByIssueId: null };
}

/**
 * Top-K candidate selector for `issueService.list` when `q` is present and
 * `sortField` is `"created"` or `"id"` (pure sort-order ranking without score
 * tiering or canonical last-activity subqueries).
 */
async function selectSearchOrderCandidatePage(
  db: Db,
  params: {
    companyId: string;
    taskSearch: TaskSearch;
    baseConditions: SQL[];
    sortField: SearchOrderSortField;
    sortDir?: "asc" | "desc";
    limit: number;
    offset: number;
    caps?: SearchCandidateCaps;
  },
): Promise<SearchCandidateSelection> {
  const { companyId, taskSearch, baseConditions, sortField, sortDir, limit, offset, caps } = params;
  const n = taskSearch.tokens.length;
  if (n === 0) return { ids: [], lastActivityByIssueId: null };

  const cutoffRemainingCap = caps?.cutoffRemainingCap ?? ORDER_CUTOFF_REMAINING_CAP;
  const rareTokenProbeCap = caps?.rareTokenProbeCap ?? RARE_TOKEN_PROBE_CAP;
  const prefixBatchMax = caps?.prefixBatchMax ?? ORDER_PREFIX_BATCH_MAX;
  const prefixBatchMin = caps?.prefixBatchMin ?? ORDER_PREFIX_BATCH_MIN;
  const pageWindow = offset + limit;
  const whereClause = sql`${issues.companyId} = ${companyId} AND ${visibleIssueCondition()}${baseConditions.length > 0 ? sql` AND (${and(...baseConditions)})` : sql``}`;
  const identStarts = taskSearchIdentStarts(taskSearch);
  const titleTerms = taskSearchTitleTerms(taskSearch);
  const issueTerms = taskSearchIssueTerms(taskSearch);
  const issueBitmask = taskSearchIssueBitmask(taskSearch);
  const orderSpec = buildSearchOrderSpec(sortField, sortDir);
  const offsetClause = offset > 0 ? sql`OFFSET ${offset}` : sql``;

  return runInSearchReadTransaction(db, taskSearch, async (execDb, useFuzzyTrgmPrefilter, inTransaction) => {
    const fuzzy = taskSearchFuzzyCondition(taskSearch, { useTrgmPrefilter: useFuzzyTrgmPrefilter });

    // Atomically probes non-seed rows strictly ahead of `cutoff` and, when
    // `<= cutoffRemainingCap`, evaluates literal match + merges with
    // `seedRows` in one snapshot/round-trip. Returns `null` on overflow.
    const resolveWithinCutoff = async (seedRows: readonly OrderSeedRow[]): Promise<string[] | null> => {
      const cutoff = seedRows[seedRows.length - 1]!;
      const seedIds = seedRows.map((row) => row.id);
      const matchCtes = buildCandidateContextMatchCtes(
        companyId,
        taskSearch,
        sql`
          SELECT ${issues.id} AS id, ${issueBitmask} AS issue_mask
          FROM remaining_probe rp JOIN ${issues} ON ${issues.id} = rp.id
          WHERE ${issues.companyId} = ${companyId}
            AND (SELECT cnt FROM probe_stats) <= ${cutoffRemainingCap}
        `,
      );
      const rows = toArray<{ overflowed: boolean; id: string | null }>(
        await execDb.execute(sql`
          WITH
            remaining_probe AS MATERIALIZED (
              SELECT ${issues.id} AS id FROM ${issues}
              WHERE ${whereClause}
                AND ${orderSpec.cutoffCondition(cutoff, false)}
                AND NOT (${issues.id} = ANY(${sql.param(seedIds)}::uuid[]))
              LIMIT ${cutoffRemainingCap + 1}
            ),
            probe_stats AS MATERIALIZED (SELECT count(*)::int AS cnt FROM remaining_probe),
            ${matchCtes},
            combined AS (
              SELECT id FROM matched_remaining
              UNION
              SELECT unnest(${sql.param(seedIds)}::uuid[]) AS id
            )
          SELECT overflowed, id::text AS id FROM (
            SELECT false AS overflowed, page.id, page.created_at FROM (
              SELECT ${issues.id} AS id, ${issues.createdAt} AS created_at
              FROM combined JOIN ${issues} ON ${issues.id} = combined.id
              WHERE ${issues.companyId} = ${companyId}
                AND (SELECT cnt FROM probe_stats) <= ${cutoffRemainingCap}
              ORDER BY ${orderSpec.orderByIssues} LIMIT ${limit} ${offsetClause}
            ) page
            UNION ALL
            SELECT true AS overflowed, NULL::uuid AS id, NULL::timestamptz AS created_at
            WHERE (SELECT cnt FROM probe_stats) > ${cutoffRemainingCap}
          ) result
          ORDER BY overflowed DESC, ${orderSpec.orderByRow}
        `),
      );
      if (rows.some((row) => row.overflowed)) return null;
      return rows.filter((row): row is { overflowed: boolean; id: string } => row.id !== null).map((row) => row.id);
    };

    const runFuzzyOnly = async (): Promise<SearchCandidateSelection> => {
      const fuzzyRows = toArray<{ id: string }>(
        await execDb.execute(sql`
          SELECT ${issues.id}::text AS id FROM ${issues}
          WHERE ${whereClause} AND ${fuzzy.predicate}
          ORDER BY ${orderSpec.orderByIssues} LIMIT ${limit} ${offsetClause}
        `),
      );
      return { ids: fuzzyRows.map((row) => row.id), lastActivityByIssueId: null };
    };

    // Stage 1: Title + identifier seed (zero description detoast, zero comment/doc scans).
    const titleSeed = toArray<OrderSeedRow>(
      await execDb.execute(sql`
        SELECT ${issues.id}::text AS id, ${issues.createdAt}::text AS created_at_text
        FROM ${issues}
        WHERE ${whereClause} AND (${identStarts} OR (${sql.join(titleTerms, sql` AND `)}))
        ORDER BY ${orderSpec.orderByIssues} LIMIT ${pageWindow}
      `),
    );

    let titleCutoff: OrderSeedRow | undefined;
    if (titleSeed.length === pageWindow) {
      titleCutoff = titleSeed[pageWindow - 1]!;
      const resolved = await resolveWithinCutoff(titleSeed);
      if (resolved !== null) return { ids: resolved, lastActivityByIssueId: null };
    }

    // If titleSeed didn't fill the page window, run the cheap single-column GIN
    // rare-token probe BEFORE scanning descriptions: selective terms resolve in
    // a single GIN probe without detoasting descriptions.
    let literalCandidateIds: string[] | undefined;
    let probedBeforeStage2 = false;
    if (!titleCutoff) {
      probedBeforeStage2 = true;
      literalCandidateIds = await probeRareTokenCandidateSuperset(execDb, companyId, taskSearch, {
        allowSingleToken: true,
        issueScopeFilter: whereClause,
        probeCap: rareTokenProbeCap,
        inTransaction,
      });
      if (literalCandidateIds !== undefined) {
        if (literalCandidateIds.length === 0) {
          return titleSeed.length === 0 && fuzzy.allowed ? runFuzzyOnly() : { ids: [], lastActivityByIssueId: null };
        }
        if (n === 1) {
          return selectLiteralOrFuzzyOrderPage(execDb, {
            whereClause,
            literalMatchesCtes: sql`
              WITH literal_matches AS MATERIALIZED (
                SELECT ${issues.id} AS id, ${issues.createdAt} AS created_at FROM ${issues}
                WHERE ${whereClause} AND ${issues.id} = ANY(${sql.param(literalCandidateIds)}::uuid[])
              )
            `,
            fuzzy,
            hasKnownLiteralMatch: titleSeed.length > 0,
            orderByRow: orderSpec.orderByRow,
            limit,
            offsetClause,
          });
        }
      }
    }

    // Stage 2: Title + identifier + description seed, bounded by `titleCutoff` when available.
    // Skip when Stage 3 already pruned to a small candidate set.
    let issueSeed: OrderSeedRow[] = [];
    if (literalCandidateIds === undefined) {
      issueSeed = toArray<OrderSeedRow>(
        await execDb.execute(sql`
          SELECT ${issues.id}::text AS id, ${issues.createdAt}::text AS created_at_text
          FROM ${issues}
          WHERE ${whereClause}
            ${titleCutoff ? sql`AND ${orderSpec.cutoffCondition(titleCutoff, true)}` : sql``}
            AND (${identStarts} OR (${sql.join(issueTerms, sql` AND `)}))
          ORDER BY ${orderSpec.orderByIssues} LIMIT ${pageWindow}
        `),
      );

      if (issueSeed.length === pageWindow && (!titleCutoff || issueSeed[pageWindow - 1]!.id !== titleCutoff.id)) {
        const resolved = await resolveWithinCutoff(issueSeed);
        if (resolved !== null) return { ids: resolved, lastActivityByIssueId: null };
      }
    }

    const bestSeed = issueSeed.length >= titleSeed.length ? issueSeed : titleSeed;
    const hasKnownLiteralMatch = bestSeed.length > 0;
    const cutoff = bestSeed.length === pageWindow ? bestSeed[pageWindow - 1]! : undefined;
    const cutoffInclusive = cutoff ? orderSpec.cutoffCondition(cutoff, true) : undefined;
    const scopedFilter = cutoffInclusive ? sql`(${whereClause}) AND ${cutoffInclusive}` : whereClause;

    // Stage 3: Bounded per-token cardinality probe across issues/comments/documents.
    if (!probedBeforeStage2) {
      literalCandidateIds = await probeRareTokenCandidateSuperset(execDb, companyId, taskSearch, {
        allowSingleToken: true,
        issueScopeFilter: scopedFilter,
        probeCap: rareTokenProbeCap,
        inTransaction,
      });
    }

    if (literalCandidateIds !== undefined) {
      if (literalCandidateIds.length === 0) {
        return !hasKnownLiteralMatch && fuzzy.allowed ? runFuzzyOnly() : { ids: [], lastActivityByIssueId: null };
      }
      // Single-token probe already proves exact literal membership before `whereClause`.
      if (n === 1) {
        return selectLiteralOrFuzzyOrderPage(execDb, {
          whereClause,
          literalMatchesCtes: sql`
            WITH literal_matches AS MATERIALIZED (
              SELECT ${issues.id} AS id, ${issues.createdAt} AS created_at FROM ${issues}
              WHERE ${scopedFilter} AND ${issues.id} = ANY(${sql.param(literalCandidateIds)}::uuid[])
            )
          `,
          fuzzy,
          hasKnownLiteralMatch,
          orderByRow: orderSpec.orderByRow,
          limit,
          offsetClause,
        });
      }
    } else if (!cutoff && pageWindow <= prefixBatchMax / 2) {
      // Stage 3b: Every token is common and no direct-issue cutoff exists (e.g.
      // common comment-only term). Check a leading sort-order prefix batch atomically.
      const prefixCap = Math.min(prefixBatchMax, Math.max(pageWindow * 8, prefixBatchMin));
      const prefixMatchCtes = buildCandidateContextMatchCtes(
        companyId,
        taskSearch,
        sql`
          SELECT ${issues.id} AS id, ${issueBitmask} AS issue_mask
          FROM prefix_ids pi JOIN ${issues} ON ${issues.id} = pi.id
          WHERE ${issues.companyId} = ${companyId}
        `,
      );
      const prefixResult = toArray<{ prefix_cnt: number; id: string | null }>(
        await execDb.execute(sql`
          WITH
            prefix_ids AS MATERIALIZED (
              SELECT ${issues.id} AS id FROM ${issues}
              WHERE ${whereClause} ORDER BY ${orderSpec.orderByIssues} LIMIT ${prefixCap}
            ),
            prefix_stats AS MATERIALIZED (SELECT count(*)::int AS cnt FROM prefix_ids),
            ${prefixMatchCtes}
          SELECT prefix_cnt, id::text AS id FROM (
            SELECT (SELECT cnt FROM prefix_stats) AS prefix_cnt, page.id, page.created_at FROM (
              SELECT ${issues.id} AS id, ${issues.createdAt} AS created_at
              FROM matched_remaining JOIN ${issues} ON ${issues.id} = matched_remaining.id
              WHERE ${issues.companyId} = ${companyId}
              ORDER BY ${orderSpec.orderByIssues} LIMIT ${pageWindow}
            ) page
            UNION ALL
            SELECT (SELECT cnt FROM prefix_stats) AS prefix_cnt, NULL::uuid AS id, NULL::timestamptz AS created_at
            WHERE NOT EXISTS (SELECT 1 FROM matched_remaining)
          ) result
          ORDER BY (id IS NULL) ASC, ${orderSpec.orderByRow}
        `),
      );
      const prefixCnt = Number(prefixResult[0]?.prefix_cnt ?? 0);
      if (prefixCnt === 0) return { ids: [], lastActivityByIssueId: null };
      const matchedPrefixIds = prefixResult
        .filter((row): row is { prefix_cnt: number; id: string } => row.id !== null)
        .map((row) => row.id);
      const exhaustedAllEligible = prefixCnt < prefixCap;
      if (matchedPrefixIds.length >= pageWindow || (exhaustedAllEligible && matchedPrefixIds.length > 0)) {
        return { ids: matchedPrefixIds.slice(offset, offset + limit), lastActivityByIssueId: null };
      }
      if (exhaustedAllEligible && matchedPrefixIds.length === 0) {
        return fuzzy.allowed ? runFuzzyOnly() : { ids: [], lastActivityByIssueId: null };
      }
    }

    // Stage 4: Lightweight literal/fuzzy ID CTE (no `projectFlags`, no
    // `taskSearchScore`, no canonical last-activity subqueries).
    const fullTokenMask = (1 << n) - 1;
    const identBit = 1 << n;
    const { comments, documents } = taskSearchContextMaskQueries(companyId, taskSearch, {
      includeContext: true,
      literalCandidateIds,
    });
    const issueCandidateGuard = literalCandidateIds !== undefined
      ? sql`AND ${issues.id} = ANY(${sql.param(literalCandidateIds)}::uuid[])`
      : sql``;

    return selectLiteralOrFuzzyOrderPage(execDb, {
      whereClause,
      literalMatchesCtes: sql`
        WITH
          comment_masks AS MATERIALIZED (${comments}),
          document_masks AS MATERIALIZED (${documents}),
          issue_masks AS MATERIALIZED (
            SELECT ${issues.id} AS id, ${issueBitmask} AS mask FROM ${issues}
            WHERE ${scopedFilter} ${issueCandidateGuard}
              AND (
                ${taskSearchAny(sql`issues.title`, taskSearch)}
                OR ${taskSearchAny(sql`issues.identifier`, taskSearch)}
                OR ${taskSearchAny(sql`issues.description`, taskSearch)}
                OR ${identStarts}
              )
          ),
          literal_candidates AS MATERIALIZED (
            SELECT id FROM (
              SELECT id, mask AS i_mask, 0::int AS c_mask, 0::int AS d_mask FROM issue_masks
              UNION ALL
              SELECT issue_id AS id, 0::int AS i_mask, mask AS c_mask, 0::int AS d_mask FROM comment_masks
              UNION ALL
              SELECT issue_id AS id, 0::int AS i_mask, 0::int AS c_mask, mask AS d_mask FROM document_masks
            ) hits
            GROUP BY id
            HAVING ((bit_or(i_mask) | bit_or(c_mask) | bit_or(d_mask)) & ${fullTokenMask}) = ${fullTokenMask}
                OR (bit_or(i_mask) & ${identBit}) <> 0
          ),
          literal_matches AS MATERIALIZED (
            SELECT ${issues.id} AS id, ${issues.createdAt} AS created_at
            FROM literal_candidates lc JOIN ${issues} ON ${issues.id} = lc.id
            WHERE ${scopedFilter}
          )
      `,
      fuzzy,
      hasKnownLiteralMatch,
      orderByRow: orderSpec.orderByRow,
      limit,
      offsetClause,
    });
  });
}

/**
 * Tiered Top-K search candidate selector for `issueService.list` when `q` is
 * present and `limit` is bounded.
 *
 * - For `sortField === "created"` or `"id"`, delegates to
 *   `selectSearchOrderCandidatePage` (pure sort-order cutoff pruning + rare
 *   token / prefix-batch pruning, without score tiering or canonical
 *   last-activity probes).
 * - For `sortField === undefined | "updated"`, `-score` is the primary sort
 *   key. `taskSearchScore` uses strictly disjoint 1,000-point bands (with max
 *   bonus `COMPANY_SEARCH_MAX_TOKENS * 10 + 40 = 120 < 1000`):
 *   - Tier 1 (`ident_exact`, `ident_starts`, or all tokens in `title`): score `>= 4000`
 *   - Tier 2 (all tokens across `title` / `identifier` / `description`): score `>= 3000`
 *   - Tier 3 (comments, documents, or fuzzy title fallback): score `< 3000`
 *
 *   Therefore, if Tier 1 already yields `>= offset + limit` rows matching
 *   `baseConditions`, no description detoast, comment scan, document scan, or
 *   fuzzy fallback can change the page. If Tier 1 + Tier 2 yields `>= offset + limit`,
 *   no comment/document/fuzzy scan is needed. Only when fewer than `offset + limit`
 *   rows match directly on `issues` does Tier 3 run the full bitmask-intersected
 *   `taskSearchCtes`.
 *
 *   All score-band reduction, boundary tie-group `t_cutoff` pruning, and final
 *   pagination execute inside PostgreSQL so each tier transfers at most `limit`
 *   rows to Node.
 */
export async function selectSearchCandidatePage(
  db: Db,
  params: {
    companyId: string;
    taskSearch: TaskSearch;
    baseConditions: SQL[];
    priorityOrder: SQL;
    sortField?: "id" | "created" | "updated" | undefined;
    sortDir?: "asc" | "desc" | undefined;
    limit: number;
    offset: number;
    caps?: SearchCandidateCaps;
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
    caps,
  } = params;

  if (sortField === "created" || sortField === "id") {
    return selectSearchOrderCandidatePage(db, {
      companyId,
      taskSearch,
      baseConditions,
      sortField,
      sortDir,
      limit,
      offset,
      caps,
    });
  }

  if (taskSearch.tokens.length === 0) {
    return { ids: [], lastActivityByIssueId: new Map() };
  }

  const whereClause = and(...baseConditions);
  const identStarts = taskSearchIdentStarts(taskSearch);
  const titleTerms = taskSearchTitleTerms(taskSearch);
  const issueTerms = taskSearchIssueTerms(taskSearch);
  const includePriority = sortField !== "updated";
  const ascendingActivity = sortField === "updated" && sortDir === "asc";
  const n = taskSearch.tokens.length;

  const pageRows = await runInSearchReadTransaction(db, taskSearch, async (execDb, useFuzzyTrgmPrefilter, inTransaction) => {
    const runTier1 = () =>
      executeSearchTierPage(execDb, {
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

    const runTier2 = () =>
      executeSearchTierPage(execDb, {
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

    const runTier3 = async (literalCandidateIds: readonly string[] | undefined) => {
      if (literalCandidateIds?.length === 0 && !taskSearchFuzzyCondition(taskSearch).allowed) {
        return [] as SearchPageRow[];
      }
      const contextProbe = literalCandidateIds === undefined && n === 1
        ? await probeBroadTaskSearchContext(execDb, companyId, taskSearch, true)
        : undefined;
      const priorityFromMatched = sql`CASE m.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
      const searchCtes = taskSearchCtes(companyId, taskSearch, true, whereClause, undefined, {
        includeDisplayStatus: false,
        scopeFilter: whereClause,
        literalCandidateIds,
        contextProbe,
        useFuzzyTrgmPrefilter,
      });
      return executeSearchTierPage(execDb, {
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
    };

    // Tier 1 (title + identifier) always runs first: it stays strictly on
    // GIN-indexed non-TOAST columns and resolves broad queries ("agent",
    // "agent workflow") in a single fast query without touching descriptions,
    // comments, or documents.
    let rows = await runTier1();
    if (rows.length >= limit) return rows;

    // Fewer than `limit` title hits: probe with bounded single-column GIN arms.
    // Whenever any token is selective (identifiers, rare words, multi-token
    // with a rare sibling, typos, 0-hit queries), jump straight to Tier 3 on
    // the small candidate set, skipping Tier 2 description detoasting.
    const literalCandidateIds = await probeRareTokenCandidateSuperset(execDb, companyId, taskSearch, {
      allowSingleToken: true,
      probeCap: caps?.rareTokenProbeCap,
      inTransaction,
    });
    if (literalCandidateIds !== undefined) {
      return runTier3(literalCandidateIds);
    }

    // All tokens are broad with < `limit` title hits: try Tier 2, then Tier 3
    // with `probeBroadTaskSearchContext`.
    rows = await runTier2();
    if (rows.length < limit) rows = await runTier3(undefined);
    return rows;
  });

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
