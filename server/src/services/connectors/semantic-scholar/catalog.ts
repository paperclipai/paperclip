import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SEMANTIC_SCHOLAR_API_URL = "https://api.semanticscholar.org/graph/v1";
export const SEMANTIC_SCHOLAR_RECOMMENDATIONS_URL = "https://api.semanticscholar.org/recommendations/v1";
export const SEMANTIC_SCHOLAR_PUBLIC_METHOD = "rest-public";
export const SEMANTIC_SCHOLAR_API_KEY_METHOD = "rest-api-key";
export const SEMANTIC_SCHOLAR_METHODS = [
  SEMANTIC_SCHOLAR_PUBLIC_METHOD,
  SEMANTIC_SCHOLAR_API_KEY_METHOD,
] as const;

const SAFE_PAPER_ID_RE = /^[^\s?#\x00-\x1f\x7f]+$/;
const SAFE_AUTHOR_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const YEAR_FILTER_RE = /^(\d{4}(-\d{4}|-)?|-\d{4})$/;

const paperIdSchema = z.string().trim().min(1).max(256).refine(
  (value) =>
    SAFE_PAPER_ID_RE.test(value)
    && !value.includes("..")
    && !value.includes("\\")
    && !value.startsWith("/")
    && !value.endsWith("/")
    && !value.includes("//"),
  "Paper ID must be a valid Semantic Scholar paperId or prefixed identifier (e.g. DOI:..., ARXIV:..., CorpusId:...) without whitespace or path traversal.",
);

const authorIdSchema = z.string().trim().min(1).max(64).refine(
  (value) => SAFE_AUTHOR_ID_RE.test(value),
  "Author ID must be a valid Semantic Scholar authorId.",
);

const nonEmptyQuery = z.string().trim().min(1).max(500);
const nonEmptyTag = z.string().trim().min(1).max(100);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `semantic_scholar_${name}`, title, description, risk, schema };
}

export const semanticScholarOperations = [
  operation(
    "search_papers",
    "Search papers",
    "Search Semantic Scholar academic papers by keyword query with optional year, field-of-study, publication type, venue, open-access, and minimum citation filters.",
    "read",
    z.object({
      query: nonEmptyQuery.describe("Search query text (e.g. 'attention is all you need')."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum papers to return (1-100, default 10)."),
      offset: z.number().int().min(0).max(9999).optional().describe("Pagination offset (default 0)."),
      year: z.string().trim().regex(YEAR_FILTER_RE, "Year must be YYYY, YYYY-YYYY, YYYY-, or -YYYY.").optional().describe("Publication year or range (e.g. '2023', '2020-2024', '2022-', '-2019')."),
      fieldsOfStudy: z.array(nonEmptyTag).min(1).max(20).optional().describe("Optional fields of study filter (e.g. ['Computer Science', 'Medicine'])."),
      publicationTypes: z.array(nonEmptyTag).min(1).max(20).optional().describe("Optional publication types (e.g. ['JournalArticle', 'Conference'])."),
      venue: z.array(nonEmptyTag).min(1).max(20).optional().describe("Optional venue names or ISO4 abbreviations (e.g. ['NeurIPS', 'Nature'])."),
      minCitationCount: z.number().int().min(0).optional().describe("Minimum number of citations."),
      openAccessPdf: z.boolean().optional().describe("When true, restrict results to papers with an open-access PDF."),
    }).strict(),
  ),
  operation(
    "get_paper",
    "Get paper details",
    "Retrieve full metadata for a Semantic Scholar paper by paperId or prefixed identifier (DOI:, ARXIV:, CorpusId:, PMID:, PMCID:, ACL:, MAG:), including abstract, TLDR, authors, venue, citation counts, and open-access PDF link.",
    "read",
    z.object({
      paperId: paperIdSchema.describe("Semantic Scholar paperId or prefixed ID (e.g. '204e3073870fae3d05bcbc2f6a8e263d9b72e776' or 'ARXIV:1706.03762')."),
    }).strict(),
  ),
  operation(
    "get_paper_citations",
    "Get paper citations",
    "List papers that cite a given Semantic Scholar paper.",
    "read",
    z.object({
      paperId: paperIdSchema.describe("Semantic Scholar paperId or prefixed ID."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum citing papers to return (1-100, default 20)."),
      offset: z.number().int().min(0).max(9999).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_paper_references",
    "Get paper references",
    "List papers referenced by a given Semantic Scholar paper.",
    "read",
    z.object({
      paperId: paperIdSchema.describe("Semantic Scholar paperId or prefixed ID."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum referenced papers to return (1-100, default 20)."),
      offset: z.number().int().min(0).max(9999).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "recommend_papers",
    "Recommend related papers",
    "Return Semantic Scholar recommended papers similar to a given seed paper.",
    "read",
    z.object({
      paperId: paperIdSchema.describe("Seed Semantic Scholar paperId or prefixed ID."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum recommendations to return (1-100, default 10)."),
      from: z.enum(["recent", "all-cs"]).optional().describe("Recommendation pool ('recent' or 'all-cs', default 'recent')."),
    }).strict(),
  ),
  operation(
    "search_authors",
    "Search authors",
    "Search Semantic Scholar author profiles by name.",
    "read",
    z.object({
      query: nonEmptyQuery.describe("Author name query (e.g. 'Ashish Vaswani')."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum authors to return (1-100, default 10)."),
      offset: z.number().int().min(0).max(9999).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_author",
    "Get author profile",
    "Retrieve a Semantic Scholar author's profile, affiliations, h-index, citation count, paper count, and homepage.",
    "read",
    z.object({
      authorId: authorIdSchema.describe("Semantic Scholar authorId (e.g. '1630664874')."),
    }).strict(),
  ),
  operation(
    "get_author_papers",
    "Get author papers",
    "List papers published by a Semantic Scholar author.",
    "read",
    z.object({
      authorId: authorIdSchema.describe("Semantic Scholar authorId."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum papers to return (1-100, default 20)."),
      offset: z.number().int().min(0).max(9999).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
];

export const SEMANTIC_SCHOLAR_TOOLS = semanticScholarOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function semanticScholarRisk(name: string): "read" | "write" | "destructive" {
  return semanticScholarOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(SEMANTIC_SCHOLAR_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, semanticScholarRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: semanticScholarRisk(tool.name),
}]));

export function isCurrentSemanticScholarCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
    && current.versionHash === entry.versionHash
    && current.schemaHash === entry.schemaHash
    && current.riskLevel === entry.riskLevel,
  );
}

export function isSemanticScholarConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "semantic-scholar"
    && (methodKey === SEMANTIC_SCHOLAR_PUBLIC_METHOD || methodKey === SEMANTIC_SCHOLAR_API_KEY_METHOD)
    && (url === SEMANTIC_SCHOLAR_API_URL || url === `${SEMANTIC_SCHOLAR_API_URL}/`);
}
