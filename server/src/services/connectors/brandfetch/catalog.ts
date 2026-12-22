import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BRANDFETCH_API_URL = "https://api.brandfetch.io";
export const BRANDFETCH_METHOD = "rest-api-key";

const domainSchema = z
  .string()
  .trim()
  .min(3)
  .max(253)
  .regex(
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/,
    "Domain must be a valid hostname (e.g. nike.com)",
  );

const tickerSchema = z
  .string()
  .trim()
  .min(1)
  .max(12)
  .regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,11}$/, "Ticker must start with an alphanumeric character and be 1 to 12 characters")
  .refine((v) => v !== "." && v !== ".." && !v.includes(".."), "Ticker cannot contain path traversal segments");

const searchQuerySchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .refine((v) => !/[/?#\\]/.test(v) && !v.includes(".."), "Search query cannot contain path or query characters");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `brandfetch_${name}`, title, description, risk, schema };
}

export const brandfetchOperations = [
  operation(
    "search_brands",
    "Search Brandfetch brands",
    "Search brands by company name or keyword to find matching domains, brand IDs, verification status, and icon URLs.",
    "read",
    z.object({
      query: searchQuerySchema.describe("Brand or company name to search (e.g. stripe, notion, nike)."),
      limit: z.number().int().min(1).max(25).optional().describe("Maximum matching brands to return (1-25, default 10)."),
    }).strict(),
  ),
  operation(
    "get_brand_by_domain",
    "Get Brandfetch brand by domain",
    "Retrieve full brand identity profile (logos, colors, fonts, social links, description, and company metadata) by domain.",
    "read",
    z.object({
      domain: domainSchema.describe("Primary brand domain (e.g. nike.com, stripe.com)."),
    }).strict(),
  ),
  operation(
    "get_brand_by_ticker",
    "Get Brandfetch brand by ticker",
    "Retrieve full brand identity profile (logos, colors, fonts, links, and company metadata) by stock ticker symbol.",
    "read",
    z.object({
      ticker: tickerSchema.describe("Public stock ticker symbol (e.g. AAPL, MSFT, NKE)."),
    }).strict(),
  ),
  operation(
    "get_brand_assets",
    "Get Brandfetch logos, colors, and fonts",
    "Extract structured logos, color palette, and typography for a brand domain with optional theme or logo-type filtering.",
    "read",
    z.object({
      domain: domainSchema.describe("Primary brand domain (e.g. nike.com)."),
      theme: z.enum(["light", "dark"]).optional().describe("Optional logo theme filter (light or dark)."),
      logoType: z.enum(["logo", "symbol", "icon", "other"]).optional().describe("Optional logo type filter."),
    }).strict(),
  ),
] as const;

export type BrandfetchOperation = (typeof brandfetchOperations)[number];
export type BrandfetchToolName = BrandfetchOperation["name"];

const operationByName = new Map<string, BrandfetchOperation>(
  brandfetchOperations.map((op) => [op.name, op]),
);

export function brandfetchOperation(name: string): BrandfetchOperation | undefined {
  return operationByName.get(name);
}

export function brandfetchRisk(name: string): "read" | "write" | "destructive" {
  return operationByName.get(name)?.risk ?? "write";
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return rest;
}

export const BRANDFETCH_TOOLS = brandfetchOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const catalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: string }>(
  BRANDFETCH_TOOLS.map((tool) => {
    const riskLevel = brandfetchRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isCurrentBrandfetchCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = catalogHashes.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
