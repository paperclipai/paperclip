import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DATAFORSEO_API_URL = "https://api.dataforseo.com";
export const DATAFORSEO_METHOD = "api-key";

const languageCodeSchema = z.string().trim().regex(/^[a-z]{2}(?:-[A-Za-z]{2,4})?$/);
const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9]{1,59}(?:-[a-z0-9]+)*)$/);

export interface DataForSeoOperation {
  name: string;
  description: string;
  risk: "read";
  schema: z.ZodTypeAny;
  inputSchema: Record<string, unknown>;
}

export const dataForSeoOperations: DataForSeoOperation[] = [
  {
    name: "dataforseo_get_account_info",
    description: "Check DataForSEO account balance, timezone, and daily spending limit at zero credit cost.",
    risk: "read",
    schema: z.object({}).strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "dataforseo_google_serp_live",
    description: "Fetch live Google organic search engine results (SERP) for a keyword, location, language, and device.",
    risk: "read",
    schema: z
      .object({
        keyword: z.string().trim().min(1).max(700),
        locationCode: z.number().int().min(1).max(9999999).optional(),
        languageCode: languageCodeSchema.optional(),
        device: z.enum(["desktop", "mobile"]).optional(),
        depth: z.number().int().min(1).max(100).optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["keyword"],
      properties: {
        keyword: { type: "string", minLength: 1, maxLength: 700, description: "Search query keyword." },
        locationCode: { type: "integer", minimum: 1, maximum: 9999999, description: "DataForSEO numeric location code (default 2840 for United States)." },
        languageCode: { type: "string", description: "Two-letter language code (default 'en')." },
        device: { type: "string", enum: ["desktop", "mobile"], description: "Device type (default 'desktop')." },
        depth: { type: "integer", minimum: 1, maximum: 100, description: "Maximum number of SERP results to fetch (default 10)." },
      },
    },
  },
  {
    name: "dataforseo_google_ads_search_volume",
    description: "Look up Google Ads monthly search volume, competition, and CPC metrics for up to 50 keywords.",
    risk: "read",
    schema: z
      .object({
        keywords: z.array(z.string().trim().min(1).max(200)).min(1).max(50),
        locationCode: z.number().int().min(1).max(9999999).optional(),
        languageCode: languageCodeSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["keywords"],
      properties: {
        keywords: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string", minLength: 1, maxLength: 200 },
          description: "List of 1 to 50 keywords to check search volume for.",
        },
        locationCode: { type: "integer", minimum: 1, maximum: 9999999, description: "Numeric location code (default 2840 for United States)." },
        languageCode: { type: "string", description: "Two-letter language code (default 'en')." },
      },
    },
  },
  {
    name: "dataforseo_domain_technologies",
    description: "Inspect the technology stack, CMS, analytics, and infrastructure detected on a domain name.",
    risk: "read",
    schema: z
      .object({
        target: domainSchema,
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["target"],
      properties: {
        target: { type: "string", description: "Domain name to analyze (e.g. 'example.com')." },
      },
    },
  },
];

export const DATAFORSEO_TOOLS = dataForSeoOperations.map((operation) => ({
  name: operation.name,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

const riskByName = new Map(dataForSeoOperations.map((operation) => [operation.name, operation.risk]));
const expectedByName = new Map(
  DATAFORSEO_TOOLS.map((tool) => {
    const risk = riskByName.get(tool.name) ?? "destructive";
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      },
    ];
  }),
);

export function dataForSeoRisk(name: string): "read" | "write" | "destructive" {
  return riskByName.get(name) ?? "destructive";
}

export function isCurrentDataForSeoCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string;
  riskLevel: string;
}): boolean {
  const expected = expectedByName.get(entry.toolName);
  return Boolean(
    expected &&
      expected.versionHash === entry.versionHash &&
      expected.schemaHash === entry.schemaHash &&
      expected.riskLevel === entry.riskLevel,
  );
}

export function isDataForSeoConnection(connection: { transport: string; config?: unknown }): boolean {
  if (connection.transport !== "rest_api") return false;
  if (!connection.config || typeof connection.config !== "object" || Array.isArray(connection.config)) return false;
  const config = connection.config as Record<string, unknown>;
  if (config.sourceTemplateKey !== "dataforseo" || config.connectionMethodKey !== DATAFORSEO_METHOD) return false;
  if (typeof config.url !== "string") return false;
  try {
    const parsed = new URL(config.url);
    return parsed.origin === DATAFORSEO_API_URL && (parsed.pathname === "/" || parsed.pathname === "");
  } catch {
    return false;
  }
}
