import {
  ISSUE_PRIORITIES,
  type CompanyArtifact,
  type CompanySearchArtifactSummary,
  type CompanySearchIssueSummary,
  type CompanySearchResult,
  type CompanySearchSnippet,
} from "@paperclipai/shared";
import { parseTaskSearch } from "./task-search.js";
import {
  createSnippet,
  extractFirstImageUrl,
  matchTerms,
  type IssueSearchRow,
} from "./company-search-snippets.js";

export type SimpleSearchRow = {
  id: string;
  title: string;
  description: string | null;
  role?: string | null;
  createdAt: Date;
  updatedAt: Date;
};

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

export function priorityRank(priority: string | null | undefined) {
  const index = (ISSUE_PRIORITIES as readonly string[]).indexOf(priority ?? "");
  return index >= 0 ? index : ISSUE_PRIORITIES.length;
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
      preNormalized: row.commentSnippetPreNormalized === true,
      tokenCoverage: row.commentTokenCoverage,
    },
    {
      field: "document",
      label: row.documentTitle || "Document",
      text: row.documentSnippetPreNormalized
        ? row.documentSnippet
        : [row.documentTitle, row.documentSnippet].filter(Boolean).join(" "),
      preNormalized: row.documentSnippetPreNormalized === true,
      tokenCoverage: row.documentTokenCoverage,
    },
  ].filter((source) => matchedFields.has(source.field));
  const coverage = (source: { text: string | null; tokenCoverage?: number | null }) =>
    source.tokenCoverage ?? tokens.filter((term) => (source.text ?? "").toLowerCase().includes(term.toLowerCase())).length;
  context.sort((left, right) => coverage(right) - coverage(left));
  const contextSnippets = context.map((source) =>
    createSnippet(source.field, source.label, source.text, terms, { preNormalized: source.preNormalized }),
  );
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
  const foldedQuery = normalizedQuery.toLowerCase();
  let score = haystack.includes(foldedQuery) ? 90 : 0;
  for (const token of tokens) {
    if (haystack.includes(token.toLowerCase())) score += 20;
  }
  if (row.title.toLowerCase().startsWith(foldedQuery)) score += 80;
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
