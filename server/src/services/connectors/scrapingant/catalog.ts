import { z } from "zod";
import { isIP } from "node:net";
import { isPublicIpAddress } from "../../../lib/ip-address.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SCRAPINGANT_DEFAULT_URL = "https://api.scrapingant.com/v2";
export const SCRAPINGANT_METHOD = "rest-api-key";

export function isAllowedPublicTargetUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const rawHost = parsed.hostname.toLowerCase();
  if (!rawHost) return false;
  const unbracketed = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  const host = unbracketed.replace(/\.+$/, "");
  if (!host) return false;
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".home.arpa")
  ) {
    return false;
  }
  if (isIP(host) !== 0) {
    return isPublicIpAddress(host);
  }
  return host.includes(".");
}

const targetUrlSchema = z
  .string()
  .trim()
  .min(1, "Target URL is required.")
  .max(2_048, "Target URL must be at most 2048 characters.")
  .refine(
    isAllowedPublicTargetUrl,
    "Target URL must be a credential-free public http(s) URL (localhost, internal domains, and private/loopback IP literals are blocked before dispatch).",
  );

const proxyCountrySchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{2}$/, "Proxy country must be a 2-letter ISO-3166 country code (e.g. US, DE, GB).")
  .optional();

function operation(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
) {
  return { name: `scrapingant_${name}`, title, description, risk: "read" as const, schema };
}

export const scrapingantOperations = [
  operation(
    "get_usage",
    "Get ScrapingAnt API credit usage",
    "Check current ScrapingAnt plan name, billing cycle dates, total monthly credits, and remaining credits (zero credit cost).",
    z.object({}).strict(),
  ),
  operation(
    "scrape_markdown",
    "Scrape web page as Markdown",
    "Fetch a public web page through ScrapingAnt and return clean Markdown text.",
    z.object({
      url: targetUrlSchema.describe("Public http(s) URL to scrape."),
      browser: z.boolean().optional().describe("Use headless Chrome rendering (default true; set false for faster static HTTP fetch)."),
      proxyCountry: proxyCountrySchema.describe("Optional 2-letter proxy country code (e.g. US, DE)."),
    }).strict(),
  ),
  operation(
    "scrape_extended",
    "Scrape web page (extended metadata & HTML)",
    "Fetch a public web page through ScrapingAnt and return HTTP status code, extracted text, and bounded HTML.",
    z.object({
      url: targetUrlSchema.describe("Public http(s) URL to scrape."),
      browser: z.boolean().optional().describe("Use headless Chrome rendering (default true)."),
      proxyCountry: proxyCountrySchema.describe("Optional 2-letter proxy country code."),
      maxHtmlChars: z.number().int().min(500).max(100_000).optional().describe("Maximum HTML characters to return (500-100000, default 20000)."),
    }).strict(),
  ),
  operation(
    "extract_data",
    "Extract structured properties from web page",
    "Extract named structured fields from a public web page using ScrapingAnt AI extraction.",
    z.object({
      url: targetUrlSchema.describe("Public http(s) URL to extract data from."),
      extractProperties: z.array(z.string().trim().min(1).max(100)).min(1).max(20).describe("List of 1 to 20 property names to extract."),
      browser: z.boolean().optional().describe("Use headless Chrome rendering (default true)."),
      proxyCountry: proxyCountrySchema.describe("Optional 2-letter proxy country code."),
    }).strict(),
  ),
] as const;

export type ScrapingAntOperationName = (typeof scrapingantOperations)[number]["name"];

export const scrapingantOperationByName = new Map<string, (typeof scrapingantOperations)[number]>(
  scrapingantOperations.map((op) => [op.name, op]),
);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const SCRAPINGANT_TOOLS = scrapingantOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

export function scrapingantRisk(name: string): "read" {
  if (!scrapingantOperationByName.has(name)) {
    throw new Error(`Unknown ScrapingAnt tool: ${name}`);
  }
  return "read";
}

const HASHES = new Map(
  SCRAPINGANT_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, "read"),
      schemaHash: stableHash(tool.inputSchema),
    },
  ]),
);

export function isCurrentScrapingAntCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.riskLevel === "read" &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash
  );
}
