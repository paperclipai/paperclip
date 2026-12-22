import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const OLOSTEP_API_URL = "https://api.olostep.com/v1";
export const OLOSTEP_METHOD = "rest-api-key";

const httpUrl = z.string().trim().min(8).max(2048).refine(
  (raw) => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  },
  "Must be a valid http:// or https:// URL.",
);

const safeId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/, "Must be a valid Olostep identifier.");
const formatEnum = z.enum(["markdown", "html", "text", "json"]);

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `olostep_${name}`, title, description, risk, schema };
}

export const olostepOperations = [
  operation(
    "scrape_url",
    "Scrape web page with Olostep",
    "Extract clean Markdown, text, HTML, or JSON content from a public HTTP(S) URL via Olostep.",
    "read",
    z.object({
      url: httpUrl.describe("Public http:// or https:// URL to scrape."),
      formats: z.array(formatEnum).min(1).max(4).optional().describe("Output formats to request (default: [\"markdown\"])."),
      country: z.string().trim().min(2).max(8).optional().describe("Optional ISO country code for geo-routed scraping (e.g. US)."),
      waitBeforeScraping: z.number().int().min(0).max(10000).optional().describe("Optional milliseconds to wait for dynamic JS rendering (0-10000)."),
    }).strict(),
  ),
  operation(
    "get_scrape",
    "Get Olostep scrape by ID",
    "Retrieve metadata and content for a previously completed Olostep scrape job by its ID.",
    "read",
    z.object({
      scrapeId: safeId.describe("Olostep scrape ID (e.g. scrape_...)."),
    }).strict(),
  ),
  operation(
    "retrieve_content",
    "Retrieve stored Olostep content",
    "Retrieve stored Markdown, text, HTML, or JSON content using an Olostep retrieve_id.",
    "read",
    z.object({
      retrieveId: safeId.describe("Olostep retrieve_id returned by a scrape, crawl page, or batch item."),
      formats: z.array(formatEnum).min(1).max(4).optional().describe("Optional subset of formats to retrieve."),
    }).strict(),
  ),
  operation(
    "map_website",
    "Map website URLs with Olostep",
    "Discover and list accessible URLs on a website or domain via Olostep Maps.",
    "read",
    z.object({
      url: httpUrl.describe("Public http:// or https:// website URL to map."),
      searchQuery: z.string().trim().min(1).max(500).optional().describe("Optional relevance query to rank discovered URLs."),
      topN: z.number().int().min(1).max(5000).optional().describe("Optional maximum number of URLs to return (1-5000)."),
      includeSubdomain: z.boolean().optional().describe("Optional flag to include subdomain URLs."),
    }).strict(),
  ),
  operation(
    "get_crawl",
    "Get Olostep crawl status",
    "Return status, page count, and metadata for an asynchronous Olostep crawl job.",
    "read",
    z.object({
      crawlId: safeId.describe("Olostep crawl job ID."),
    }).strict(),
  ),
  operation(
    "list_crawl_pages",
    "List Olostep crawl pages",
    "List pages discovered by an Olostep crawl job with cursor-based pagination.",
    "read",
    z.object({
      crawlId: safeId.describe("Olostep crawl job ID."),
      limit: z.number().int().min(1).max(100).optional().describe("Optional page size (default 25, max 100)."),
      cursor: z.string().trim().min(1).max(512).optional().describe("Optional pagination cursor from a previous response."),
    }).strict(),
  ),
  operation(
    "start_crawl",
    "Start Olostep website crawl",
    "Start an asynchronous multi-page Olostep crawl job from a starting URL.",
    "write",
    z.object({
      startUrl: httpUrl.describe("Public http:// or https:// starting URL to crawl."),
      maxPages: z.number().int().min(1).max(500).optional().describe("Maximum number of pages to crawl (1-500)."),
      maxDepth: z.number().int().min(0).max(5).optional().describe("Optional maximum link depth (0-5)."),
      includeUrls: z.array(z.string().trim().min(1).max(500)).max(50).optional().describe("Optional URL glob patterns to include."),
      excludeUrls: z.array(z.string().trim().min(1).max(500)).max(50).optional().describe("Optional URL glob patterns to exclude."),
    }).strict(),
  ),
];

export const OLOSTEP_TOOLS = olostepOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function olostepRisk(name: string): "read" | "write" | "destructive" {
  return olostepOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(OLOSTEP_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, olostepRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: olostepRisk(tool.name),
}]));

export function isCurrentOlostepCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isOlostepConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "olostep"
    && connection.config.connectionMethodKey === OLOSTEP_METHOD
    && (connection.config.url === OLOSTEP_API_URL || connection.config.url === `${OLOSTEP_API_URL}/`);
}
