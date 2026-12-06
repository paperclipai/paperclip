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

const DIRECT_BOUNDARY_PROBE_THRESHOLD = 200;
const RARE_TOKEN_PROBE_CAP = 500;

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

type ScoredIssueCandidate = {
  id: string;
  updatedAtUs: bigint;
  priorityRank: number;
  score: number;
};

type ResolvedSearchCandidate = ScoredIssueCandidate & {
  canonicalAtUs: bigint;
  latestCommentAt: Date | null;
  latestLogAt: Date | null;
};

function toArray<T>(rows: unknown): T[] {
  return (Array.isArray(rows) ? rows : Array.from(rows as Iterable<unknown>)) as T[];
}

function toBigInt(value: bigint | number | string): bigint {
  return typeof value === "bigint" ? value : BigInt(value);
}

function maxBigInt(a: bigint, b: bigint): bigint {
  return a >= b ? a : b;
}

function compareBand(
  a: ScoredIssueCandidate,
  b: ScoredIssueCandidate,
  includePriority: boolean,
): number {
  if (a.score !== b.score) return a.score > b.score ? -1 : 1;
  if (includePriority && a.priorityRank !== b.priorityRank) {
    return a.priorityRank - b.priorityRank;
  }
  return 0;
}

function compareResolved(
  a: ResolvedSearchCandidate,
  b: ResolvedSearchCandidate,
  includePriority: boolean,
  ascendingActivity: boolean,
): number {
  const band = compareBand(a, b, includePriority);
  if (band !== 0) return band;
  const dir = ascendingActivity ? 1 : -1;
  if (a.canonicalAtUs !== b.canonicalAtUs) {
    return a.canonicalAtUs > b.canonicalAtUs ? dir : -dir;
  }
  if (a.updatedAtUs !== b.updatedAtUs) {
    return a.updatedAtUs > b.updatedAtUs ? dir : -dir;
  }
  return a.id > b.id ? dir : a.id < b.id ? -dir : 0;
}

async function probeLastActivityForCandidates(
  db: Db,
  companyId: string,
  candidates: ScoredIssueCandidate[],
  cutoffIso?: string,
): Promise<ResolvedSearchCandidate[]> {
  if (candidates.length === 0) return [];
  const canonicalLogFilter = canonicalIssueActivityLogFilter(companyId);
  const ids = candidates.map((row) => row.id);
  const cutoffCommentGuard = cutoffIso
    ? sql`AND ${issueComments.createdAt} > ${cutoffIso}::timestamptz`
    : sql``;
  const cutoffLogGuard = cutoffIso
    ? sql`AND ${activityLog.createdAt} > ${cutoffIso}::timestamptz`
    : sql``;

  const activityRows = toArray<{
    id: string;
    latest_comment_at: Date | string | null;
    latest_log_at: Date | string | null;
    activity_at_us: string | bigint | null;
  }>(
    await db.execute(sql`
      SELECT
        target.id::text AS id,
        lc.latest_comment_at,
        ll.latest_log_at,
        CASE
          WHEN lc.latest_comment_at IS NULL AND ll.latest_log_at IS NULL THEN NULL
          ELSE (EXTRACT(EPOCH FROM GREATEST(
            COALESCE(lc.latest_comment_at, to_timestamp(0)),
            COALESCE(ll.latest_log_at, to_timestamp(0))
          )) * 1000000)::bigint
        END AS activity_at_us
      FROM unnest(${sql.param(ids)}::uuid[]) AS target(id)
      LEFT JOIN LATERAL (
        SELECT ${issueComments.createdAt} AS latest_comment_at
        FROM ${issueComments}
        WHERE ${issueComments.companyId} = ${companyId}
          AND ${issueComments.issueId} = target.id
          ${cutoffCommentGuard}
        ORDER BY ${issueComments.createdAt} DESC
        LIMIT 1
      ) lc ON TRUE
      LEFT JOIN LATERAL (
        SELECT ${activityLog.createdAt} AS latest_log_at
        FROM ${activityLog}
        WHERE ${canonicalLogFilter}
          AND ${activityLog.entityId} = target.id::text
          ${cutoffLogGuard}
        ORDER BY ${activityLog.createdAt} DESC
        LIMIT 1
      ) ll ON TRUE
    `),
  );

  const byId = new Map(activityRows.map((row) => [row.id, row]));
  return candidates.map((candidate) => {
    const act = byId.get(candidate.id);
    const activityAtUs = act?.activity_at_us != null ? toBigInt(act.activity_at_us) : null;
    const baseCanonicalUs = maxBigInt(candidate.updatedAtUs, 0n);
    const canonicalAtUs = activityAtUs !== null ? maxBigInt(baseCanonicalUs, activityAtUs) : baseCanonicalUs;
    return {
      ...candidate,
      canonicalAtUs,
      latestCommentAt: parseSqlTimestamp(act?.latest_comment_at ?? null),
      latestLogAt: parseSqlTimestamp(act?.latest_log_at ?? null),
    };
  });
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
 * After selecting the winning tier, rows below the `(offset + limit)`-th
 * `(score, priority)` band are discarded before computing canonical last
 * activity, and large boundary tie groups use Top-K `t_cutoff` pruning.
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

  const pageWindow = offset + limit;
  const whereClause = and(...baseConditions);
  const identStarts = taskSearchIdentStarts(taskSearch);
  const titleTerms = taskSearchTitleTerms(taskSearch);
  const issueTerms = taskSearchIssueTerms(taskSearch);

  type RawScoredRow = {
    id: string;
    updated_at_us: string | bigint;
    priority_rank: number;
    score: number;
  };

  const mapRaw = (rows: RawScoredRow[]): ScoredIssueCandidate[] =>
    rows.map((row) => ({
      id: row.id,
      updatedAtUs: toBigInt(row.updated_at_us),
      priorityRank: Number(row.priority_rank),
      score: Number(row.score),
    }));

  // Tier 1: title + identifier only (keeps WHERE strictly on GIN-indexable
  // ILIKE predicates — `identStarts` already covers `identExact`; zero
  // description detoasting, zero issue_comments/documents scans).
  let candidates = mapRaw(
    toArray<RawScoredRow>(
      await db.execute(sql`
        SELECT
          ${issues.id}::text AS id,
          (EXTRACT(EPOCH FROM ${issues.updatedAt}) * 1000000)::bigint AS updated_at_us,
          (${priorityOrder})::int AS priority_rank,
          ${taskSearchDirectScoreExpr(taskSearch, "title")} AS score
        FROM ${issues}
        WHERE ${whereClause}
          AND (
            ${identStarts}
            OR (${sql.join(titleTerms, sql` AND `)})
          )
      `),
    ),
  );

  // Tier 2: include description (still zero issue_comments/documents scans).
  if (candidates.length < pageWindow) {
    candidates = mapRaw(
      toArray<RawScoredRow>(
        await db.execute(sql`
          SELECT
            ${issues.id}::text AS id,
            (EXTRACT(EPOCH FROM ${issues.updatedAt}) * 1000000)::bigint AS updated_at_us,
            (${priorityOrder})::int AS priority_rank,
            ${taskSearchDirectScoreExpr(taskSearch, "issue")} AS score
          FROM ${issues}
          WHERE ${whereClause}
            AND (
              ${identStarts}
              OR (${sql.join(issueTerms, sql` AND `)})
            )
        `),
      ),
    );
  }

  // Tier 3: full search (comments, documents, and fuzzy fallback).
  // For multi-token queries, first check if any single token is rare (<= 500
  // matches per source) so we avoid scanning tens of thousands of comments for
  // common sibling tokens.
  if (candidates.length < pageWindow) {
    const literalCandidateIds = await probeRareTokenCandidateSuperset(db, companyId, taskSearch);
    const priorityFromMatched = sql`CASE m.priority WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
    candidates = mapRaw(
      toArray<RawScoredRow>(
        await db.execute(sql`
          ${taskSearchCtes(companyId, taskSearch, true, whereClause, undefined, {
            includeDisplayStatus: false,
            scopeFilter: whereClause,
            literalCandidateIds,
          })}
          SELECT
            m.id::text AS id,
            (EXTRACT(EPOCH FROM m.updated_at) * 1000000)::bigint AS updated_at_us,
            (${priorityFromMatched})::int AS priority_rank,
            ${taskSearchScore(taskSearch)} AS score
          FROM matched m
        `),
      ),
    );
  }

  if (candidates.length === 0) {
    return { ids: [], lastActivityByIssueId: new Map() };
  }

  const includePriority = sortField !== "updated";
  const ascendingActivity = sortField === "updated" && sortDir === "asc";

  candidates.sort((a, b) => compareBand(a, b, includePriority));

  let resolved: ResolvedSearchCandidate[];
  if (candidates.length <= pageWindow) {
    resolved = await probeLastActivityForCandidates(db, companyId, candidates);
  } else {
    const cutoffCandidate = candidates[pageWindow - 1]!;
    const strictlyAbove: ScoredIssueCandidate[] = [];
    const boundaryBand: ScoredIssueCandidate[] = [];
    for (const row of candidates) {
      const cmp = compareBand(row, cutoffCandidate, includePriority);
      if (cmp < 0) strictlyAbove.push(row);
      else if (cmp === 0) boundaryBand.push(row);
      else break;
    }

    if (ascendingActivity || boundaryBand.length <= DIRECT_BOUNDARY_PROBE_THRESHOLD) {
      resolved = await probeLastActivityForCandidates(
        db,
        companyId,
        [...strictlyAbove, ...boundaryBand],
      );
    } else {
      // Large descending boundary tie group (e.g. hundreds of identical-title
      // routine executions): apply Top-K `t_cutoff` within the tie group.
      boundaryBand.sort((a, b) => {
        if (a.updatedAtUs !== b.updatedAtUs) return a.updatedAtUs > b.updatedAtUs ? -1 : 1;
        return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
      });
      const remainingNeeded = pageWindow - strictlyAbove.length;
      const boundarySeed = boundaryBand.slice(0, remainingNeeded);
      const boundaryRest = boundaryBand.slice(remainingNeeded);

      const probedInitial = await probeLastActivityForCandidates(
        db,
        companyId,
        [...strictlyAbove, ...boundarySeed],
      );
      const probedAbove = probedInitial.slice(0, strictlyAbove.length);
      const probedSeed = probedInitial.slice(strictlyAbove.length);

      let minSeed = probedSeed[0]!;
      for (let i = 1; i < probedSeed.length; i++) {
        if (probedSeed[i]!.canonicalAtUs < minSeed.canonicalAtUs) {
          minSeed = probedSeed[i]!;
        }
      }
      // Compute exact Postgres timestamptz string for `minSeed.canonicalAtUs`
      // without millisecond truncation when falling back to `updated_at`.
      const cutoffMicros = minSeed.canonicalAtUs;
      const wholeSec = cutoffMicros >= 0n
        ? cutoffMicros / 1_000_000n
        : (cutoffMicros - 999_999n) / 1_000_000n;
      const remMicros = Number(cutoffMicros - wholeSec * 1_000_000n);
      const cutoffDate = new Date(Number(wholeSec) * 1000);
      const exactCutoffIso = cutoffDate
        .toISOString()
        .replace(/\.\d{3}Z$/, `.${String(remMicros).padStart(6, "0")}Z`);

      const probedRest = await probeLastActivityForCandidates(
        db,
        companyId,
        boundaryRest,
        exactCutoffIso,
      );
      resolved = [
        ...probedAbove,
        ...probedSeed,
        ...probedRest.filter((row) => row.latestCommentAt !== null || row.latestLogAt !== null),
      ];
    }
  }

  resolved.sort((a, b) => compareResolved(a, b, includePriority, ascendingActivity));
  const page = resolved.slice(offset, offset + limit);
  const lastActivityByIssueId = new Map<string, SearchCandidateLastActivity>();
  for (const row of page) {
    lastActivityByIssueId.set(row.id, {
      latestCommentAt: row.latestCommentAt,
      latestLogAt: row.latestLogAt,
    });
  }
  return {
    ids: page.map((row) => row.id),
    lastActivityByIssueId,
  };
}
