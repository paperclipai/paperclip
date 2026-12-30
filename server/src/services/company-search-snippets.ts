import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { CompanySearchSnippet } from "@paperclipai/shared";
import {
  taskSearchFieldMatch,
  taskSearchTermMatch,
  type TaskSearch,
} from "./task-search.js";

const SNIPPET_MAX_CHARS = 240;
const SNIPPET_PREFIX_CHARS = 80;
const SNIPPET_SQL_MARGIN_CHARS = 64;
const SNIPPET_SQL_BEFORE_CHARS = SNIPPET_PREFIX_CHARS + SNIPPET_SQL_MARGIN_CHARS;
const SNIPPET_SQL_WINDOW_CHARS = SNIPPET_MAX_CHARS + SNIPPET_SQL_MARGIN_CHARS * 2;
const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/;
const SQL_JS_WHITESPACE_MEMBERS = "[:space:]\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const SQL_JS_WHITESPACE_CLASS = `[${SQL_JS_WHITESPACE_MEMBERS}]`;
const SQL_MARKDOWN_IMAGE_PATTERN = `!\\[[^]]*\\]\\(${SQL_JS_WHITESPACE_CLASS}*([^)${SQL_JS_WHITESPACE_MEMBERS}]+)(?:${SQL_JS_WHITESPACE_CLASS}+"[^"]*")?${SQL_JS_WHITESPACE_CLASS}*\\)`;
const SQL_MARKDOWN_EDGE_MARKERS_PATTERN = `(^|${SQL_JS_WHITESPACE_CLASS})[#>*_~|]+|[#>*_~|]+(?=${SQL_JS_WHITESPACE_CLASS}|$)`;
const SQL_JS_WHITESPACE_RUN_PATTERN = `${SQL_JS_WHITESPACE_CLASS}+`;

export type IssueSearchRow = {
  id: string;
  identifier: string | null;
  title: string;
  description: string | null;
  status: string;
  displayStatus: string;
  priority: string;
  assigneeAgentId: string | null;
  assigneeUserId: string | null;
  projectId: string | null;
  createdAt: Date;
  updatedAt: Date;
  score: number | string;
  matchedFields: string[] | null;
  commentSnippet: string | null;
  commentId: string | null;
  commentSnippetPreNormalized?: boolean;
  commentTokenCoverage?: number | null;
  commentPreviewImageUrl?: string | null;
  documentSnippet: string | null;
  documentTitle: string | null;
  documentKey: string | null;
  documentSnippetPreNormalized?: boolean;
  documentTokenCoverage?: number | null;
  documentPreviewImageUrl?: string | null;
};

function sqlUuidArray(values: string[]) {
  if (values.length === 0) return sql`ARRAY[]::uuid[]`;
  return sql`ARRAY[${sql.join(values.map((value) => sql`${value}`), sql`, `)}]::uuid[]`;
}

export function plainText(value: string | null | undefined) {
  return (value ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/(^|\s)[#>*_~|]+|[#>*_~|]+(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractFirstImageUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = MARKDOWN_IMAGE_PATTERN.exec(value);
  return match ? match[1] : null;
}

export function findFirstMatchIndex(value: string, terms: string[]) {
  const lower = value.toLowerCase();
  let best = -1;
  for (const term of terms) {
    if (term.length === 0) continue;
    const index = lower.indexOf(term.toLowerCase());
    if (index >= 0 && (best < 0 || index < best)) best = index;
  }
  return best;
}

function highlightRanges(value: string, terms: string[]) {
  const lower = value.toLowerCase();
  const ranges: Array<{ start: number; end: number }> = [];
  for (const term of terms) {
    const normalized = term.toLowerCase();
    if (normalized.length === 0) continue;
    let index = lower.indexOf(normalized);
    while (index >= 0) {
      const next = { start: index, end: index + normalized.length };
      const overlaps = ranges.some((range) => next.start < range.end && next.end > range.start);
      if (!overlaps) ranges.push(next);
      index = lower.indexOf(normalized, index + normalized.length);
    }
  }
  return ranges.sort((left, right) => left.start - right.start);
}

export function createSnippet(
  field: string,
  label: string,
  source: string | null | undefined,
  terms: string[],
  options?: { preNormalized?: boolean },
): CompanySearchSnippet | null {
  const text = options?.preNormalized ? (source ?? "") : plainText(source);
  if (!text) return null;
  const firstMatch = findFirstMatchIndex(text, terms);
  const windowStart = firstMatch < 0 ? 0 : Math.max(0, firstMatch - SNIPPET_PREFIX_CHARS);
  const windowEnd = Math.min(text.length, windowStart + SNIPPET_MAX_CHARS);
  const prefix = windowStart > 0 ? "..." : "";
  const suffix = windowEnd < text.length ? "..." : "";
  const slice = text.slice(windowStart, windowEnd).trim();
  const snippetText = `${prefix}${slice}${suffix}`;
  const offset = prefix.length - windowStart;
  return {
    field,
    label,
    text: snippetText,
    highlights: highlightRanges(text, terms)
      .filter((range) => range.end > windowStart && range.start < windowEnd)
      .map((range) => ({
        start: Math.max(0, range.start + offset),
        end: Math.min(snippetText.length, range.end + offset),
      })),
  };
}

export function matchTerms(normalizedQuery: string, tokens: string[]) {
  return [normalizedQuery, ...tokens].filter((term, index, terms) => term.length > 0 && terms.indexOf(term) === index);
}

function snippetTermsForSearch(normalizedQuery: string, tokens: string[], identifierQuery: string) {
  const terms = matchTerms(normalizedQuery, tokens);
  if (identifierQuery && !terms.includes(identifierQuery)) terms.push(identifierQuery);
  return terms.map((term) => term.toLowerCase()).filter((term) => term.length > 0);
}

function sqlFirstMatchPos(col: SQL, lowerTerms: string[]): SQL {
  if (lowerTerms.length === 0) return sql`1`;
  const positions = lowerTerms.map((term) => sql`NULLIF(strpos(lower(${col}), ${term}), 0)`);
  if (positions.length === 1) {
    return sql`COALESCE(${positions[0]!}, 1)`;
  }
  return sql`COALESCE(LEAST(${sql.join(positions, sql`, `)}), 1)`;
}

function sqlPlainTextExpr(sourceExpr: SQL): SQL {
  return sql`
    btrim(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(
              regexp_replace(
                coalesce(${sourceExpr}, ''),
                ${"```.*?```"},
                ' ',
                'gs'
              ),
              ${"`([^`]+)`"},
              ${"\\1"},
              'g'
            ),
            ${"\\[([^]]+)\\]\\([^)]+\\)"},
            ${"\\1"},
            'g'
          ),
          ${SQL_MARKDOWN_EDGE_MARKERS_PATTERN},
          ' ',
          'g'
        ),
        ${SQL_JS_WHITESPACE_RUN_PATTERN},
        ' ',
        'g'
      )
    )
  `;
}

function sqlPreviewImageUrlExpr(bodyCol: SQL): SQL {
  return sql`
    CASE
      WHEN ${bodyCol} IS NOT NULL AND strpos(${bodyCol}, '![') > 0
        THEN substring(${bodyCol} FROM ${SQL_MARKDOWN_IMAGE_PATTERN})
      ELSE NULL
    END
  `;
}

function sqlSubstringCoverageExpr(textExpr: SQL, tokens: string[]): SQL {
  if (tokens.length === 0) return sql`0::int`;
  // Fold the needles through the same SQL lower(...) as the haystack so both
  // sides share the database collation. On Unicode-aware locales an unfolded
  // token like "Éclat" could never count as covered, while on C-locale
  // databases lower() is a no-op and exact-case tokens still match.
  return sql`(${sql.join(
    tokens.map((token) => sql`CASE WHEN strpos(lower(${textExpr}), lower(${token})) > 0 THEN 1 ELSE 0 END`),
    sql` + `,
  )})::int`;
}

function sqlRankCoverageExpr(
  taskSearch: TaskSearch,
  termPredicate: (index: number) => SQL,
): SQL {
  if (taskSearch.tokens.length <= 1) return sql`1::int`;
  return sql`(${sql.join(
    taskSearch.tokens.map((_, index) => sql`CASE WHEN ${termPredicate(index)} THEN 1 ELSE 0 END`),
    sql` + `,
  )})::int`;
}

function buildSnippetWinnerQuery(spec: {
  distinctOn: SQL;
  winnerColumns: SQL;
  fromClause: SQL;
  whereClause: SQL;
  orderByClause: SQL;
  outerColumns: SQL;
  winnerPlainSourceExpr: SQL;
  boundedBodyCol: SQL;
  coverageTextExpr: SQL;
  snippetAlias: string;
  coverageAlias: string;
  previewImageAlias: string;
  tokens: string[];
  lowerTerms: string[];
}): SQL {
  const matchPosExpr = sqlFirstMatchPos(sql`prepared._plain_body`, spec.lowerTerms);
  return sql`
    WITH winner AS (
      SELECT DISTINCT ON (${spec.distinctOn})
        ${spec.winnerColumns}
      FROM ${spec.fromClause}
      WHERE ${spec.whereClause}
      ORDER BY ${spec.orderByClause}
    ),
    prepared AS (
      SELECT
        winner.*,
        ${sqlPlainTextExpr(spec.winnerPlainSourceExpr)} AS _plain_body
      FROM winner
    ),
    bounded AS (
      SELECT
        prepared.*,
        GREATEST(1, ${matchPosExpr} - ${SNIPPET_SQL_BEFORE_CHARS}) AS _slice_start
      FROM prepared
    )
    SELECT
      ${spec.outerColumns},
      substr(bounded._plain_body, bounded._slice_start, ${SNIPPET_SQL_WINDOW_CHARS}) AS ${sql.identifier(spec.snippetAlias)},
      ${sqlSubstringCoverageExpr(spec.coverageTextExpr, spec.tokens)} AS ${sql.identifier(spec.coverageAlias)},
      ${sqlPreviewImageUrlExpr(spec.boundedBodyCol)} AS ${sql.identifier(spec.previewImageAlias)}
    FROM bounded
  `;
}

export function buildCommentSnippetQuery(
  companyId: string,
  issueIds: string[],
  taskSearch: TaskSearch,
  lowerTerms: string[],
): SQL {
  const singleToken = taskSearch.tokens.length <= 1;
  const rankCoverageExpr = sqlRankCoverageExpr(
    taskSearch,
    (index) => taskSearchTermMatch(sql`search_comments.body`, taskSearch, index),
  );
  const orderByClause = singleToken
    ? sql`
        search_comments.issue_id,
        search_comments.updated_at DESC,
        search_comments.id DESC
      `
    : sql`
        search_comments.issue_id,
        CASE WHEN search_comments.body ILIKE ${taskSearch.containsPattern} THEN 0 ELSE 1 END,
        "commentRankCoverage" DESC,
        search_comments.updated_at DESC,
        search_comments.id DESC
      `;

  return buildSnippetWinnerQuery({
    distinctOn: sql`search_comments.issue_id`,
    winnerColumns: sql`
      search_comments.issue_id AS "issueId",
      search_comments.id AS "commentId",
      search_comments.body,
      ${rankCoverageExpr} AS "commentRankCoverage"
    `,
    fromClause: sql`issue_comments search_comments`,
    whereClause: sql`
      search_comments.company_id = ${companyId}
      AND search_comments.issue_id = ANY(${sqlUuidArray(issueIds)})
      AND search_comments.deleted_at IS NULL
      AND ${taskSearchFieldMatch(sql`search_comments.body`, taskSearch)}
    `,
    orderByClause,
    outerColumns: sql`bounded."issueId", bounded."commentId"`,
    winnerPlainSourceExpr: sql`winner.body`,
    boundedBodyCol: sql`bounded.body`,
    coverageTextExpr: sql`coalesce(bounded.body, '')`,
    snippetAlias: "commentSnippet",
    coverageAlias: "commentTokenCoverage",
    previewImageAlias: "commentPreviewImageUrl",
    tokens: taskSearch.tokens,
    lowerTerms,
  });
}

export function buildDocumentSnippetQuery(
  companyId: string,
  issueIds: string[],
  taskSearch: TaskSearch,
  lowerTerms: string[],
): SQL {
  const singleToken = taskSearch.tokens.length <= 1;
  const rankCoverageExpr = sqlRankCoverageExpr(
    taskSearch,
    (index) => sql`${taskSearchTermMatch(sql`search_documents.title`, taskSearch, index)} OR ${taskSearchTermMatch(sql`search_documents.latest_body`, taskSearch, index)}`,
  );
  const orderByClause = singleToken
    ? sql`
        search_issue_documents.issue_id,
        CASE WHEN coalesce(search_documents.title, '') ILIKE ${taskSearch.containsPattern} THEN 0 ELSE 1 END,
        search_documents.updated_at DESC,
        search_documents.id DESC
      `
    : sql`
        search_issue_documents.issue_id,
        CASE
          WHEN coalesce(search_documents.title, '') ILIKE ${taskSearch.containsPattern} THEN 0
          WHEN search_documents.latest_body ILIKE ${taskSearch.containsPattern} THEN 1
          ELSE 2
        END,
        "documentRankCoverage" DESC,
        search_documents.updated_at DESC,
        search_documents.id DESC
      `;

  return buildSnippetWinnerQuery({
    distinctOn: sql`search_issue_documents.issue_id`,
    winnerColumns: sql`
      search_issue_documents.issue_id AS "issueId",
      search_issue_documents.key AS "documentKey",
      search_documents.title AS "documentTitle",
      search_documents.title,
      search_documents.latest_body,
      ${rankCoverageExpr} AS "documentRankCoverage"
    `,
    fromClause: sql`
      issue_documents search_issue_documents
      INNER JOIN documents search_documents
        ON search_documents.id = search_issue_documents.document_id
        AND search_documents.company_id = search_issue_documents.company_id
    `,
    whereClause: sql`
      search_issue_documents.company_id = ${companyId}
      AND search_issue_documents.issue_id = ANY(${sqlUuidArray(issueIds)})
      AND (
        ${taskSearchFieldMatch(sql`search_documents.title`, taskSearch)}
        OR ${taskSearchFieldMatch(sql`search_documents.latest_body`, taskSearch)}
      )
    `,
    orderByClause,
    outerColumns: sql`bounded."issueId", bounded."documentKey", bounded."documentTitle"`,
    winnerPlainSourceExpr: sql`
      CASE
        WHEN winner.title IS NOT NULL AND winner.title <> '' AND winner.latest_body IS NOT NULL AND winner.latest_body <> ''
          THEN winner.title || ' ' || winner.latest_body
        ELSE coalesce(NULLIF(winner.title, ''), winner.latest_body, '')
      END
    `,
    boundedBodyCol: sql`bounded.latest_body`,
    coverageTextExpr: sql`coalesce(bounded.title, '') || ' ' || coalesce(bounded.latest_body, '')`,
    snippetAlias: "documentSnippet",
    coverageAlias: "documentTokenCoverage",
    previewImageAlias: "documentPreviewImageUrl",
    tokens: taskSearch.tokens,
    lowerTerms,
  });
}

export async function enrichIssueSnippets(
  db: Db,
  companyId: string,
  rows: IssueSearchRow[],
  taskSearch: TaskSearch,
): Promise<IssueSearchRow[]> {
  if (taskSearch.tokens.length === 0 || rows.length === 0) return rows;
  const commentIssueIds: string[] = [];
  const documentIssueIds: string[] = [];
  for (const row of rows) {
    const fields = row.matchedFields ?? [];
    if (fields.includes("comment")) commentIssueIds.push(row.id);
    if (fields.includes("document")) documentIssueIds.push(row.id);
  }
  if (commentIssueIds.length === 0 && documentIssueIds.length === 0) return rows;

  const lowerTerms = snippetTermsForSearch(
    taskSearch.normalizedQuery,
    taskSearch.tokens,
    taskSearch.identifierQuery,
  );

  const [commentRows, documentRows] = await Promise.all([
    commentIssueIds.length > 0
      ? (db.execute(buildCommentSnippetQuery(companyId, commentIssueIds, taskSearch, lowerTerms)) as unknown as Promise<Array<{
          issueId: string;
          commentId: string | null;
          commentSnippet: string | null;
          commentTokenCoverage: number | null;
          commentPreviewImageUrl: string | null;
        }>>)
      : Promise.resolve([]),
    documentIssueIds.length > 0
      ? (db.execute(buildDocumentSnippetQuery(companyId, documentIssueIds, taskSearch, lowerTerms)) as unknown as Promise<Array<{
          issueId: string;
          documentKey: string | null;
          documentTitle: string | null;
          documentSnippet: string | null;
          documentTokenCoverage: number | null;
          documentPreviewImageUrl: string | null;
        }>>)
      : Promise.resolve([]),
  ]);

  const commentByIssueId = new Map(commentRows.map((row) => [row.issueId, row]));
  const documentByIssueId = new Map(documentRows.map((row) => [row.issueId, row]));

  return rows.map((row) => {
    const comment = commentByIssueId.get(row.id);
    const document = documentByIssueId.get(row.id);
    if (!comment && !document) return row;
    return {
      ...row,
      commentId: comment?.commentId ?? row.commentId,
      commentSnippet: comment?.commentSnippet ?? row.commentSnippet,
      commentSnippetPreNormalized: comment ? true : row.commentSnippetPreNormalized,
      commentTokenCoverage: comment?.commentTokenCoverage ?? row.commentTokenCoverage,
      commentPreviewImageUrl: comment?.commentPreviewImageUrl ?? row.commentPreviewImageUrl,
      documentKey: document?.documentKey ?? row.documentKey,
      documentTitle: document?.documentTitle ?? row.documentTitle,
      documentSnippet: document?.documentSnippet ?? row.documentSnippet,
      documentSnippetPreNormalized: document ? true : row.documentSnippetPreNormalized,
      documentTokenCoverage: document?.documentTokenCoverage ?? row.documentTokenCoverage,
      documentPreviewImageUrl: document?.documentPreviewImageUrl ?? row.documentPreviewImageUrl,
    };
  });
}
