import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CURRENCYFREAKS_API_URL = "https://api.currencyfreaks.com";
export const CURRENCYFREAKS_METHOD = "rest-api-key";

const currencyCodeSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{2,15}$/, "Currency code must be 2 to 15 alphanumeric characters");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `currencyfreaks_${name}`, title, description, risk, schema };
}

export const currencyfreaksOperations = [
  operation(
    "get_latest_rates",
    "Get latest FX exchange rates",
    "Retrieve latest fiat and crypto exchange rates from CurrencyFreaks (optionally filtered to specific target currency codes).",
    "read",
    z.object({
      base: currencyCodeSchema.optional().describe("Optional base currency code (defaults to USD; non-USD bases require a paid plan)."),
      symbols: z.array(currencyCodeSchema).min(1).max(50).optional().describe("Optional list of target currency codes (e.g. [\"EUR\", \"GBP\", \"JPY\"])."),
    }).strict(),
  ),
  operation(
    "convert_currency",
    "Convert currency amount",
    "Convert an amount between two currencies using live CurrencyFreaks exchange rates (supports cross-rate conversion on all plans).",
    "read",
    z.object({
      from: currencyCodeSchema.describe("Source currency code (e.g. USD, EUR)."),
      to: currencyCodeSchema.describe("Target currency code (e.g. EUR, GBP, JPY)."),
      amount: z.number().finite().positive().max(1e12).describe("Positive amount to convert."),
    }).strict(),
  ),
  operation(
    "list_supported_currencies",
    "List supported currencies",
    "List supported fiat and crypto currencies with country metadata and availability status.",
    "read",
    z.object({
      query: z.string().trim().min(1).max(80).optional().describe("Optional substring filter matching currency code, name, or country."),
      status: z.enum(["AVAILABLE", "DEPRECIATED"]).optional().describe("Optional availability status filter."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum currencies to return (1-100, default 25)."),
      offset: z.number().int().min(0).max(10000).optional().describe("Optional 0-based pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "list_currency_symbols",
    "List currency codes and names",
    "List currency codes and full names supported by CurrencyFreaks.",
    "read",
    z.object({
      query: z.string().trim().min(1).max(80).optional().describe("Optional substring filter matching currency code or name."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum entries to return (1-100, default 25)."),
      offset: z.number().int().min(0).max(10000).optional().describe("Optional 0-based pagination offset (default 0)."),
    }).strict(),
  ),
] as const;

export type CurrencyFreaksOperation = (typeof currencyfreaksOperations)[number];
export type CurrencyFreaksToolName = CurrencyFreaksOperation["name"];

const operationByName = new Map<string, CurrencyFreaksOperation>(
  currencyfreaksOperations.map((op) => [op.name, op]),
);

export function currencyfreaksOperation(name: string): CurrencyFreaksOperation | undefined {
  return operationByName.get(name);
}

export function currencyfreaksRisk(name: string): "read" | "write" | "destructive" {
  return operationByName.get(name)?.risk ?? "write";
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return rest;
}

export const CURRENCYFREAKS_TOOLS = currencyfreaksOperations.map((op) => ({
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
  CURRENCYFREAKS_TOOLS.map((tool) => {
    const riskLevel = currencyfreaksRisk(tool.name);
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

export function isCurrentCurrencyFreaksCatalogEntry(entry: {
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
