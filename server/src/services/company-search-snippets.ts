import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { documents, issueComments, type Db } from "@paperclipai/db";
import type { CompanySearchSnippet } from "@paperclipai/shared";
import {
  taskSearchFieldMatch,
  taskSearchTermMatch,
  type TaskSearch,
} from "./task-search.js";

const SNIPPET_MAX_CHARS = 240;
const SNIPPET_PREFIX_CHARS = 80;
const SNIPPET_SQL_RAW_LIMIT = 4096;
const SNIPPET_SQL_BEFORE_CHARS = 1024;
const SNIPPET_SQL_WINDOW_CHARS = 3072;
const MARKDOWN_IMAGE_PATTERN = /!\[[^\]]*\]\(\s*([^)\s]+)(?:\s+"[^"]*")?\s*\)/;
const SQL_MARKDOWN_IMAGE_PATTERN = '!\\[[^]]*\\]\\([[:space:]]*([^)[:space:]]+)(?:[[:space:]]+"[^"]*")?[[:space:]]*\\)';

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
  commentTokenCoverage?: number | null;
  commentPreviewImageUrl?: string | null;
  documentSnippet: string | null;
  documentTitle: string | null;
  documentKey: string | null;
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
): CompanySearchSnippet | null {
  const text = plainText(source);
  if (!text) return null;
  const firstMatch = findFirstMatchIndex(text, terms);
  const windowStart = firstMatch < 0 ? 0 : Math.max(0, firstMatch - 80);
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

function sqlPreviewImageUrlExpr(bodyCol: SQL): SQL {
  return sql`
    CASE
      WHEN ${bodyCol} IS NOT NULL
        AND char_length(${bodyCol}) > ${SNIPPET_SQL_RAW_LIMIT}
        AND strpos(${bodyCol}, '![') > 0
        THEN substring(${bodyCol} FROM ${SQL_MARKDOWN_IMAGE_PATTERN})
      ELSE NULL
    END
  `;
}

function sqlSubstringCoverageExpr(textExpr: SQL, tokens: string[]): SQL {
  if (tokens.length === 0) return sql`0::int`;
  return sql`(${sql.join(
    tokens.map((token) => sql`CASE WHEN strpos(lower(${textExpr}), ${token}) > 0 THEN 1 ELSE 0 END`),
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

function hasClippedMarkdownBoundary(
  rawWindow: string,
  truncatedLeft: boolean,
  truncatedRight: boolean,
): boolean {
  if (truncatedLeft) {
    const firstCloseLink = rawWindow.indexOf("](");
    const firstOpenBracket = rawWindow.indexOf("[");
    if (firstCloseLink >= 0 && (firstOpenBracket < 0 || firstCloseLink < firstOpenBracket)) {
      return true;
    }
    const firstCloseParen = rawWindow.indexOf(")");
    const firstOpenParen = rawWindow.indexOf("(");
    if (firstCloseParen >= 0 && (firstOpenParen < 0 || firstCloseParen < firstOpenParen)) {
      return true;
    }
    if (rawWindow.includes("```")) return true;
  }
  if (truncatedRight) {
    const lastOpenBracket = rawWindow.lastIndexOf("[");
    const lastCloseParen = rawWindow.lastIndexOf(")");
    if (lastOpenBracket >= 0 && lastOpenBracket > lastCloseParen) {
      return true;
    }
    const lastCloseLink = rawWindow.lastIndexOf("](");
    if (lastCloseLink >= 0 && lastCloseLink > lastCloseParen) {
      return true;
    }
    if (rawWindow.includes("```")) return true;
  }
  return false;
}

function needsFullBodyFallback(
  rawWindow: string | null,
  combinedSource: string | null,
  truncatedLeft: boolean,
  truncatedRight: boolean,
  lowerTerms: string[],
): boolean {
  if (!truncatedLeft && !truncatedRight) return false;
  if (!rawWindow) return false;
  if (hasClippedMarkdownBoundary(rawWindow, truncatedLeft, truncatedRight)) {
    return true;
  }
  const cleaned = plainText(combinedSource);
  const firstVisibleMatch = findFirstMatchIndex(cleaned, lowerTerms);
  if (firstVisibleMatch < 0) return true;
  if (truncatedLeft) {
    const bodyCleaned = combinedSource === rawWindow ? cleaned : plainText(rawWindow);
    const firstBodyMatch = combinedSource === rawWindow
      ? firstVisibleMatch
      : findFirstMatchIndex(bodyCleaned, lowerTerms);
    if (firstBodyMatch <= SNIPPET_PREFIX_CHARS) {
      return true;
    }
  }
  if (truncatedRight) {
    const windowStart = Math.max(0, firstVisibleMatch - SNIPPET_PREFIX_CHARS);
    if (cleaned.length - windowStart <= SNIPPET_MAX_CHARS) {
      return true;
    }
  }
  return false;
}

function buildSnippetWinnerQuery(spec: {
  distinctOn: SQL;
  winnerColumns: SQL;
  fromClause: SQL;
  whereClause: SQL;
  orderByClause: SQL;
  outerColumns: SQL;
  winnerBodyCol: SQL;
  boundedBodyCol: SQL;
  coverageTextExpr: SQL;
  snippetAlias: string;
  truncatedLeftAlias: string;
  truncatedRightAlias: string;
  coverageAlias: string;
  previewImageAlias: string;
  tokens: string[];
  lowerTerms: string[];
  titleMatchExpr?: SQL;
}): SQL {
  const rawMatchPos = sqlFirstMatchPos(sql`prepared._text_body`, spec.lowerTerms);
  const matchPosExpr = spec.titleMatchExpr
    ? sql`CASE WHEN ${spec.titleMatchExpr} THEN 1 ELSE ${rawMatchPos} END`
    : rawMatchPos;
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
        CASE
          WHEN ${spec.winnerBodyCol} IS NULL OR char_length(${spec.winnerBodyCol}) <= ${SNIPPET_SQL_RAW_LIMIT} THEN NULL
          WHEN strpos(${spec.winnerBodyCol}, ${"```"}) > 0 THEN regexp_replace(${spec.winnerBodyCol}, ${"```.*?```"}, ' ', 'gs')
          ELSE ${spec.winnerBodyCol}
        END AS _text_body
      FROM winner
    ),
    bounded AS (
      SELECT
        prepared.*,
        CASE
          WHEN prepared._text_body IS NULL THEN 1
          ELSE GREATEST(1, ${matchPosExpr} - ${SNIPPET_SQL_BEFORE_CHARS})
        END AS _slice_start
      FROM prepared
    )
    SELECT
      ${spec.outerColumns},
      CASE
        WHEN bounded._text_body IS NULL THEN ${spec.boundedBodyCol}
        ELSE substr(bounded._text_body, bounded._slice_start, ${SNIPPET_SQL_WINDOW_CHARS})
      END AS ${sql.identifier(spec.snippetAlias)},
      (bounded._text_body IS NOT NULL AND bounded._slice_start > 1) AS ${sql.identifier(spec.truncatedLeftAlias)},
      (bounded._text_body IS NOT NULL AND bounded._slice_start + ${SNIPPET_SQL_WINDOW_CHARS} - 1 < char_length(bounded._text_body)) AS ${sql.identifier(spec.truncatedRightAlias)},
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
    winnerBodyCol: sql`winner.body`,
    boundedBodyCol: sql`bounded.body`,
    coverageTextExpr: sql`coalesce(bounded.body, '')`,
    snippetAlias: "commentSnippet",
    truncatedLeftAlias: "commentSnippetTruncatedLeft",
    truncatedRightAlias: "commentSnippetTruncatedRight",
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
  const titleMatchExpr = lowerTerms.length === 0
    ? sql`false`
    : sql`(${sql.join(lowerTerms.map((term) => sql`strpos(lower(coalesce(prepared.title, '')), ${term}) > 0`), sql` OR `)})`;

  return buildSnippetWinnerQuery({
    distinctOn: sql`search_issue_documents.issue_id`,
    winnerColumns: sql`
      search_issue_documents.issue_id AS "issueId",
      search_issue_documents.key AS "documentKey",
      search_documents.id AS "documentId",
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
    outerColumns: sql`bounded."issueId", bounded."documentId", bounded."documentKey", bounded."documentTitle"`,
    winnerBodyCol: sql`winner.latest_body`,
    boundedBodyCol: sql`bounded.latest_body`,
    coverageTextExpr: sql`coalesce(bounded.title, '') || ' ' || coalesce(bounded.latest_body, '')`,
    snippetAlias: "documentSnippet",
    truncatedLeftAlias: "documentSnippetTruncatedLeft",
    truncatedRightAlias: "documentSnippetTruncatedRight",
    coverageAlias: "documentTokenCoverage",
    previewImageAlias: "documentPreviewImageUrl",
    tokens: taskSearch.tokens,
    lowerTerms,
    titleMatchExpr,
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
          commentSnippetTruncatedLeft: boolean;
          commentSnippetTruncatedRight: boolean;
          commentTokenCoverage: number | null;
          commentPreviewImageUrl: string | null;
        }>>)
      : Promise.resolve([]),
    documentIssueIds.length > 0
      ? (db.execute(buildDocumentSnippetQuery(companyId, documentIssueIds, taskSearch, lowerTerms)) as unknown as Promise<Array<{
          issueId: string;
          documentId: string | null;
          documentKey: string | null;
          documentTitle: string | null;
          documentSnippet: string | null;
          documentSnippetTruncatedLeft: boolean;
          documentSnippetTruncatedRight: boolean;
          documentTokenCoverage: number | null;
          documentPreviewImageUrl: string | null;
        }>>)
      : Promise.resolve([]),
  ]);

  const fallbackCommentIds = commentRows
    .filter((row) =>
      row.commentId
      && needsFullBodyFallback(
        row.commentSnippet,
        row.commentSnippet,
        row.commentSnippetTruncatedLeft,
        row.commentSnippetTruncatedRight,
        lowerTerms,
      ),
    )
    .map((row) => row.commentId!);
  const fallbackDocumentIds = documentRows
    .filter((row) =>
      row.documentId
      && needsFullBodyFallback(
        row.documentSnippet,
        [row.documentTitle, row.documentSnippet].filter(Boolean).join(" "),
        row.documentSnippetTruncatedLeft,
        row.documentSnippetTruncatedRight,
        lowerTerms,
      ),
    )
    .map((row) => row.documentId!);

  const [fallbackComments, fallbackDocuments] = await Promise.all([
    fallbackCommentIds.length > 0
      ? db
        .select({ id: issueComments.id, body: issueComments.body })
        .from(issueComments)
        .where(and(eq(issueComments.companyId, companyId), inArray(issueComments.id, fallbackCommentIds)))
      : Promise.resolve([]),
    fallbackDocumentIds.length > 0
      ? db
        .select({ id: documents.id, latestBody: documents.latestBody })
        .from(documents)
        .where(and(eq(documents.companyId, companyId), inArray(documents.id, fallbackDocumentIds)))
      : Promise.resolve([]),
  ]);

  const fallbackCommentBodyById = new Map(fallbackComments.map((row) => [row.id, row.body]));
  const fallbackDocumentBodyById = new Map(fallbackDocuments.map((row) => [row.id, row.latestBody]));

  const commentByIssueId = new Map(commentRows.map((row) => [row.issueId, row]));
  const documentByIssueId = new Map(documentRows.map((row) => [row.issueId, row]));

  return rows.map((row) => {
    const comment = commentByIssueId.get(row.id);
    const document = documentByIssueId.get(row.id);
    if (!comment && !document) return row;
    const commentSnippet = comment?.commentId && fallbackCommentBodyById.has(comment.commentId)
      ? fallbackCommentBodyById.get(comment.commentId)!
      : (comment?.commentSnippet ?? row.commentSnippet);
    const documentSnippet = document?.documentId && fallbackDocumentBodyById.has(document.documentId)
      ? fallbackDocumentBodyById.get(document.documentId)!
      : (document?.documentSnippet ?? row.documentSnippet);
    return {
      ...row,
      commentId: comment?.commentId ?? row.commentId,
      commentSnippet,
      commentTokenCoverage: comment?.commentTokenCoverage ?? row.commentTokenCoverage,
      commentPreviewImageUrl: comment?.commentPreviewImageUrl ?? row.commentPreviewImageUrl,
      documentKey: document?.documentKey ?? row.documentKey,
      documentTitle: document?.documentTitle ?? row.documentTitle,
      documentSnippet,
      documentTokenCoverage: document?.documentTokenCoverage ?? row.documentTokenCoverage,
      documentPreviewImageUrl: document?.documentPreviewImageUrl ?? row.documentPreviewImageUrl,
    };
  });
}
