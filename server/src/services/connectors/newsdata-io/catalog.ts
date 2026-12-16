import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NEWSDATA_API_URL = "https://newsdata.io";
export const NEWSDATA_METHOD = "api-key";

const querySchema = z.string().trim().min(1).max(300);
const csvCodeSchema = z.string().trim().regex(/^[a-z0-9,_-]{2,80}$/i, "Provide a comma-separated list of codes.");
const domainCsvSchema = z.string().trim().regex(/^[a-z0-9.-]+(?:,[a-z0-9.-]+)*$/i, "Provide comma-separated domain names.");
const symbolCsvSchema = z.string().trim().regex(/^[A-Za-z0-9._-]+(?:,[A-Za-z0-9._-]+)*$/, "Provide comma-separated ticker or coin symbols.");
const pageTokenSchema = z.string().trim().min(1).max(200);
const sizeSchema = z.number().int().min(1).max(10).optional().describe("Articles per page (default 10, max 10 on free plans).");

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `newsdata_${key}`, title, description, risk, schema };
}

export const newsdataOperations = [
  operation(
    "search_latest",
    "Search latest news",
    "Search breaking and latest global news articles from NewsData.io by keyword, title, country, category, language, or domain.",
    "read",
    z.object({
      query: querySchema.optional().describe("Keyword or boolean search query."),
      queryInTitle: querySchema.optional().describe("Search keywords strictly in article headlines."),
      country: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO country codes (e.g. us,gb)."),
      category: csvCodeSchema.optional().describe("Comma-separated categories (e.g. technology,business,world)."),
      language: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO language codes (e.g. en,es)."),
      domain: domainCsvSchema.optional().describe("Comma-separated source domains (e.g. bbc.co.uk,techcrunch.com)."),
      size: sizeSchema,
      page: pageTokenSchema.optional().describe("Next-page token from a previous NewsData.io response."),
    }).strict(),
  ),
  operation(
    "search_crypto",
    "Search crypto news",
    "Search cryptocurrency and blockchain news articles from NewsData.io by keyword, coin symbol, or language.",
    "read",
    z.object({
      query: querySchema.optional().describe("Keyword search query."),
      coin: symbolCsvSchema.optional().describe("Comma-separated coin symbols (e.g. btc,eth)."),
      language: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO language codes (e.g. en)."),
      size: sizeSchema,
      page: pageTokenSchema.optional().describe("Next-page token from a previous NewsData.io response."),
    }).strict(),
  ),
  operation(
    "search_market",
    "Search financial and market news",
    "Search stock market, company, and financial news articles from NewsData.io by keyword, ticker symbol, organization, country, or language.",
    "read",
    z.object({
      query: querySchema.optional().describe("Keyword search query."),
      symbol: symbolCsvSchema.optional().describe("Comma-separated stock ticker symbols (e.g. AAPL,MSFT)."),
      organization: querySchema.optional().describe("Company or organization name filter."),
      country: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO country codes."),
      language: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO language codes."),
      size: sizeSchema,
      page: pageTokenSchema.optional().describe("Next-page token from a previous NewsData.io response."),
    }).strict(),
  ),
  operation(
    "list_sources",
    "List NewsData.io news sources",
    "List available news publishers and sources from NewsData.io filtered by country, category, language, or priority tier.",
    "read",
    z.object({
      country: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO country codes."),
      category: csvCodeSchema.optional().describe("Comma-separated categories."),
      language: csvCodeSchema.optional().describe("Comma-separated 2-letter ISO language codes."),
      priorityDomain: z.enum(["top", "medium", "low"]).optional().describe("Filter sources by domain priority tier."),
    }).strict(),
  ),
];

export const NEWSDATA_TOOLS = newsdataOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function newsdataRisk(name: string): "read" | "write" | "destructive" {
  return newsdataOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(NEWSDATA_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, newsdataRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: newsdataRisk(tool.name),
}]));

export function isCurrentNewsdataCatalogEntry(entry: {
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

export function isNewsdataConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "newsdata-io"
    && connection.config.connectionMethodKey === NEWSDATA_METHOD
    && (connection.config.url === NEWSDATA_API_URL || connection.config.url === `${NEWSDATA_API_URL}/`);
}
