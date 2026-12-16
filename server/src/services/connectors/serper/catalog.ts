import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SERPER_API_URL = "https://google.serper.dev";
export const SERPER_METHOD = "rest-api-key";

const queryText = z.string().trim().min(1).max(512);
const countryCode = z.string().regex(/^[a-z]{2}$/, "Two-letter lowercase ISO country code (e.g. 'us').").optional();
const languageCode = z.string().regex(/^[a-z]{2}(?:-[a-zA-Z]{2})?$/, "Language code (e.g. 'en' or 'zh-cn').").optional();
const locationText = z.string().trim().min(1).max(200).optional();
const numResults = z.number().int().min(1).max(100).optional();
const pageNumber = z.number().int().min(1).max(10).optional();
const timeRange = z.enum(["qdr:h", "qdr:d", "qdr:w", "qdr:m", "qdr:y"]).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `serper_${name}`, title, description, risk, schema };
}

export const serperOperations = [
  operation(
    "get_account",
    "Get Serper account balance",
    "Return the connected Serper account's remaining query credit balance and per-second rate limit (consumes 0 credits).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "search",
    "Search Google Web",
    "Run a Google Web search via Serper and return organic results, answer box, knowledge graph, people also ask, and related searches.",
    "read",
    z.object({
      q: queryText.describe("Search query string."),
      gl: countryCode.describe("Two-letter lowercase country code (e.g. 'us', 'gb')."),
      hl: languageCode.describe("Interface language code (e.g. 'en')."),
      location: locationText.describe("Geographic location string (e.g. 'Austin, Texas, United States')."),
      num: numResults.describe("Number of results to return (1–100, default 10)."),
      page: pageNumber.describe("Result page number (1–10)."),
      tbs: timeRange.describe("Time range filter: qdr:h (hour), qdr:d (day), qdr:w (week), qdr:m (month), qdr:y (year)."),
      autocorrect: z.boolean().optional().describe("Whether Google should autocorrect the query (default true)."),
    }).strict(),
  ),
  operation(
    "news",
    "Search Google News",
    "Run a Google News search via Serper and return matching news articles with title, link, snippet, source, and date.",
    "read",
    z.object({
      q: queryText.describe("News search query."),
      gl: countryCode.describe("Two-letter lowercase country code (e.g. 'us')."),
      hl: languageCode.describe("Interface language code (e.g. 'en')."),
      location: locationText.describe("Geographic location string."),
      num: numResults.describe("Number of news results to return (1–100)."),
      page: pageNumber.describe("Result page number (1–10)."),
      tbs: timeRange.describe("Time range filter (qdr:h, qdr:d, qdr:w, qdr:m, qdr:y)."),
    }).strict(),
  ),
  operation(
    "images",
    "Search Google Images",
    "Run a Google Images search via Serper and return matching image URLs, thumbnails, sources, and dimensions.",
    "read",
    z.object({
      q: queryText.describe("Image search query."),
      gl: countryCode.describe("Two-letter lowercase country code (e.g. 'us')."),
      hl: languageCode.describe("Interface language code (e.g. 'en')."),
      location: locationText.describe("Geographic location string."),
      num: numResults.describe("Number of image results to return (1–100)."),
      page: pageNumber.describe("Result page number (1–10)."),
      tbs: timeRange.describe("Time range filter (qdr:h, qdr:d, qdr:w, qdr:m, qdr:y)."),
    }).strict(),
  ),
  operation(
    "places",
    "Search Google Places",
    "Run a Google Places local business search via Serper and return addresses, ratings, phone numbers, categories, and websites.",
    "read",
    z.object({
      q: queryText.describe("Local place or business search query."),
      gl: countryCode.describe("Two-letter lowercase country code (e.g. 'us')."),
      hl: languageCode.describe("Interface language code (e.g. 'en')."),
      location: locationText.describe("Geographic location string."),
      num: numResults.describe("Number of place results to return (1–100)."),
      page: pageNumber.describe("Result page number (1–10)."),
    }).strict(),
  ),
  operation(
    "scholar",
    "Search Google Scholar",
    "Run a Google Scholar academic search via Serper and return papers, citations, publication info, and PDF/article links.",
    "read",
    z.object({
      q: queryText.describe("Academic search query."),
      gl: countryCode.describe("Two-letter lowercase country code (e.g. 'us')."),
      hl: languageCode.describe("Interface language code (e.g. 'en')."),
      num: numResults.describe("Number of scholar results to return (1–100)."),
      page: pageNumber.describe("Result page number (1–10)."),
    }).strict(),
  ),
  operation(
    "shopping",
    "Search Google Shopping",
    "Run a Google Shopping product search via Serper and return product titles, prices, merchants, ratings, and links.",
    "read",
    z.object({
      q: queryText.describe("Product search query."),
      gl: countryCode.describe("Two-letter lowercase country code (e.g. 'us')."),
      hl: languageCode.describe("Interface language code (e.g. 'en')."),
      location: locationText.describe("Geographic location string."),
      num: numResults.describe("Number of product results to return (1–100)."),
      page: pageNumber.describe("Result page number (1–10)."),
    }).strict(),
  ),
];

export const SERPER_TOOLS = serperOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function serperRisk(name: string): "read" | "write" | "destructive" {
  return serperOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(SERPER_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, serperRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: serperRisk(tool.name),
}]));

export function isCurrentSerperCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isSerperConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "serper"
    && connection.config.connectionMethodKey === SERPER_METHOD
    && (connection.config.url === SERPER_API_URL || connection.config.url === `${SERPER_API_URL}/`);
}
