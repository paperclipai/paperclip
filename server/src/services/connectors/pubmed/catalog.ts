import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PUBMED_API_URL = "https://eutils.ncbi.nlm.nih.gov/entrez/eutils";
export const PUBMED_PUBLIC_METHOD = "rest-public";
export const PUBMED_API_KEY_METHOD = "rest-api-key";

const pmid = z.string().regex(/^\d{1,12}$/).describe("Numeric PubMed article ID (PMID), e.g. '39000000'.");
const ncbiDate = z.string().regex(/^\d{4}(?:\/\d{2}(?:\/\d{2})?)?$/).describe("NCBI date in YYYY, YYYY/MM, or YYYY/MM/DD format.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `pubmed_${name}`, title, description, risk, schema };
}

export const pubmedOperations = [
  operation(
    "search_articles",
    "Search PubMed articles",
    "Search the NCBI PubMed biomedical literature database by query string, optional date range, sort order, and pagination, returning matching PMIDs and total count.",
    "read",
    z.object({
      term: z.string().trim().min(1).max(1000).describe("PubMed search query (supports MeSH terms, authors, journals, and Boolean operators)."),
      retmax: z.number().int().min(1).max(100).optional().describe("Maximum number of PMIDs to return (1–100, default 20)."),
      retstart: z.number().int().min(0).max(10000).optional().describe("Zero-based pagination offset (default 0)."),
      sort: z.enum(["relevance", "pub_date", "Author", "JournalName"]).optional().describe("Sort order for results (default relevance)."),
      mindate: ncbiDate.optional().describe("Minimum publication date filter (YYYY, YYYY/MM, or YYYY/MM/DD)."),
      maxdate: ncbiDate.optional().describe("Maximum publication date filter (YYYY, YYYY/MM, or YYYY/MM/DD)."),
    }).strict(),
  ),
  operation(
    "get_article_summaries",
    "Get PubMed article summaries",
    "Fetch structured bibliographic metadata (title, authors, journal, publication date, DOI, PMC ID, and PubMed URL) for 1 to 50 PMIDs.",
    "read",
    z.object({
      pmids: z.array(pmid).min(1).max(50).describe("Array of 1–50 numeric PubMed IDs (PMIDs)."),
    }).strict(),
  ),
  operation(
    "get_article_abstract",
    "Get PubMed article abstract",
    "Fetch the full abstract text, title, authors, journal, publication date, MeSH terms, DOI, and PMC ID for a single PubMed article by PMID.",
    "read",
    z.object({
      pmid,
    }).strict(),
  ),
  operation(
    "find_related_articles",
    "Find related or citing PubMed articles",
    "Discover similar articles, citing PMC articles, references, or related reviews for a given PMID using NCBI ELink.",
    "read",
    z.object({
      pmid,
      linkname: z.enum([
        "pubmed_pubmed",
        "pubmed_pubmed_citedin",
        "pubmed_pubmed_refs",
        "pubmed_pubmed_reviews",
      ]).optional().describe("Relationship type (default 'pubmed_pubmed' for similar articles)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum related PMIDs to return (1–50, default 20)."),
    }).strict(),
  ),
  operation(
    "get_database_info",
    "Get PubMed database info",
    "Return PubMed database metadata including total record count, last update timestamp, build ID, and searchable field definitions.",
    "read",
    z.object({}).strict(),
  ),
];

export const PUBMED_TOOLS = pubmedOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function pubmedRisk(name: string): "read" | "write" | "destructive" {
  return pubmedOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(PUBMED_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, pubmedRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: pubmedRisk(tool.name),
}]));

export function isCurrentPubmedCatalogEntry(entry: {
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

export function isPubmedConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "pubmed"
    && (methodKey === PUBMED_PUBLIC_METHOD || methodKey === PUBMED_API_KEY_METHOD)
    && (connection.config.url === PUBMED_API_URL || connection.config.url === `${PUBMED_API_URL}/`);
}
