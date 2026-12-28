import { issueDisplayStatusResolutionCtes } from "./issue-display-status.js";
import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { COMPANY_SEARCH_MAX_QUERY_LENGTH, COMPANY_SEARCH_MAX_TOKENS } from "@paperclipai/shared";
import { visibleIssueCondition } from "./issue-visibility.js";

const COMMENT_PROBE_LIMIT = 256;
const DOCUMENT_PROBE_LIMIT = 128;
const BROAD_SAMPLE_LIMIT = 32;
const BROAD_SAMPLE_HALF_LIMIT = BROAD_SAMPLE_LIMIT / 2;
const BROAD_SAMPLE_MIN_HITS = 24;

// Only grammatical filler is ignored, only in multi-term queries, and never
// inside quotes. Keep negation and domain words (API, UI, PR, etc.) meaningful.
const FILLER = new Set(["a", "an", "the", "and", "of", "to", "for", "in", "on", "with"]);
export function escapeTaskSearchPattern(value: string) {
  return value.replace(/[\\%_]/g, "\\$&");
}

export function parseTaskSearch(text: string) {
  const normalizedQuery = text.slice(0, COMPANY_SEARCH_MAX_QUERY_LENGTH).trim().replace(/\s+/g, " ").toLowerCase();
  const parsed = Array.from(normalizedQuery.matchAll(/"([^"]+)"|([^\s"]+)/g), (match) => ({
    text: match[1] ?? match[2]!, quoted: match[1] !== undefined,
  }));
  const meaningful = parsed.filter((term) => term.quoted || !FILLER.has(term.text));
  const uniqueTerms = new Map<string, { text: string; quoted: boolean }>();
  for (const term of meaningful.length > 0 ? meaningful : parsed) {
    uniqueTerms.set(term.text, { ...term, quoted: term.quoted || uniqueTerms.get(term.text)?.quoted === true });
  }
  const terms = [...uniqueTerms.values()].slice(0, COMPANY_SEARCH_MAX_TOKENS);
  const tokens = terms.map((term) => term.text);
  const phrase = tokens.join(" ");
  // A copied/typed task identifier is navigation, never a fuzzy number match.
  const identifier = /^([a-z][a-z0-9]*)[- ](\d+)$/i.exec(normalizedQuery) ?? /^([a-z]+)(\d+)$/i.exec(normalizedQuery);
  const identifierQuery = identifier ? `${identifier[1]}-${identifier[2]}` : normalizedQuery;
  const patterns = tokens.map((token) => `%${escapeTaskSearchPattern(token)}%`);
  const containsPattern = `%${escapeTaskSearchPattern(phrase)}%`;
  const startsWithPattern = `${escapeTaskSearchPattern(phrase)}%`;
  return { normalizedQuery, terms, tokens, phrase, identifierQuery, patterns, containsPattern, startsWithPattern };
}
export type TaskSearch = ReturnType<typeof parseTaskSearch>;

export function taskSearchAny(field: SQL, search: TaskSearch): SQL<boolean> {
  return search.patterns.length === 0 ? sql`false`
    : sql`(${sql.join(search.patterns.map((pattern) => sql`${field} ILIKE ${pattern}`), sql` OR `)})`;
}
// Short typeahead terms must start a word: UI must not match "build", and
// API must not match "Capistrano". Keep an indexable literal precondition.
export function taskSearchTermMatch(field: SQL, search: TaskSearch, index: number): SQL<boolean> {
  const term = search.tokens[index]!;
  const literal = sql<boolean>`${field} ILIKE ${search.patterns[index]!}`;
  return /^[\p{L}]{1,3}$/u.test(term)
    ? sql`(${literal} AND ${field} ~* ${`(^|[^[:alnum:]])${term}`})`
    : literal;
}
export function taskSearchFieldMatch(field: SQL, search: TaskSearch): SQL<boolean> {
  return search.tokens.length === 0 ? sql`false`
    : sql`(${sql.join(search.tokens.map((_, index) => taskSearchTermMatch(field, search, index)), sql` OR `)})`;
}
function coverage(matches: SQL[]): SQL<number> {
  return matches.length === 0 ? sql`0`
    : sql`(${sql.join(matches.map((match) => sql`CASE WHEN ${match} THEN 1 ELSE 0 END`), sql` + `)})`;
}
export function taskSearchBitmaskOf(matches: SQL[]): SQL<number> {
  return matches.length === 0 ? sql`0`
    : sql`(${sql.join(matches.map((match, index) => sql`CASE WHEN ${match} THEN ${1 << index} ELSE 0 END`), sql` | `)})`;
}
function popcountMask(maskExpr: SQL, n: number): SQL<number> {
  if (n === 0) return sql`0`;
  return sql`(${sql.join(
    Array.from({ length: n }, (_, index) => sql`((${maskExpr} >> ${index}) & 1)`),
    sql` + `,
  )})`;
}

export function taskSearchIdentExact(search: TaskSearch): SQL<boolean> {
  return search.tokens.length > 0 ? sql`lower(issues.identifier) = ${search.identifierQuery}` : sql`false`;
}
export function taskSearchIdentStarts(search: TaskSearch): SQL<boolean> {
  return search.tokens.length > 0
    ? sql`issues.identifier ILIKE ${escapeTaskSearchPattern(search.identifierQuery) + "%"}`
    : sql`false`;
}
export function taskSearchTitleTerms(search: TaskSearch): SQL<boolean>[] {
  return search.patterns.map((_, index) => taskSearchTermMatch(sql`issues.title`, search, index));
}
export function taskSearchIssueTerms(search: TaskSearch): SQL<boolean>[] {
  const titleTerms = taskSearchTitleTerms(search);
  return search.patterns.map((_, index) => sql`(
    ${titleTerms[index]!} OR ${taskSearchTermMatch(sql`issues.identifier`, search, index)}
    OR ${taskSearchTermMatch(sql`issues.description`, search, index)}
  )`);
}
export function taskSearchWordTerms(search: TaskSearch): SQL<boolean>[] {
  return search.tokens.map((token) => {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return sql`issues.title ~* ${`(^|[^[:alnum:]_])${escaped}($|[^[:alnum:]_])`}`;
  });
}

/**
 * Direct SQL score expression matching `taskSearchScore` for rows that already
 * satisfy Tier 1 (`identExact || identStarts || title_coverage = n`) or Tier 2
 * (`identExact || identStarts || issue_coverage = n`) directly on `issues`.
 */
export function taskSearchDirectScoreExpr(search: TaskSearch, tier: "title" | "issue"): SQL<number> {
  const n = search.tokens.length;
  if (n === 0) return sql`0::double precision`;
  const identExact = taskSearchIdentExact(search);
  const identStarts = taskSearchIdentStarts(search);
  const titleExact = sql`lower(issues.title) = ${search.phrase}`;
  const titlePhrase = sql`coalesce(issues.title ILIKE ${search.containsPattern}, false)`;
  const titleStarts = sql`issues.title ILIKE ${search.startsWithPattern}`;
  const titleTerms = taskSearchTitleTerms(search);
  const titleAll = sql`(${sql.join(titleTerms, sql` AND `)})`;
  const wordCoverage = coverage(
    taskSearchWordTerms(search).map((wordTerm, index) => sql`(${titleTerms[index]!} AND ${wordTerm})`),
  );
  return sql`(
    CASE
      WHEN ${identExact} THEN 8000
      WHEN ${identStarts} THEN 7000
      WHEN ${titleExact} THEN 6000
      WHEN ${titlePhrase} AND ${titleAll} THEN 5000
      WHEN ${titleAll} THEN 4000
      ${tier === "issue" ? sql`ELSE 3000` : sql`ELSE 0`}
    END
    + ${wordCoverage} * 10
    + CASE WHEN ${titleStarts} THEN 30 ELSE 0 END
    + CASE issues.status WHEN 'done' THEN 0 WHEN 'cancelled' THEN 0 ELSE 10 END
  )::double precision`;
}

// Score bands are deliberately disjoint. Incidental comments, repeated terms,
// status and recency cannot outweigh a stronger kind of match.
export function taskSearchScore(search: TaskSearch): SQL<number> {
  const n = search.tokens.length;
  if (n === 0) return sql`0`;
  return sql`(
    CASE
      WHEN m.ident_exact THEN 8000
      WHEN m.ident_starts THEN 7000
      WHEN m.title_exact THEN 6000
      WHEN m.title_phrase AND m.title_coverage = ${n} THEN 5000
      WHEN m.title_coverage = ${n} THEN 4000
      WHEN m.issue_coverage = ${n} THEN 3000
      WHEN m.token_coverage = ${n} THEN 2000
      WHEN m.fuzzy_title THEN 1000
      ELSE 0
    END
    + m.title_word_coverage * 10
    + CASE WHEN m.title_starts THEN 30 ELSE 0 END
    + CASE m.status WHEN 'done' THEN 0 WHEN 'cancelled' THEN 0 ELSE 10 END
  )::double precision`;
}

export type TaskSearchContextProbe = {
  precomputedCommentIssueIds?: readonly string[];
  broadCommentShortCircuit?: boolean;
  knownCommentIssueIds?: readonly string[];
  precomputedDocumentIssueIds?: readonly string[];
  broadDocumentShortCircuit?: boolean;
};

export type TaskSearchProbeResult = {
  contextProbe?: TaskSearchContextProbe;
  literalCandidateIds?: readonly string[];
  useFuzzyTrgmPrefilter?: boolean;
};

export type TaskSearchCtesOptions = {
  includeDisplayStatus?: boolean;
  includeFieldMatchFlags?: boolean;
  /** Optional caller filter on `issues` (only when unfiltered facets are not required, e.g. `issueService.list`). */
  scopeFilter?: SQL;
  /**
   * Optional pre-pruned candidate issue IDs (proven superset of all literal
   * multi-token matches). Safe for score-only callers (`selectSearchCandidatePage`)
   * and company search (literal matches require all tokens).
   */
  literalCandidateIds?: readonly string[];
  contextProbe?: TaskSearchContextProbe;
  /**
   * When true, adds a mathematically sound `pg_trgm` `<%` pre-filter to
   * `fuzzy_candidates` so `issues_title_search_idx` prunes non-matching titles
   * before running `regexp_split_to_table` + `levenshtein_less_equal`.
   * Caller MUST have executed `SET LOCAL pg_trgm.word_similarity_threshold`
   * to at most `computeFuzzyTrgmThreshold(search)` in the same transaction.
   */
  useFuzzyTrgmPrefilter?: boolean;
};

const RARE_TOKEN_PROBE_CAP = 150;

function uniqueAsciiTrigrams(word: string): number {
  const padded = `  ${word} `;
  const set = new Set<string>();
  for (let i = 0; i <= padded.length - 3; i += 1) {
    set.add(padded.slice(i, i + 3));
  }
  return set.size;
}

/**
 * Returns a conservative `pg_trgm.word_similarity_threshold` lower bound that
 * is guaranteed to be <= `word_similarity(term, title)` for every valid
 * `levenshtein_less_equal` fuzzy match on ASCII terms of length >= 5, or `null`
 * if fuzzy matching is disallowed or no ASCII term qualifies.
 */
export function computeFuzzyTrgmThreshold(search: TaskSearch): number | null {
  if (
    search.tokens.length === 0
    || search.terms.some((term) => term.quoted)
    || /^[a-z][a-z0-9]*[- ]?\d+$/i.test(search.normalizedQuery)
  ) {
    return null;
  }
  let minThreshold: number | null = null;
  for (const term of search.terms) {
    if (!/^[a-z]{5,255}$/.test(term.text)) continue;
    const len = term.text.length;
    const maxEdits = len >= 6 ? 2 : 1;
    const trgmCount = uniqueAsciiTrigrams(term.text);
    const minShared = trgmCount - 3 * maxEdits;
    if (minShared <= 0) continue;
    const maxUnion = trgmCount + (len + maxEdits + 1) - minShared;
    const conservative = Math.max(0.05, Math.floor((minShared / maxUnion) * 100) / 100 - 0.02);
    minThreshold = minThreshold === null ? conservative : Math.min(minThreshold, conservative);
  }
  return minThreshold;
}

/**
 * Probes each search token with a bounded `LIMIT` across single-column GIN
 * arms (`issues.title`, `issues.identifier`, `issues.description`,
 * `issue_comments.body`, `documents.title`, `documents.latest_body`).
 * If ANY token is uncapped (`<= probeCap` rows in every source) and
 * `identStarts` is uncapped, its exact matching issue-ID union (plus
 * `identStarts`) is a proven superset of every literal match.
 */
export async function probeRareTokenCandidateSuperset(
  db: Pick<Db, "execute">,
  companyId: string,
  taskSearch: TaskSearch,
  options?: {
    allowSingleToken?: boolean;
    includeContext?: boolean;
    issueScopeFilter?: SQL;
    probeCap?: number;
  },
): Promise<string[] | undefined> {
  const n = taskSearch.tokens.length;
  if (n === 0) return [];
  if (n < 2 && !options?.allowSingleToken) return undefined;
  const includeContext = options?.includeContext !== false;
  const probeCap = options?.probeCap ?? RARE_TOKEN_PROBE_CAP;
  const identStarts = taskSearchIdentStarts(taskSearch);
  const capPlusOne = probeCap + 1;
  const issueFilter = options?.issueScopeFilter
    ? sql`issues.company_id = ${companyId} AND ${visibleIssueCondition()} AND (${options.issueScopeFilter})`
    : sql`issues.company_id = ${companyId} AND ${visibleIssueCondition()}`;

  const allBranches: SQL[] = [];
  for (let index = 0; index < n; index += 1) {
    allBranches.push(
      sql`(SELECT ${index}::int AS ord, 'it'::text AS src, issues.id::text AS id
           FROM issues
           WHERE ${issueFilter}
             AND ${taskSearchTermMatch(sql`issues.title`, taskSearch, index)}
           LIMIT ${capPlusOne})`,
      sql`(SELECT ${index}::int AS ord, 'ii'::text AS src, issues.id::text AS id
           FROM issues
           WHERE ${issueFilter}
             AND ${taskSearchTermMatch(sql`issues.identifier`, taskSearch, index)}
           LIMIT ${capPlusOne})`,
      sql`(SELECT ${index}::int AS ord, 'id'::text AS src, issues.id::text AS id
           FROM issues
           WHERE ${issueFilter}
             AND ${taskSearchTermMatch(sql`issues.description`, taskSearch, index)}
           LIMIT ${capPlusOne})`,
    );
    if (includeContext) {
      allBranches.push(
        sql`(SELECT ${index}::int AS ord, 'c'::text AS src, c.issue_id::text AS id
             FROM issue_comments c
             WHERE c.company_id = ${companyId}
               AND c.deleted_at IS NULL
               AND ${taskSearchTermMatch(sql`c.body`, taskSearch, index)}
             LIMIT ${capPlusOne})`,
        sql`(SELECT ${index}::int AS ord, 'dt'::text AS src, d.issue_id::text AS id
             FROM issue_documents d
             JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
             WHERE d.company_id = ${companyId}
               AND ${taskSearchTermMatch(sql`body.title`, taskSearch, index)}
             LIMIT ${capPlusOne})`,
        sql`(SELECT ${index}::int AS ord, 'db'::text AS src, d.issue_id::text AS id
             FROM issue_documents d
             JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
             WHERE d.company_id = ${companyId}
               AND ${taskSearchTermMatch(sql`body.latest_body`, taskSearch, index)}
             LIMIT ${capPlusOne})`,
      );
    }
  }
  allBranches.push(sql`
    (SELECT -1::int AS ord, 'x'::text AS src, issues.id::text AS id
     FROM issues
     WHERE ${issueFilter}
       AND ${identStarts}
     LIMIT ${capPlusOne})
  `);

  const probeRows = await db.execute(sql.join(allBranches, sql` UNION ALL `));
  const rawRows = Array.isArray(probeRows)
    ? probeRows
    : (probeRows as { rows?: unknown[] } | null)?.rows ?? [];

  type ProbeSrc = "it" | "ii" | "id" | "c" | "dt" | "db" | "x";
  const identList: string[] = [];
  const perToken = Array.from({ length: n }, () => ({
    counts: { it: 0, ii: 0, id: 0, c: 0, dt: 0, db: 0 },
    ids: new Set<string>(),
  }));
  for (const row of rawRows as Array<{ ord: number; src: ProbeSrc; id: string }>) {
    if (row.src === "x") {
      identList.push(row.id);
      continue;
    }
    const bucket = perToken[Number(row.ord)];
    if (!bucket) continue;
    bucket.counts[row.src] += 1;
    bucket.ids.add(row.id);
  }
  if (identList.length > probeCap) return undefined;

  let bestIds: Set<string> | null = null;
  for (const bucket of perToken) {
    if (
      bucket.counts.it <= probeCap &&
      bucket.counts.ii <= probeCap &&
      bucket.counts.id <= probeCap &&
      bucket.counts.c <= probeCap &&
      bucket.counts.dt <= probeCap &&
      bucket.counts.db <= probeCap
    ) {
      if (bestIds === null || bucket.ids.size < bestIds.size) {
        bestIds = bucket.ids;
      }
    }
  }
  if (bestIds === null) return undefined;

  for (const id of identList) bestIds.add(id);
  return [...bestIds];
}

export async function probeBroadTaskSearchContext(
  db: Pick<Db, "execute">,
  companyId: string,
  search: TaskSearch,
  includeContext: boolean,
): Promise<TaskSearchContextProbe | undefined> {
  if (!includeContext || search.tokens.length !== 1) return undefined;
  const commentTerm = taskSearchTermMatch(sql`c.body`, search, 0);
  const docTitleTerm = taskSearchTermMatch(sql`body.title`, search, 0);
  const docBodyTerm = taskSearchTermMatch(sql`body.latest_body`, search, 0);

  const [commentProbeRows, docProbeRows] = await Promise.all([
    db.execute(sql`
      SELECT c.issue_id AS "issueId"
      FROM issue_comments c
      WHERE c.company_id = ${companyId}
        AND c.deleted_at IS NULL
        AND ${commentTerm}
      LIMIT ${sql.raw(String(COMMENT_PROBE_LIMIT))}
    `) as unknown as Promise<Array<{ issueId: string }>>,
    db.execute(sql`
      (
        SELECT d.issue_id AS "issueId"
        FROM issue_documents d
        JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
        WHERE d.company_id = ${companyId}
          AND ${docTitleTerm}
        LIMIT ${sql.raw(String(DOCUMENT_PROBE_LIMIT))}
      )
      UNION ALL
      (
        SELECT d.issue_id AS "issueId"
        FROM issue_documents d
        JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
        WHERE d.company_id = ${companyId}
          AND (body.title IS NULL OR NOT (${docTitleTerm}))
          AND ${docBodyTerm}
        LIMIT ${sql.raw(String(DOCUMENT_PROBE_LIMIT))}
      )
      LIMIT ${sql.raw(String(DOCUMENT_PROBE_LIMIT))}
    `) as unknown as Promise<Array<{ issueId: string }>>,
  ]);

  const probe: TaskSearchContextProbe = {};
  const sampleTasks: Array<Promise<void>> = [];

  if (commentProbeRows.length < COMMENT_PROBE_LIMIT) {
    probe.precomputedCommentIssueIds = [...new Set(commentProbeRows.map((row) => row.issueId))];
  } else {
    const knownCommentIssueIds = [...new Set(commentProbeRows.map((row) => row.issueId))];
    if (commentProbeRows.length >= knownCommentIssueIds.length * 2) {
      sampleTasks.push(
        (db.execute(sql`
          SELECT count(*) FILTER (WHERE ${taskSearchTermMatch(sql`s.body`, search, 0)})::int AS matched
          FROM (
            (
              SELECT c.body
              FROM issue_comments c
              WHERE c.company_id = ${companyId}
                AND c.deleted_at IS NULL
              ORDER BY c.created_at ASC
              LIMIT ${sql.raw(String(BROAD_SAMPLE_HALF_LIMIT))}
            )
            UNION ALL
            (
              SELECT c.body
              FROM issue_comments c
              WHERE c.company_id = ${companyId}
                AND c.deleted_at IS NULL
              ORDER BY c.created_at DESC
              LIMIT ${sql.raw(String(BROAD_SAMPLE_HALF_LIMIT))}
            )
            LIMIT ${sql.raw(String(BROAD_SAMPLE_LIMIT))}
          ) s
        `) as unknown as Promise<Array<{ matched: number | string }>>).then((rows) => {
          if (Number(rows[0]?.matched ?? 0) >= BROAD_SAMPLE_MIN_HITS) {
            probe.broadCommentShortCircuit = true;
            probe.knownCommentIssueIds = knownCommentIssueIds;
          }
        }),
      );
    }
  }

  if (docProbeRows.length < DOCUMENT_PROBE_LIMIT) {
    probe.precomputedDocumentIssueIds = [...new Set(docProbeRows.map((row) => row.issueId))];
  } else {
    sampleTasks.push(
      (db.execute(sql`
        SELECT count(*) FILTER (WHERE ${taskSearchTermMatch(sql`s.title`, search, 0)} OR ${taskSearchTermMatch(sql`s.latest_body`, search, 0)})::int AS matched
        FROM (
          (
            SELECT body.title, body.latest_body
            FROM documents body
            WHERE body.company_id = ${companyId}
            ORDER BY body.created_at ASC
            LIMIT ${sql.raw(String(BROAD_SAMPLE_HALF_LIMIT))}
          )
          UNION ALL
          (
            SELECT body.title, body.latest_body
            FROM documents body
            WHERE body.company_id = ${companyId}
            ORDER BY body.created_at DESC
            LIMIT ${sql.raw(String(BROAD_SAMPLE_HALF_LIMIT))}
          )
          LIMIT ${sql.raw(String(BROAD_SAMPLE_LIMIT))}
        ) s
      `) as unknown as Promise<Array<{ matched: number | string }>>).then((rows) => {
        if (Number(rows[0]?.matched ?? 0) >= BROAD_SAMPLE_MIN_HITS) {
          probe.broadDocumentShortCircuit = true;
        }
      }),
    );
  }

  if (sampleTasks.length > 0) await Promise.all(sampleTasks);
  return probe;
}

export async function runWithTaskSearchContextProbe<T>(
  db: Db,
  companyId: string,
  search: TaskSearch,
  includeContext: boolean,
  runQuery: (
    execDb: Pick<Db, "execute">,
    contextProbe: TaskSearchContextProbe | undefined,
    extra?: { literalCandidateIds?: readonly string[]; useFuzzyTrgmPrefilter?: boolean },
  ) => Promise<T>,
  options?: { enableRareTokenProbe?: boolean; issueScopeFilter?: SQL },
): Promise<T> {
  if (search.tokens.length === 0) return runQuery(db, undefined, {});
  const fuzzyThreshold = computeFuzzyTrgmThreshold(search);
  if (typeof db.transaction !== "function") {
    const contextProbe = includeContext && search.tokens.length === 1
      ? await probeBroadTaskSearchContext(db, companyId, search, includeContext)
      : undefined;
    const literalCandidateIds = options?.enableRareTokenProbe && search.tokens.length >= 2
      ? await probeRareTokenCandidateSuperset(db, companyId, search, {
          includeContext,
          issueScopeFilter: options.issueScopeFilter,
        })
      : undefined;
    return runQuery(db, contextProbe, { literalCandidateIds, useFuzzyTrgmPrefilter: false });
  }
  return db.transaction(
    async (tx) => {
      await tx.execute(sql`SET LOCAL random_page_cost = 2.0`);
      if (fuzzyThreshold !== null) {
        await tx.execute(sql.raw(`SET LOCAL pg_trgm.word_similarity_threshold = ${fuzzyThreshold.toFixed(2)}`));
      }
      const contextProbe = includeContext && search.tokens.length === 1
        ? await probeBroadTaskSearchContext(tx, companyId, search, includeContext)
        : undefined;
      const literalCandidateIds = options?.enableRareTokenProbe && search.tokens.length >= 2
        ? await probeRareTokenCandidateSuperset(tx, companyId, search, {
            includeContext,
            issueScopeFilter: options.issueScopeFilter,
          })
        : undefined;
      return runQuery(tx, contextProbe, {
        literalCandidateIds,
        useFuzzyTrgmPrefilter: fuzzyThreshold !== null,
      });
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

export function taskSearchIssueBitmask(search: TaskSearch): SQL<number> {
  const n = search.tokens.length;
  if (n === 0) return sql`0::int`;
  const identBit = 1 << n;
  const issueTerms = taskSearchIssueTerms(search);
  const identExact = taskSearchIdentExact(search);
  const identStarts = taskSearchIdentStarts(search);
  return sql`(${taskSearchBitmaskOf(issueTerms)} | CASE WHEN (${identExact} OR ${identStarts}) THEN ${identBit} ELSE 0 END)::int`;
}

export function taskSearchContextMaskQueries(
  companyId: string,
  search: TaskSearch,
  options?: {
    includeContext?: boolean;
    literalCandidateIds?: readonly string[];
    contextProbe?: TaskSearchContextProbe;
    readCondition?: SQL<boolean>;
    scopeFilter?: SQL;
  },
): { comments: SQL; documents: SQL } {
  const n = search.tokens.length;
  const includeContext = options?.includeContext !== false;
  const literalCandidateIds = options?.literalCandidateIds;
  const contextProbe = options?.contextProbe;
  const readCondition = options?.readCondition;
  const scopeFilter = options?.scopeFilter;
  const commentIssueGuard = literalCandidateIds !== undefined
    ? literalCandidateIds.length === 0
      ? sql`AND false`
      : sql`AND c.issue_id = ANY(${sql.param([...literalCandidateIds])}::uuid[])`
    : sql``;
  const documentIssueGuard = literalCandidateIds !== undefined
    ? literalCandidateIds.length === 0
      ? sql`AND false`
      : sql`AND d.issue_id = ANY(${sql.param([...literalCandidateIds])}::uuid[])`
    : sql``;
  const issueTableCandidateGuard = literalCandidateIds !== undefined
    ? literalCandidateIds.length === 0
      ? sql`AND false`
      : sql`AND issues.id = ANY(${sql.param([...literalCandidateIds])}::uuid[])`
    : sql``;

  // Per-token UNION ALL lets PostgreSQL run GIN Bitmap Index Scans in parallel
  // (evaluating only 1 token per branch rather than re-evaluating all N ILIKEs
  // inside bit_or over the union of matches), while emitting compact integer
  // bitmasks so downstream intersection and flag projection stay subplan-free.
  let commentHits: SQL;
  if (!includeContext || n === 0 || literalCandidateIds?.length === 0) {
    commentHits = sql`SELECT NULL::uuid AS issue_id, 0::int AS mask WHERE false`;
  } else if (n === 1 && contextProbe?.precomputedCommentIssueIds !== undefined) {
    const precomputed = literalCandidateIds
      ? contextProbe.precomputedCommentIssueIds.filter((id) => literalCandidateIds.includes(id))
      : contextProbe.precomputedCommentIssueIds;
    commentHits = precomputed.length === 0
      ? sql`SELECT NULL::uuid AS issue_id, 0::int AS mask WHERE false`
      : sql`SELECT unnest(${sql.param([...precomputed])}::uuid[]) AS issue_id, 1::int AS mask`;
  } else if (n === 1 && contextProbe?.broadCommentShortCircuit) {
    const known = (contextProbe.knownCommentIssueIds ?? []).filter(
      (id) => !literalCandidateIds || literalCandidateIds.includes(id),
    );
    const knownExclusion = known.length > 0
      ? sql`AND NOT (issues.id = ANY(${sql.param(known)}::uuid[]))`
      : sql``;
    const lateralComments = sql`
      SELECT issues.id AS issue_id, 1::int AS mask
      FROM issues
      CROSS JOIN LATERAL (
        SELECT 1
        FROM issue_comments c
        WHERE c.company_id = ${companyId}
          AND c.issue_id = issues.id
          AND c.deleted_at IS NULL
          AND ${taskSearchTermMatch(sql`c.body`, search, 0)}
        LIMIT 1
      ) hit
      WHERE issues.company_id = ${companyId}
        AND ${visibleIssueCondition()}
        ${readCondition ? sql`AND ${readCondition}` : sql``}
        ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
        ${issueTableCandidateGuard}
        ${knownExclusion}
    `;
    commentHits = known.length > 0
      ? sql`
        SELECT unnest(${sql.param(known)}::uuid[]) AS issue_id, 1::int AS mask
        UNION ALL
        ${lateralComments}
      `
      : lateralComments;
  } else {
    commentHits = sql.join(
      search.patterns.map((_, index) => sql`
        SELECT c.issue_id, ${1 << index}::int AS mask
        FROM issue_comments c
        WHERE c.company_id = ${companyId} AND c.deleted_at IS NULL
          ${commentIssueGuard}
          AND ${taskSearchTermMatch(sql`c.body`, search, index)}
        GROUP BY c.issue_id
      `),
      sql` UNION ALL `,
    );
  }

  let documentHits: SQL;
  if (!includeContext || n === 0 || literalCandidateIds?.length === 0) {
    documentHits = sql`SELECT NULL::uuid AS issue_id, 0::int AS mask WHERE false`;
  } else if (n === 1 && contextProbe?.precomputedDocumentIssueIds !== undefined) {
    const precomputed = literalCandidateIds
      ? contextProbe.precomputedDocumentIssueIds.filter((id) => literalCandidateIds.includes(id))
      : contextProbe.precomputedDocumentIssueIds;
    documentHits = precomputed.length === 0
      ? sql`SELECT NULL::uuid AS issue_id, 0::int AS mask WHERE false`
      : sql`SELECT unnest(${sql.param([...precomputed])}::uuid[]) AS issue_id, 1::int AS mask`;
  } else if (n === 1 && contextProbe?.broadDocumentShortCircuit) {
    documentHits = sql`
      WITH doc_title_hits AS MATERIALIZED (
        SELECT d.issue_id
        FROM issue_documents d
        JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
        WHERE d.company_id = ${companyId}
          ${documentIssueGuard}
          AND ${taskSearchTermMatch(sql`body.title`, search, 0)}
        GROUP BY d.issue_id
      ),
      remaining_doc_issues AS MATERIALIZED (
        SELECT DISTINCT d.issue_id
        FROM issue_documents d
        JOIN issues ON issues.id = d.issue_id AND issues.company_id = d.company_id
        LEFT JOIN doc_title_hits t ON t.issue_id = d.issue_id
        WHERE d.company_id = ${companyId}
          AND ${visibleIssueCondition()}
          ${readCondition ? sql`AND ${readCondition}` : sql``}
          ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
          ${documentIssueGuard}
          AND t.issue_id IS NULL
      )
      SELECT issue_id, 1::int AS mask FROM doc_title_hits
      UNION ALL
      SELECT r.issue_id, 1::int AS mask
      FROM remaining_doc_issues r
      CROSS JOIN LATERAL (
        SELECT 1
        FROM issue_documents d2
        JOIN documents body ON body.id = d2.document_id AND body.company_id = d2.company_id
        WHERE d2.company_id = ${companyId}
          AND d2.issue_id = r.issue_id
          AND ${taskSearchTermMatch(sql`body.latest_body`, search, 0)}
        LIMIT 1
      ) hit
    `;
  } else {
    documentHits = sql.join(
      search.patterns.map((_, index) => sql`
        SELECT d.issue_id, ${1 << index}::int AS mask
        FROM issue_documents d
        JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
        WHERE d.company_id = ${companyId}
          ${documentIssueGuard}
          AND ${taskSearchTermMatch(sql`body.title`, search, index)}
        GROUP BY d.issue_id
        UNION ALL
        SELECT d.issue_id, ${1 << index}::int AS mask
        FROM issue_documents d
        JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
        WHERE d.company_id = ${companyId}
          ${documentIssueGuard}
          AND (body.title IS NULL OR NOT (${taskSearchTermMatch(sql`body.title`, search, index)}))
          AND ${taskSearchTermMatch(sql`body.latest_body`, search, index)}
        GROUP BY d.issue_id
      `),
      sql` UNION ALL `,
    );
  }

  const comments = n <= 1
    ? commentHits
    : sql`
      SELECT issue_id, bit_or(mask)::int AS mask
      FROM (${commentHits}) ch
      GROUP BY issue_id
    `;
  const documents = !includeContext
    || n === 0
    || literalCandidateIds?.length === 0
    || (n === 1 && (contextProbe?.precomputedDocumentIssueIds !== undefined || contextProbe?.broadDocumentShortCircuit))
    ? documentHits
    : sql`
      SELECT issue_id, bit_or(mask)::int AS mask
      FROM (${documentHits}) dh
      GROUP BY issue_id
    `;
  return { comments, documents };
}

export function taskSearchFuzzyCondition(
  search: TaskSearch,
  options?: { useTrgmPrefilter?: boolean },
): { allowed: boolean; predicate: SQL<boolean> } {
  const n = search.tokens.length;
  const titleTerms = taskSearchTitleTerms(search);
  const allowed = n > 0
    && !search.terms.some((term) => term.quoted)
    && search.terms.some((term) => /^[\p{L}]{4,255}$/u.test(term.text))
    && !/^[a-z][a-z0-9]*[- ]?\d+$/i.test(search.normalizedQuery);
  if (!allowed) return { allowed: false, predicate: sql`false` };
  const useTrgm = options?.useTrgmPrefilter === true;
  const fuzzyTerms = search.terms.map((term, index) => {
    if (!/^[\p{L}]{4,255}$/u.test(term.text)) return titleTerms[index]!;
    // Bound both arguments before calling fuzzystrmatch (255-character limit).
    // Cheap length checks prune word pairs before bounded edit-distance work.
    const edits = sql`CASE WHEN least(char_length(word), ${Array.from(term.text).length}) >= 6 THEN 2
      WHEN least(char_length(word), ${Array.from(term.text).length}) >= 5 THEN 1 ELSE 0 END`;
    const levenshteinCheck = sql`EXISTS (
      SELECT 1 FROM regexp_split_to_table(lower(issues.title), '[^[:alnum:]]+') AS word
      WHERE CASE WHEN char_length(word) BETWEEN 4 AND 255
        AND abs(char_length(word) - ${Array.from(term.text).length}) <= ${edits}
        THEN levenshtein_less_equal(${term.text}, word, ${edits}) <= ${edits}
        ELSE false END
    )`;
    const trgmEligible = useTrgm
      && /^[a-z]{5,255}$/.test(term.text)
      && uniqueAsciiTrigrams(term.text) > (term.text.length >= 6 ? 6 : 3);
    if (trgmEligible) {
      return sql`(${term.text} <% issues.title AND (${titleTerms[index]!} OR ${levenshteinCheck}))`;
    }
    return sql`(${titleTerms[index]!} OR ${levenshteinCheck})`;
  });
  return {
    allowed: true,
    predicate: sql`(NOT (${sql.join(titleTerms, sql` AND `)}) AND (${sql.join(fuzzyTerms, sql` AND `)}))`,
  };
}

/** Shared task retrieval for company search and issue-list/command-palette search.
 * Uses existing pg_trgm indexes and current rows: no derived corpus or worker.
 * Comment/document hits are aggregated in a single bitmask pass per table, and
 * multi-token intersections prune candidates before reading descriptions, regex
 * word-boundary flags, privacy walks, or display status.
 */
export function taskSearchCtes(
  companyId: string,
  search: TaskSearch,
  includeContext = true,
  fallbackFilters?: SQL,
  readCondition?: SQL<boolean>,
  options?: TaskSearchCtesOptions,
): SQL {
  const n = search.tokens.length;
  const includeDisplayStatus = options?.includeDisplayStatus === true;
  const includeFieldMatchFlags = options?.includeFieldMatchFlags === true;
  const scopeFilter = options?.scopeFilter;
  const matchedBaseName = includeDisplayStatus ? sql`matched_base` : sql`matched`;
  const inlineDisplayStatusColumn = includeDisplayStatus ? sql`` : sql`issues.status AS display_status, `;

  if (n === 0) {
    const emptyMatch = search.normalizedQuery.length === 0 ? sql`true` : sql`false`;
    return sql`
      WITH ${matchedBaseName} AS MATERIALIZED (
        SELECT issues.id, issues.identifier, issues.title,
          issues.status, ${inlineDisplayStatusColumn}issues.priority, issues.assignee_agent_id, issues.assignee_user_id,
          issues.project_id, issues.created_at, issues.updated_at,
          false AS ident_exact, false AS ident_starts, false AS ident_phrase, false AS ident_token,
          false AS title_exact, false AS title_starts, false AS title_phrase, false AS title_token,
          false AS desc_phrase, false AS desc_token,
          0 AS title_coverage, 0 AS title_word_coverage, 0 AS issue_coverage,
          0 AS comment_coverage, 0 AS document_coverage, 0 AS token_coverage,
          false AS fuzzy_title, false AS comment_match, false AS document_match
        FROM issues
        WHERE ${emptyMatch}
          AND issues.company_id = ${companyId} AND ${visibleIssueCondition()} AND ${readCondition ?? sql`true`}
          ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
      )${includeDisplayStatus ? sql`, ${issueDisplayStatusResolutionCtes(companyId)}` : sql``}
    `;
  }

  const fullTokenMask = (1 << n) - 1;
  const identBit = 1 << n;
  const literalCandidateIds = options?.literalCandidateIds;
  const issueCandidateGuard = literalCandidateIds !== undefined
    ? literalCandidateIds.length === 0
      ? sql`AND false`
      : sql`AND issues.id = ANY(${sql.param([...literalCandidateIds])}::uuid[])`
    : sql``;
  const { comments, documents } = taskSearchContextMaskQueries(companyId, search, {
    includeContext,
    literalCandidateIds,
    contextProbe: options?.contextProbe,
    readCondition,
    scopeFilter,
  });

  const titleTerms = taskSearchTitleTerms(search);
  const issueTerms = taskSearchIssueTerms(search);
  const wordTerms = taskSearchWordTerms(search).map(
    (wordTerm, index) => sql`(${titleTerms[index]!} AND ${wordTerm})`,
  );
  const phraseMatch = (field: SQL) => sql`coalesce(${field} ILIKE ${search.containsPattern}, false)`;
  const identExact = taskSearchIdentExact(search);
  const identStarts = taskSearchIdentStarts(search);
  const hasShortToken = search.tokens.some((token) => /^[\p{L}]{1,3}$/u.test(token));
  const singleDirectIdentToken = n === 1 && !hasShortToken && search.identifierQuery === search.tokens[0];
  const issueBitmask = singleDirectIdentToken
    ? sql`(CASE WHEN (${identExact} OR ${identStarts}) THEN 3 ELSE 1 END)::int`
    : taskSearchIssueBitmask(search);
  const { allowed: fuzzyAllowed, predicate: fuzzy } = taskSearchFuzzyCondition(search, {
    useTrgmPrefilter: options?.useFuzzyTrgmPrefilter,
  });

  // Carry flags, not potentially large bodies, through materialized stages.
  // Coverage and context flags come directly from the bitmasks instead of
  // repeating `IN (SELECT ...)` subplans or re-scanning `description`.
  const projectFlags = (input: {
    fuzzyMatch: SQL;
    issueMaskExpr: SQL;
    commentMaskExpr: SQL;
    documentMaskExpr: SQL;
    guardByIssueMask?: boolean;
  }) => {
    const combinedMask = sql`(${input.issueMaskExpr} | ${input.commentMaskExpr} | ${input.documentMaskExpr})`;
    const hasIssueMatch = input.guardByIssueMask ? sql`${input.issueMaskExpr} <> 0` : null;
    const hasIdentMatch = input.guardByIssueMask ? sql`((${input.issueMaskExpr} & ${identBit}) <> 0)` : null;
    const identExactExpr = hasIdentMatch ? sql`(${hasIdentMatch} AND ${identExact})` : identExact;
    const identStartsExpr = hasIdentMatch ?? identStarts;
    const titleExactExpr = hasIssueMatch
      ? sql`(${hasIssueMatch} AND lower(issues.title) = ${search.phrase})`
      : sql`lower(issues.title) = ${search.phrase}`;
    const titleStartsExpr = hasIssueMatch
      ? sql`(${hasIssueMatch} AND issues.title ILIKE ${search.startsWithPattern})`
      : sql`issues.title ILIKE ${search.startsWithPattern}`;
    const titlePhraseExpr = hasIssueMatch && !hasShortToken
      ? sql`(${hasIssueMatch} AND ${phraseMatch(sql`issues.title`)})`
      : phraseMatch(sql`issues.title`);
    const titleCoverageExpr = hasIssueMatch
      ? sql`CASE WHEN ${hasIssueMatch} THEN ${coverage(titleTerms)} ELSE 0 END`
      : coverage(titleTerms);
    const titleWordCoverageExpr = hasIssueMatch
      ? sql`CASE WHEN ${hasIssueMatch} THEN ${coverage(wordTerms)} ELSE 0 END`
      : coverage(wordTerms);
    const fieldFlags = includeFieldMatchFlags
      ? sql`
        ${phraseMatch(sql`issues.identifier`)} AS ident_phrase,
        ${taskSearchFieldMatch(sql`issues.identifier`, search)} AS ident_token,
        ${taskSearchFieldMatch(sql`issues.title`, search)} AS title_token,
        ${phraseMatch(sql`issues.description`)} AS desc_phrase,
        ${taskSearchFieldMatch(sql`issues.description`, search)} AS desc_token,`
      : sql`
        false AS ident_phrase,
        false AS ident_token,
        false AS title_token,
        false AS desc_phrase,
        false AS desc_token,`;
    return sql`
      SELECT issues.id, issues.identifier, issues.title,
        issues.status, ${inlineDisplayStatusColumn}issues.priority, issues.assignee_agent_id, issues.assignee_user_id,
        issues.project_id, issues.created_at, issues.updated_at,
        ${identExactExpr} AS ident_exact, ${identStartsExpr} AS ident_starts,
        ${titleExactExpr} AS title_exact,
        ${titleStartsExpr} AS title_starts,
        ${titlePhraseExpr} AS title_phrase,
        ${fieldFlags}
        ${titleCoverageExpr} AS title_coverage,
        ${titleWordCoverageExpr} AS title_word_coverage,
        ${popcountMask(input.issueMaskExpr, n)} AS issue_coverage,
        ${popcountMask(input.commentMaskExpr, n)} AS comment_coverage,
        ${popcountMask(input.documentMaskExpr, n)} AS document_coverage,
        ${popcountMask(combinedMask, n)} AS token_coverage,
        ${input.fuzzyMatch} AS fuzzy_title,
        (${input.commentMaskExpr} <> 0) AS comment_match,
        (${input.documentMaskExpr} <> 0) AS document_match
    `;
  };

  const literalMatchesSelect = sql`
    ${projectFlags({
      fuzzyMatch: sql`false`,
      issueMaskExpr: sql`lc.issue_mask`,
      commentMaskExpr: sql`lc.comment_mask`,
      documentMaskExpr: sql`lc.document_mask`,
      guardByIssueMask: true,
    })}
    FROM literal_candidates lc
    JOIN issues ON issues.id = lc.id
    WHERE issues.company_id = ${companyId} AND ${visibleIssueCondition()} AND ${readCondition ?? sql`true`}
      ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
  `;

  const matchedBaseMaterialization = includeDisplayStatus ? sql`NOT MATERIALIZED` : sql`MATERIALIZED`;

  const matchedCtes = fuzzyAllowed
    ? sql`
    literal_matches AS MATERIALIZED (
      ${literalMatchesSelect}
    ),
    fuzzy_candidates AS MATERIALIZED (
      SELECT issues.id FROM issues
      WHERE NOT EXISTS (
        SELECT 1 FROM literal_matches literal
        ${fallbackFilters ? sql`JOIN issues ON issues.id = literal.id WHERE ${fallbackFilters}` : sql``}
      )
        AND issues.company_id = ${companyId} AND ${visibleIssueCondition()} AND ${readCondition ?? sql`true`}
        ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
        AND ${fuzzy}
    ),
    ${matchedBaseName} AS ${matchedBaseMaterialization} (
      SELECT * FROM literal_matches
      UNION ALL
      ${projectFlags({
        fuzzyMatch: sql`true`,
        issueMaskExpr: taskSearchBitmaskOf(issueTerms),
        commentMaskExpr: sql`COALESCE(cm.mask, 0)`,
        documentMaskExpr: sql`COALESCE(dm.mask, 0)`,
      })}
      FROM fuzzy_candidates fc
      JOIN issues ON issues.id = fc.id
      LEFT JOIN comment_masks cm ON cm.issue_id = issues.id
      LEFT JOIN document_masks dm ON dm.issue_id = issues.id
    )${includeDisplayStatus ? sql`,
    ${issueDisplayStatusResolutionCtes(companyId)}` : sql``}`
    : sql`
    ${matchedBaseName} AS MATERIALIZED (
      ${literalMatchesSelect}
    )${includeDisplayStatus ? sql`,
    ${issueDisplayStatusResolutionCtes(companyId)}` : sql``}`;

  const issueMasksBody = n === 1 && !hasShortToken
    ? sql`
      SELECT issues.id, ${issueBitmask} AS mask
      FROM issues
      WHERE issues.company_id = ${companyId} AND ${visibleIssueCondition()}
        ${readCondition ? sql`AND ${readCondition}` : sql``}
        ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
        ${issueCandidateGuard}
        AND (
          ${taskSearchAny(sql`issues.title`, search)}
          OR ${taskSearchAny(sql`issues.identifier`, search)}
          ${singleDirectIdentToken ? sql`` : sql`OR ${identStarts}`}
        )
      UNION ALL
      SELECT issues.id, 1::int AS mask
      FROM issues
      WHERE issues.company_id = ${companyId} AND ${visibleIssueCondition()}
        ${readCondition ? sql`AND ${readCondition}` : sql``}
        ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
        ${issueCandidateGuard}
        AND NOT (
          ${taskSearchAny(sql`issues.title`, search)}
          OR coalesce(issues.identifier, '') ILIKE ${search.patterns[0]!}
          ${singleDirectIdentToken ? sql`` : sql`OR coalesce(issues.identifier, '') ILIKE ${escapeTaskSearchPattern(search.identifierQuery) + "%"}`}
        )
        AND ${taskSearchTermMatch(sql`issues.description`, search, 0)}
    `
    : sql`
      SELECT issues.id, ${issueBitmask} AS mask
      FROM issues
      WHERE issues.company_id = ${companyId} AND ${visibleIssueCondition()}
        ${readCondition ? sql`AND ${readCondition}` : sql``}
        ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
        ${issueCandidateGuard}
        AND (
          ${taskSearchAny(sql`issues.title`, search)}
          OR ${taskSearchAny(sql`issues.identifier`, search)}
          OR ${taskSearchAny(sql`issues.description`, search)}
          ${singleDirectIdentToken ? sql`` : sql`OR ${identStarts}`}
        )
    `;

  return sql`
    WITH comment_masks AS MATERIALIZED (${comments}),
    document_masks AS MATERIALIZED (${documents}),
    issue_masks AS MATERIALIZED (
      ${issueMasksBody}
    ),
    literal_candidates AS MATERIALIZED (
      SELECT
        id,
        bit_or(i_mask)::int AS issue_mask,
        bit_or(c_mask)::int AS comment_mask,
        bit_or(d_mask)::int AS document_mask
      FROM (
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
    ${matchedCtes}
  `;
}
