import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const EXCHANGERATE_API_URL = "https://v6.exchangerate-api.com";
export const EXCHANGERATE_METHOD = "api-key";

const currencyCodeSchema = z.string().trim().regex(
  /^[A-Za-z]{3}$/,
  "Currency code must be a 3-letter ISO 4217 code (e.g. USD, EUR, JPY).",
);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `exchangerate_${key}`, title, description, risk, schema };
}

export const exchangerateOperations = [
  operation(
    "get_latest_rates",
    "Get latest exchange rates",
    "Retrieve the latest FX conversion rates for a 3-letter ISO 4217 base currency, optionally filtered to specific target currency codes.",
    "read",
    z.object({
      baseCode: currencyCodeSchema.describe("3-letter ISO 4217 base currency code (e.g. USD)."),
      symbols: z.array(currencyCodeSchema).min(1).max(50).optional().describe("Optional list of 3-letter target currency codes to include."),
    }).strict(),
  ),
  operation(
    "convert_pair",
    "Convert currency pair",
    "Get the live exchange rate between two 3-letter ISO 4217 currencies and optionally convert a specific amount.",
    "read",
    z.object({
      baseCode: currencyCodeSchema.describe("3-letter ISO 4217 source currency code (e.g. USD)."),
      targetCode: currencyCodeSchema.describe("3-letter ISO 4217 target currency code (e.g. EUR)."),
      amount: z.number().finite().positive().max(1_000_000_000_000).optional().describe("Optional positive amount to convert."),
    }).strict(),
  ),
  operation(
    "list_supported_codes",
    "List supported currency codes",
    "List all ISO 4217 currency codes and display names supported by ExchangeRate-API.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_quota",
    "Get ExchangeRate-API quota",
    "Check the current ExchangeRate-API plan quota, remaining monthly requests, and quota refresh day.",
    "read",
    z.object({}).strict(),
  ),
];

export const EXCHANGERATE_TOOLS = exchangerateOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function exchangerateRisk(name: string): "read" | "write" | "destructive" {
  return exchangerateOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(EXCHANGERATE_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, exchangerateRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: exchangerateRisk(tool.name),
}]));

export function isCurrentExchangerateCatalogEntry(entry: {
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

export function isExchangerateConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "exchangerate-api"
    && connection.config.connectionMethodKey === EXCHANGERATE_METHOD
    && (connection.config.url === EXCHANGERATE_API_URL || connection.config.url === `${EXCHANGERATE_API_URL}/`);
}
