import { issueThreadInteractions } from "@paperclipai/db";
import { sql, type SQL } from "drizzle-orm";
import {
  COMPANY_SEARCH_MAX_QUERY_LENGTH,
  COMPANY_SEARCH_MAX_TOKENS,
  EXECUTION_RECONCILIATION_CAUSES,
  PROVIDER_QUOTA_MONITOR_SERVICE_NAME,
  type IssueDisplayStatus,
} from "@paperclipai/shared";
import { activeIssueInteractionCondition } from "./issue-question-context.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "./workspace-restore-recovery-state.js";

const DISPLAYED_NO_REPLAY_HOLD_CAUSES = EXECUTION_RECONCILIATION_CAUSES
  .filter((cause) => cause !== "legacy_execution_requires_reconciliation");

/**
 * Candidate-scoped `DISTINCT issue_id` CTEs backing set-based `display_status`
 * derivation in `taskSearchCtes(..., { includeDisplayStatus: true })`.
 *
 * Restricting every signal lookup to `display_status_candidates` (the matched
 * `in_progress`, agent-assigned rows) achieves both goals at once:
 * - Selective searches never scan unrelated company-wide run, recovery, or
 *   pending-interaction history (and non-`in_progress` matches scan 0 rows).
 * - Broad searches materialize each signal set once and LEFT JOIN it instead
 *   of running four per-row correlated `EXISTS` SubPlans, while preserving
 *   100% parity with `issueDisplayStatusSql()`.
 */
function displayStatusResolutionCtes(companyId: string): SQL {
  return sql`
    display_status_candidates AS MATERIALIZED (
      SELECT mb.id
      FROM matched_base mb
      WHERE mb.status = 'in_progress'
        AND mb.assignee_agent_id IS NOT NULL
        AND mb.assignee_user_id IS NULL
    ),
    display_active_runs AS MATERIALIZED (
      SELECT DISTINCT display_run.issue_id
      FROM display_status_candidates dsc
      JOIN heartbeat_runs display_run
        ON display_run.company_id = ${companyId}
        AND display_run.issue_id = dsc.id
        AND display_run.status IN ('queued', 'running')
    ),
    display_active_recoveries AS MATERIALIZED (
      SELECT DISTINCT display_recovery.source_issue_id AS issue_id
      FROM display_status_candidates dsc
      JOIN issue_recovery_actions display_recovery
        ON display_recovery.company_id = ${companyId}
        AND display_recovery.source_issue_id = dsc.id
        AND display_recovery.status IN ('active', 'escalated')
    ),
    display_replay_holds AS MATERIALIZED (
      SELECT DISTINCT display_hold.source_issue_id AS issue_id
      FROM display_status_candidates dsc
      JOIN issue_recovery_actions display_hold
        ON display_hold.company_id = ${companyId}
        AND display_hold.source_issue_id = dsc.id
        AND display_hold.cause IN (${sql.join(DISPLAYED_NO_REPLAY_HOLD_CAUSES.map((cause) => sql`${cause}`), sql`, `)})
        AND display_hold.evidence->'automaticRecovery'->>'replay' = 'blocked'
        AND display_hold.evidence->'workspaceRestoreRecovery'->>'schema' IS DISTINCT FROM ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}
    ),
    display_pending_interactions AS MATERIALIZED (
      SELECT DISTINCT ${issueThreadInteractions.issueId} AS issue_id
      FROM display_status_candidates dsc
      JOIN ${issueThreadInteractions}
        ON ${issueThreadInteractions.companyId} = ${companyId}
        AND ${issueThreadInteractions.issueId} = dsc.id
        AND ${issueThreadInteractions.status} = 'pending'
        AND ${activeIssueInteractionCondition()}
    ),
    display_status_resolved AS MATERIALIZED (
      SELECT
        issues.id,
        (${sql<IssueDisplayStatus>`CASE
          WHEN dar.issue_id IS NOT NULL THEN 'in_progress'
          WHEN drec.issue_id IS NOT NULL THEN 'blocked'
          WHEN issues.conversation_agent_id IS NULL AND dhold.issue_id IS NOT NULL THEN 'blocked'
          WHEN (issues.execution_state->>'status' = 'pending'
            AND issues.execution_state->>'currentParticipant' IS NOT NULL)
            OR dpi.issue_id IS NOT NULL THEN 'in_review'
          WHEN issues.monitor_next_check_at IS NOT NULL
            AND issues.execution_run_id IS NULL AND issues.checkout_run_id IS NULL
            AND COALESCE(issues.execution_state#>>'{monitor,status}', 'scheduled') = 'scheduled'
            AND issues.execution_policy->'monitor' IS NOT NULL
            AND COALESCE(issues.execution_policy#>>'{monitor,serviceName}', '') <> ${PROVIDER_QUOTA_MONITOR_SERVICE_NAME}
            THEN 'monitoring'
          ELSE 'todo' END`}) AS display_status
      FROM display_status_candidates dsc
      JOIN issues
        ON issues.id = dsc.id
        AND issues.company_id = ${companyId}
      LEFT JOIN display_active_runs dar ON dar.issue_id = issues.id
      LEFT JOIN display_active_recoveries drec ON drec.issue_id = issues.id
      LEFT JOIN display_replay_holds dhold ON dhold.issue_id = issues.id
      LEFT JOIN display_pending_interactions dpi ON dpi.issue_id = issues.id
    ),
    matched AS MATERIALIZED (
      SELECT mb.*, COALESCE(dsr.display_status, mb.status) AS display_status
      FROM matched_base mb
      LEFT JOIN display_status_resolved dsr ON dsr.id = mb.id
    )
  `;
}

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

export type TaskSearchCtesOptions = {
  includeDisplayStatus?: boolean;
  includeFieldMatchFlags?: boolean;
  /** Optional caller filter on `issues` (only when unfiltered facets are not required, e.g. `issueService.list`). */
  scopeFilter?: SQL;
  /**
   * Optional pre-pruned candidate issue IDs (proven superset of all literal
   * multi-token matches). Safe for score-only callers (`selectSearchCandidatePage`)
   * that do not inspect `comment_match`/`document_match` on fuzzy fallback rows.
   */
  literalCandidateIds?: readonly string[];
};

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
  },
): { comments: SQL; documents: SQL } {
  const n = search.tokens.length;
  const includeContext = options?.includeContext !== false;
  const literalCandidateIds = options?.literalCandidateIds;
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

  // Per-token UNION ALL lets PostgreSQL run GIN Bitmap Index Scans in parallel
  // (evaluating only 1 token per branch rather than re-evaluating all N ILIKEs
  // inside bit_or over the union of matches), while emitting compact integer
  // bitmasks so downstream intersection and flag projection stay subplan-free.
  const commentHits = !includeContext || n === 0 || literalCandidateIds?.length === 0
    ? sql`SELECT NULL::uuid AS issue_id, 0::int AS mask WHERE false`
    : sql.join(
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

  const documentHits = !includeContext || n === 0 || literalCandidateIds?.length === 0
    ? sql`SELECT NULL::uuid AS issue_id, 0::int AS mask WHERE false`
    : sql.join(
        search.patterns.map((_, index) => sql`
          SELECT d.issue_id, ${1 << index}::int AS mask
          FROM issue_documents d
          JOIN documents body ON body.id = d.document_id AND body.company_id = d.company_id
          WHERE d.company_id = ${companyId}
            ${documentIssueGuard}
            AND (${taskSearchTermMatch(sql`body.title`, search, index)} OR ${taskSearchTermMatch(sql`body.latest_body`, search, index)})
          GROUP BY d.issue_id
        `),
        sql` UNION ALL `,
      );

  const comments = n <= 1
    ? commentHits
    : sql`
      SELECT issue_id, bit_or(mask)::int AS mask
      FROM (${commentHits}) ch
      GROUP BY issue_id
    `;
  const documents = n <= 1
    ? documentHits
    : sql`
      SELECT issue_id, bit_or(mask)::int AS mask
      FROM (${documentHits}) dh
      GROUP BY issue_id
    `;
  return { comments, documents };
}

export function taskSearchFuzzyCondition(search: TaskSearch): { allowed: boolean; predicate: SQL<boolean> } {
  const n = search.tokens.length;
  const titleTerms = taskSearchTitleTerms(search);
  const allowed = n > 0
    && !search.terms.some((term) => term.quoted)
    && search.terms.some((term) => /^[\p{L}]{4,255}$/u.test(term.text))
    && !/^[a-z][a-z0-9]*[- ]?\d+$/i.test(search.normalizedQuery);
  if (!allowed) return { allowed: false, predicate: sql`false` };
  const fuzzyTerms = search.terms.map((term, index) => {
    if (!/^[\p{L}]{4,255}$/u.test(term.text)) return titleTerms[index]!;
    // Bound both arguments before calling fuzzystrmatch (255-character limit).
    // Cheap length checks prune word pairs before bounded edit-distance work.
    const edits = sql`CASE WHEN least(char_length(word), ${Array.from(term.text).length}) >= 6 THEN 2
      WHEN least(char_length(word), ${Array.from(term.text).length}) >= 5 THEN 1 ELSE 0 END`;
    return sql`(${titleTerms[index]!} OR EXISTS (
      SELECT 1 FROM regexp_split_to_table(lower(issues.title), '[^[:alnum:]]+') AS word
      WHERE CASE WHEN char_length(word) BETWEEN 4 AND 255
        AND abs(char_length(word) - ${Array.from(term.text).length}) <= ${edits}
        THEN levenshtein_less_equal(${term.text}, word, ${edits}) <= ${edits}
        ELSE false END
    ))`;
  });
  return {
    allowed: true,
    predicate: sql`CASE WHEN ${coverage(titleTerms)} = ${n} THEN false
      ELSE (${sql.join(fuzzyTerms, sql` AND `)}) END`,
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
      )${includeDisplayStatus ? sql`, ${displayStatusResolutionCtes(companyId)}` : sql``}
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
  });

  const titleTerms = taskSearchTitleTerms(search);
  const issueTerms = taskSearchIssueTerms(search);
  const wordTerms = taskSearchWordTerms(search).map(
    (wordTerm, index) => sql`(${titleTerms[index]!} AND ${wordTerm})`,
  );
  const phraseMatch = (field: SQL) => sql`coalesce(${field} ILIKE ${search.containsPattern}, false)`;
  const identExact = taskSearchIdentExact(search);
  const identStarts = taskSearchIdentStarts(search);
  const issueBitmask = taskSearchIssueBitmask(search);
  const { allowed: fuzzyAllowed, predicate: fuzzy } = taskSearchFuzzyCondition(search);

  // Carry flags, not potentially large bodies, through materialized stages.
  // Coverage and context flags come directly from the bitmasks instead of
  // repeating `IN (SELECT ...)` subplans or re-scanning `description`.
  const projectFlags = (input: {
    fuzzyMatch: SQL;
    issueMaskExpr: SQL;
    commentMaskExpr: SQL;
    documentMaskExpr: SQL;
  }) => {
    const combinedMask = sql`(${input.issueMaskExpr} | ${input.commentMaskExpr} | ${input.documentMaskExpr})`;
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
        ${identExact} AS ident_exact, ${identStarts} AS ident_starts,
        lower(issues.title) = ${search.phrase} AS title_exact,
        issues.title ILIKE ${search.startsWithPattern} AS title_starts,
        ${phraseMatch(sql`issues.title`)} AS title_phrase,
        ${fieldFlags}
        ${coverage(titleTerms)} AS title_coverage,
        ${coverage(wordTerms)} AS title_word_coverage,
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
    })}
    FROM literal_candidates lc
    JOIN issues ON issues.id = lc.id
    WHERE issues.company_id = ${companyId} AND ${visibleIssueCondition()} AND ${readCondition ?? sql`true`}
      ${scopeFilter ? sql`AND ${scopeFilter}` : sql``}
  `;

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
    ${matchedBaseName} AS MATERIALIZED (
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
    ${displayStatusResolutionCtes(companyId)}` : sql``}`
    : sql`
    ${matchedBaseName} AS MATERIALIZED (
      ${literalMatchesSelect}
    )${includeDisplayStatus ? sql`,
    ${displayStatusResolutionCtes(companyId)}` : sql``}`;

  // NOTE: Keep `WHERE` strictly on GIN-indexable `ILIKE` predicates (`identStarts`
  // already covers `identExact` without an unindexed `lower(identifier) = ...`
  // term that would defeat BitmapOr across the trigram indexes).
  return sql`
    WITH comment_masks AS MATERIALIZED (${comments}),
    document_masks AS MATERIALIZED (${documents}),
    issue_masks AS MATERIALIZED (
      SELECT issues.id, ${issueBitmask} AS mask
      FROM issues
      WHERE issues.company_id = ${companyId} AND ${visibleIssueCondition()}
        ${issueCandidateGuard}
        AND (
          ${taskSearchAny(sql`issues.title`, search)}
          OR ${taskSearchAny(sql`issues.identifier`, search)}
          OR ${taskSearchAny(sql`issues.description`, search)}
          OR ${identStarts}
        )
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
