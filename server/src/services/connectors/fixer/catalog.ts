import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FIXER_DEFAULT_URL = "https://data.fixer.io/api";
export const FIXER_METHOD = "rest-api-key";

const currencyCodeSchema = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Currency code must be a 3-letter ISO-4217 code (e.g. USD, EUR, GBP).");

function isValidHistoricalDate(raw: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return false;
  const [year, month, day] = raw.split("-").map(Number);
  if (year < 1999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return false;
  }
  return dt.getTime() <= Date.now() + 24 * 60 * 60 * 1000;
}

const historicalDateSchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format.")
  .refine(isValidHistoricalDate, "Date must be a valid calendar date on or after 1999-01-01 and not in the future.");

function operation(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
) {
  return { name: `fixer_${name}`, title, description, risk: "read" as const, schema };
}

export const fixerOperations = [
  operation(
    "list_symbols",
    "List supported currencies",
    "List supported ISO-4217 currency codes and full names from Fixer with offset pagination and optional search filtering.",
    z.object({
      search: z.string().trim().min(1).max(64).optional().describe("Optional case-insensitive filter on currency code or name."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum symbols to return (1-200, default 50)."),
    }).strict(),
  ),
  operation(
    "get_latest_rates",
    "Get latest FX rates",
    "Retrieve latest foreign exchange rates from Fixer with optional base currency (paid plans) and target currency symbols.",
    z.object({
      base: currencyCodeSchema.optional().describe("Optional 3-letter base currency code (EUR default on Free plan)."),
      symbols: z.array(currencyCodeSchema).min(1).max(50).optional().describe("Optional list of 3-letter target currency codes."),
    }).strict(),
  ),
  operation(
    "get_historical_rates",
    "Get historical FX rates",
    "Retrieve historical end-of-day foreign exchange rates for a specific calendar date (YYYY-MM-DD) from Fixer.",
    z.object({
      date: historicalDateSchema.describe("Historical date in YYYY-MM-DD format (1999-01-01 or later)."),
      base: currencyCodeSchema.optional().describe("Optional 3-letter base currency code (EUR default on Free plan)."),
      symbols: z.array(currencyCodeSchema).min(1).max(50).optional().describe("Optional list of 3-letter target currency codes."),
    }).strict(),
  ),
  operation(
    "convert_currency",
    "Convert currency amount",
    "Convert an amount between two currencies using Fixer live or historical rates with cross-rate calculation across all plans.",
    z.object({
      from: currencyCodeSchema.describe("3-letter source currency code (e.g. USD)."),
      to: currencyCodeSchema.describe("3-letter destination currency code (e.g. EUR)."),
      amount: z.number().finite().positive().max(1e12).describe("Positive numeric amount to convert."),
      date: historicalDateSchema.optional().describe("Optional historical date (YYYY-MM-DD); omit for latest rates."),
    }).strict(),
  ),
] as const;

const operationMap = new Map<string, (typeof fixerOperations)[number]>(
  fixerOperations.map((op) => [op.name, op]),
);

const toInputSchema = (schema: z.ZodType) => {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return jsonSchema;
};

export const FIXER_TOOLS = fixerOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toInputSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const currentDescriptors = new Map(
  FIXER_TOOLS.map((tool) => {
    const risk = operationMap.get(tool.name)?.risk ?? "read";
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export const fixerRisk = (name: string) => operationMap.get(name)?.risk ?? "write";

export function isCurrentFixerCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentDescriptors.get(entry.toolName);
  return Boolean(
    current
    && entry.versionHash === current.versionHash
    && entry.schemaHash === current.schemaHash
    && entry.riskLevel === current.risk,
  );
}

export function isFixerConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "fixer"
    && connection.config.connectionMethodKey === FIXER_METHOD
    && (connection.config.url === FIXER_DEFAULT_URL || connection.config.url === `${FIXER_DEFAULT_URL}/`);
}
