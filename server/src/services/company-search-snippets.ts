import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { documents, issueComments, type Db } from "@paperclipai/db";
import {
  ISSUE_PRIORITIES,
  type CompanyArtifact,
  type CompanySearchArtifactSummary,
  type CompanySearchIssueSummary,
  type CompanySearchResult,
  type CompanySearchSnippet,
} from "@paperclipai/shared";
import {
  parseTaskSearch,
  taskSearchFieldMatch,
  taskSearchTermMatch,
  type TaskSearch,
} from "./task-search.js";

const SNIPPET_MAX_CHARS = 240;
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

export type SimpleSearchRow = {
  id: string;
  title: string;
  description: string | null;
  role?: string | null;
  createdAt: Date;
  updatedAt: Date;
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

function findFirstMatchIndex(value: string, terms: string[]) {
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

export function iso(value: Date | string | null | undefined) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export function routePrefix(issuePrefix: string | null | undefined) {
  return issuePrefix?.trim() || "company";
}

export function issueHref(prefix: string, issue: { id: string; identifier: string | null }, suffix = "") {
  return `/${prefix}/issues/${encodeURIComponent(issue.identifier ?? issue.id)}${suffix}`;
}

export function matchTerms(normalizedQuery: string, tokens: string[]) {
  return [normalizedQuery, ...tokens].filter((term, index, terms) => term.length > 0 && terms.indexOf(term) === index);
}

export function priorityRank(priority: string | null | undefined) {
  const index = (ISSUE_PRIORITIES as readonly string[]).indexOf(priority ?? "");
  return index >= 0 ? index : ISSUE_PRIORITIES.length;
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

function sqlBoundedSnippetExpr(bodyCol: SQL, lowerTerms: string[], titleMatchExpr?: SQL): SQL {
  const effectiveBody = sql`
    CASE
      WHEN strpos(${bodyCol}, ${"```"}) > 0 THEN regexp_replace(${bodyCol}, ${"```.*?```"}, ' ', 'gs')
      ELSE ${bodyCol}
    END
  `;
  const rawMatchPos = sqlFirstMatchPos(sql`prepared.text_body`, lowerTerms);
  const matchPosExpr = titleMatchExpr
    ? sql`CASE WHEN ${titleMatchExpr} THEN 1 ELSE ${rawMatchPos} END`
    : rawMatchPos;
  return sql`
    CASE
      WHEN ${bodyCol} IS NULL OR char_length(${bodyCol}) <= ${SNIPPET_SQL_RAW_LIMIT} THEN ${bodyCol}
      ELSE (
        SELECT substr(
          prepared.text_body,
          GREATEST(1, ${matchPosExpr} - ${SNIPPET_SQL_BEFORE_CHARS}),
          ${SNIPPET_SQL_WINDOW_CHARS}
        )
        FROM (SELECT ${effectiveBody} AS text_body) prepared
      )
    END
  `;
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

export function buildCommentSnippetQuery(
  companyId: string,
  issueIds: string[],
  taskSearch: TaskSearch,
  lowerTerms: string[],
): SQL {
  const singleToken = taskSearch.tokens.length <= 1;
  const rankCoverageExpr = singleToken
    ? sql`1::int`
    : sql`(${sql.join(
      taskSearch.tokens.map((_, index) => sql`CASE WHEN ${taskSearchTermMatch(sql`search_comments.body`, taskSearch, index)} THEN 1 ELSE 0 END`),
      sql` + `,
    )})::int`;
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
  const substringCoverageExpr = sqlSubstringCoverageExpr(sql`coalesce(winner.body, '')`, taskSearch.tokens);
  return sql`
    WITH winner AS (
      SELECT DISTINCT ON (search_comments.issue_id)
        search_comments.issue_id AS "issueId",
        search_comments.id AS "commentId",
        search_comments.body,
        ${rankCoverageExpr} AS "commentRankCoverage"
      FROM issue_comments search_comments
      WHERE search_comments.company_id = ${companyId}
        AND search_comments.issue_id = ANY(${sqlUuidArray(issueIds)})
        AND search_comments.deleted_at IS NULL
        AND ${taskSearchFieldMatch(sql`search_comments.body`, taskSearch)}
      ORDER BY ${orderByClause}
    )
    SELECT
      winner."issueId",
      winner."commentId",
      ${sqlBoundedSnippetExpr(sql`winner.body`, lowerTerms)} AS "commentSnippet",
      (winner.body IS NOT NULL AND char_length(winner.body) > ${SNIPPET_SQL_RAW_LIMIT}) AS "commentSnippetTruncated",
      ${substringCoverageExpr} AS "commentTokenCoverage",
      ${sqlPreviewImageUrlExpr(sql`winner.body`)} AS "commentPreviewImageUrl"
    FROM winner
  `;
}

export function buildDocumentSnippetQuery(
  companyId: string,
  issueIds: string[],
  taskSearch: TaskSearch,
  lowerTerms: string[],
): SQL {
  const singleToken = taskSearch.tokens.length <= 1;
  const rankCoverageExpr = singleToken
    ? sql`1::int`
    : sql`(${sql.join(
      taskSearch.tokens.map((_, index) => sql`CASE WHEN ${taskSearchTermMatch(sql`search_documents.title`, taskSearch, index)} OR ${taskSearchTermMatch(sql`search_documents.latest_body`, taskSearch, index)} THEN 1 ELSE 0 END`),
      sql` + `,
    )})::int`;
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
    : sql`(${sql.join(lowerTerms.map((term) => sql`strpos(lower(coalesce(winner.title, '')), ${term}) > 0`), sql` OR `)})`;
  const substringCoverageExpr = sqlSubstringCoverageExpr(
    sql`coalesce(winner.title, '') || ' ' || coalesce(winner.latest_body, '')`,
    taskSearch.tokens,
  );

  return sql`
    WITH winner AS (
      SELECT DISTINCT ON (search_issue_documents.issue_id)
        search_issue_documents.issue_id AS "issueId",
        search_issue_documents.key AS "documentKey",
        search_documents.id AS "documentId",
        search_documents.title AS "documentTitle",
        search_documents.title,
        search_documents.latest_body,
        ${rankCoverageExpr} AS "documentRankCoverage"
      FROM issue_documents search_issue_documents
      INNER JOIN documents search_documents
        ON search_documents.id = search_issue_documents.document_id
        AND search_documents.company_id = search_issue_documents.company_id
      WHERE search_issue_documents.company_id = ${companyId}
        AND search_issue_documents.issue_id = ANY(${sqlUuidArray(issueIds)})
        AND (
          ${taskSearchFieldMatch(sql`search_documents.title`, taskSearch)}
          OR ${taskSearchFieldMatch(sql`search_documents.latest_body`, taskSearch)}
        )
      ORDER BY ${orderByClause}
    )
    SELECT
      winner."issueId",
      winner."documentId",
      winner."documentKey",
      winner."documentTitle",
      ${sqlBoundedSnippetExpr(sql`winner.latest_body`, lowerTerms, titleMatchExpr)} AS "documentSnippet",
      (winner.latest_body IS NOT NULL AND char_length(winner.latest_body) > ${SNIPPET_SQL_RAW_LIMIT}) AS "documentSnippetTruncated",
      ${substringCoverageExpr} AS "documentTokenCoverage",
      ${sqlPreviewImageUrlExpr(sql`winner.latest_body`)} AS "documentPreviewImageUrl"
    FROM winner
  `;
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
          commentSnippetTruncated: boolean;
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
          documentSnippetTruncated: boolean;
          documentTokenCoverage: number | null;
          documentPreviewImageUrl: string | null;
        }>>)
      : Promise.resolve([]),
  ]);

  const fallbackCommentIds = commentRows
    .filter((row) => row.commentSnippetTruncated && row.commentId && findFirstMatchIndex(plainText(row.commentSnippet), lowerTerms) < 0)
    .map((row) => row.commentId!);
  const fallbackDocumentIds = documentRows
    .filter((row) =>
      row.documentSnippetTruncated
      && row.documentId
      && findFirstMatchIndex(plainText([row.documentTitle, row.documentSnippet].filter(Boolean).join(" ")), lowerTerms) < 0,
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

export function selectPrimarySnippets(row: IssueSearchRow, normalizedQuery: string, tokens: string[]) {
  const terms = matchTerms(normalizedQuery, tokens);
  const identifierQuery = parseTaskSearch(normalizedQuery).identifierQuery;
  if (!terms.includes(identifierQuery)) terms.push(identifierQuery);
  const matchedFields = new Set(row.matchedFields ?? []);
  const candidates: Array<CompanySearchSnippet | null> = [];
  if (matchedFields.has("identifier")) {
    candidates.push(createSnippet("identifier", "Identifier", row.identifier, terms));
  }
  if (matchedFields.has("title")) {
    candidates.push(createSnippet("title", "Title", row.title, terms));
  }
  const description = matchedFields.has("description")
    ? createSnippet("description", "Description", row.description, terms) : null;
  const directMatch = Number(row.score) >= 3000 || Number(row.score) < 2000;
  if (directMatch) candidates.push(description);
  const context = [
    {
      field: "comment",
      label: "Comment",
      text: row.commentSnippet,
      tokenCoverage: row.commentTokenCoverage,
    },
    {
      field: "document",
      label: row.documentTitle || "Document",
      text: [row.documentTitle, row.documentSnippet].filter(Boolean).join(" "),
      tokenCoverage: row.documentTokenCoverage,
    },
  ].filter((source) => matchedFields.has(source.field));
  const coverage = (source: { text: string | null; tokenCoverage?: number | null }) =>
    source.tokenCoverage ?? tokens.filter((term) => (source.text ?? "").toLowerCase().includes(term)).length;
  context.sort((left, right) => coverage(right) - coverage(left));
  const contextSnippets = context.map((source) => createSnippet(source.field, source.label, source.text, terms));
  if (directMatch) candidates.push(...contextSnippets);
  else candidates.unshift(...contextSnippets);
  if (!directMatch) candidates.push(description);
  return candidates.filter((snippet): snippet is CompanySearchSnippet => Boolean(snippet)).slice(0, 2);
}

export function issueResult(
  row: IssueSearchRow,
  prefix: string,
  normalizedQuery: string,
  tokens: string[],
): CompanySearchResult {
  const snippets = selectPrimarySnippets(row, normalizedQuery, tokens);
  const sourceLabel = snippets[0]?.label ?? null;
  const documentSuffix = row.documentKey ? `#document-${encodeURIComponent(row.documentKey)}` : "";
  const commentSuffix = row.commentId ? `#comment-${encodeURIComponent(row.commentId)}` : "";
  const directMatch = Number(row.score) >= 3000 || Number(row.score) < 2000;
  const evidence = snippets.find((snippet) => snippet.field === "comment" || snippet.field === "document");
  const suffix = directMatch ? "" : evidence?.field === "comment" ? commentSuffix
    : evidence?.field === "document" ? documentSuffix : "";
  const issue: CompanySearchIssueSummary = {
    id: row.id,
    identifier: row.identifier,
    title: row.title,
    status: row.status as CompanySearchIssueSummary["status"],
    displayStatus: row.displayStatus as CompanySearchIssueSummary["displayStatus"],
    priority: row.priority as CompanySearchIssueSummary["priority"],
    assigneeAgentId: row.assigneeAgentId,
    assigneeUserId: row.assigneeUserId,
    projectId: row.projectId,
    updatedAt: iso(row.updatedAt)!,
  };
  const previewImageUrl =
    extractFirstImageUrl(row.description) ??
    row.commentPreviewImageUrl ??
    extractFirstImageUrl(row.commentSnippet) ??
    row.documentPreviewImageUrl ??
    extractFirstImageUrl(row.documentSnippet);
  return {
    id: row.id,
    type: "issue",
    score: Number(row.score),
    title: row.identifier ? `${row.identifier} ${row.title}` : row.title,
    href: issueHref(prefix, row, suffix),
    matchedFields: row.matchedFields ?? [],
    sourceLabel,
    snippet: snippets[0]?.text ?? null,
    snippets,
    issue,
    updatedAt: issue.updatedAt,
    previewImageUrl,
  };
}

export function scoreSimpleRow(row: SimpleSearchRow, normalizedQuery: string, tokens: string[]) {
  const haystack = [row.title, row.description, row.role].filter(Boolean).join(" ").toLowerCase();
  let score = haystack.includes(normalizedQuery) ? 90 : 0;
  for (const token of tokens) {
    if (haystack.includes(token)) score += 20;
  }
  if (row.title.toLowerCase().startsWith(normalizedQuery)) score += 80;
  return score * 10;
}

export function artifactResult(
  artifact: CompanyArtifact,
  normalizedQuery: string,
  tokens: string[],
): CompanySearchResult {
  const terms = matchTerms(normalizedQuery, tokens);
  const snippet = createSnippet(
    "artifact",
    "Artifact",
    artifact.previewText ?? artifact.title,
    terms,
  );
  const summary: CompanySearchArtifactSummary = {
    id: artifact.id,
    source: artifact.source,
    mediaKind: artifact.mediaKind,
    issueId: artifact.issue.id,
    issueIdentifier: artifact.issue.identifier,
    issueTitle: artifact.issue.title,
    projectId: artifact.project?.id ?? null,
    projectName: artifact.project?.name ?? null,
    updatedAt: artifact.updatedAt,
  };
  const score = scoreSimpleRow({
    id: artifact.id,
    title: artifact.title,
    description: [artifact.previewText, artifact.issue.identifier, artifact.issue.title, artifact.project?.name]
      .filter(Boolean)
      .join(" "),
    createdAt: new Date(artifact.updatedAt),
    updatedAt: new Date(artifact.updatedAt),
  }, normalizedQuery, tokens);
  return {
    id: artifact.id,
    type: "artifact",
    score,
    title: artifact.title,
    href: artifact.href,
    matchedFields: ["artifact"],
    sourceLabel: snippet?.label ?? "Artifact",
    snippet: snippet?.text ?? artifact.previewText,
    snippets: snippet ? [snippet] : [],
    artifact: summary,
    updatedAt: artifact.updatedAt,
    previewImageUrl: artifact.mediaKind === "image" ? artifact.contentPath : null,
  };
}
