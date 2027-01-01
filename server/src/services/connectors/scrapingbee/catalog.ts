import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SCRAPINGBEE_API_URL = "https://app.scrapingbee.com/api/v1";
export const SCRAPINGBEE_METHOD = "rest-api-key";

const httpUrl = z.string().trim().url().max(2048).refine(
  (u) => u.startsWith("http://") || u.startsWith("https://"),
  "Target URL must use http:// or https://.",
);
const countryCode = z.string().regex(/^[a-z]{2}$/, "Two-letter lowercase ISO country code (e.g. 'us').").optional();
const languageCode = z.string().regex(/^[a-z]{2}(?:-[a-zA-Z]{2})?$/, "Language code (e.g. 'en').").optional();

const extractRuleValue = z.union([
  z.string().trim().min(1).max(500),
  z.object({
    selector: z.string().trim().min(1).max(500),
    type: z.enum(["item", "list"]).optional(),
    output: z.string().trim().min(1).max(64).optional(),
  }).strict(),
]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `scrapingbee_${name}`, title, description, risk, schema };
}

export const scrapingbeeOperations = [
  operation(
    "get_usage",
    "Get ScrapingBee account usage",
    "Return the connected ScrapingBee account's credit limit, used credits, concurrency limits, and renewal date (consumes 0 credits).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "scrape_url",
    "Scrape web page",
    "Fetch and extract content from a public web page via ScrapingBee as markdown, plain text, or HTML (defaults to renderJs=false, 1 credit).",
    "read",
    z.object({
      url: httpUrl.describe("Public http:// or https:// URL to scrape."),
      format: z.enum(["markdown", "text", "html"]).optional().describe("Output format (default: 'markdown')."),
      renderJs: z.boolean().optional().describe("Execute JavaScript in a headless browser (default false; true consumes 5 credits)."),
      premiumProxy: z.boolean().optional().describe("Use residential/premium proxy (default false; consumes additional credits)."),
      countryCode: countryCode.describe("Two-letter lowercase proxy country code (e.g. 'us', 'gb')."),
      blockResources: z.boolean().optional().describe("Block images and CSS to speed up JS rendering (default true)."),
    }).strict(),
  ),
  operation(
    "extract_url",
    "Extract structured fields from web page",
    "Fetch a public web page and extract structured data using ScrapingBee CSS/XPath extract_rules.",
    "read",
    z.object({
      url: httpUrl.describe("Public http:// or https:// URL to extract data from."),
      extractRules: z.record(z.string().min(1).max(64), extractRuleValue).refine(
        (rules) => Object.keys(rules).length > 0 && Object.keys(rules).length <= 30,
        "Provide between 1 and 30 extraction rules.",
      ).describe("Map of output field names to CSS/XPath selectors or rule objects."),
      renderJs: z.boolean().optional().describe("Execute JavaScript before extracting (default false)."),
      countryCode: countryCode.describe("Two-letter lowercase proxy country code."),
    }).strict(),
  ),
  operation(
    "google_search",
    "Search Google via ScrapingBee",
    "Run a Google Search SERP query via ScrapingBee and return structured organic results, related questions, and metadata.",
    "read",
    z.object({
      search: z.string().trim().min(1).max(512).describe("Google search query string."),
      searchType: z.enum(["classic", "news", "maps", "light"]).optional().describe("Google search vertical (default: 'classic')."),
      countryCode: countryCode.describe("Two-letter lowercase country code (e.g. 'us')."),
      language: languageCode.describe("Interface language code (e.g. 'en')."),
      nbResults: z.number().int().min(1).max(100).optional().describe("Number of results to return (1–100, default 10)."),
      page: z.number().int().min(1).max(10).optional().describe("Result page number (1–10)."),
    }).strict(),
  ),
];

export const SCRAPINGBEE_TOOLS = scrapingbeeOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function scrapingbeeRisk(name: string): "read" | "write" | "destructive" {
  return scrapingbeeOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(SCRAPINGBEE_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, scrapingbeeRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: scrapingbeeRisk(tool.name),
}]));

export function isCurrentScrapingbeeCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isScrapingbeeConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "scrapingbee"
    && connection.config.connectionMethodKey === SCRAPINGBEE_METHOD
    && (connection.config.url === SCRAPINGBEE_API_URL || connection.config.url === `${SCRAPINGBEE_API_URL}/`);
}
