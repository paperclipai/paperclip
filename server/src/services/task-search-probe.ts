import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { visibleIssueCondition } from "./issue-visibility.js";
import {
  taskSearchIdentStarts,
  taskSearchTermMatch,
  type TaskSearch,
} from "./task-search.js";

export const RARE_TOKEN_PROBE_CAP = 150;

export function uniqueAsciiTrigrams(word: string): number {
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
