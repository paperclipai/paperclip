import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const COINGECKO_API_URL = "https://api.coingecko.com/api/v3";
export const COINGECKO_METHODS = new Set(["rest-public", "rest-api-key"]);

const coinId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,127}$/)
  .describe("CoinGecko lowercase coin ID (e.g. 'bitcoin', 'ethereum', 'solana').");

const currencyCode = z
  .string()
  .regex(/^[a-z0-9]{2,16}$/)
  .describe("Lowercase target currency code (e.g. 'usd', 'eur', 'btc').");

const categoryId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,127}$/)
  .describe("Optional CoinGecko category slug (e.g. 'layer-1', 'decentralized-finance-defi').");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `coingecko_${name}`, title, description, risk, schema };
}

export const coingeckoOperations = [
  operation(
    "ping",
    "Ping CoinGecko API",
    "Verify that the CoinGecko v3 API is reachable and healthy.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_simple_price",
    "Get simple coin prices",
    "Fetch current spot prices (and optional market cap, 24h volume, and 24h change) for one or more CoinGecko coin IDs.",
    "read",
    z
      .object({
        ids: z.array(coinId).min(1).max(50).describe("CoinGecko coin IDs (1–50, e.g. ['bitcoin', 'ethereum'])."),
        vsCurrencies: z
          .array(currencyCode)
          .min(1)
          .max(10)
          .default(["usd"])
          .describe("Target currencies (1–10, default ['usd'])."),
        includeMarketCap: z.boolean().optional().describe("Include market cap for each coin."),
        include24hrVol: z.boolean().optional().describe("Include 24h trading volume."),
        include24hrChange: z.boolean().optional().describe("Include 24h percentage price change."),
      })
      .strict(),
  ),
  operation(
    "search",
    "Search CoinGecko",
    "Search CoinGecko for coins, exchanges, categories, and NFTs by name or ticker symbol.",
    "read",
    z
      .object({
        query: z.string().trim().min(1).max(120).describe("Search term (coin name, symbol, or keyword)."),
      })
      .strict(),
  ),
  operation(
    "get_coin_markets",
    "List coin market data",
    "Fetch ranked cryptocurrency market data (price, market cap, volume, 24h change) in a target currency.",
    "read",
    z
      .object({
        vsCurrency: currencyCode.default("usd").describe("Target currency (default 'usd')."),
        ids: z.array(coinId).min(1).max(50).optional().describe("Optional list of coin IDs to filter by."),
        category: categoryId.optional(),
        order: z
          .enum(["market_cap_desc", "market_cap_asc", "volume_desc", "volume_asc", "id_asc", "id_desc"])
          .optional()
          .describe("Sort order (default 'market_cap_desc')."),
        perPage: z.number().int().min(1).max(100).optional().describe("Results per page (1–100, default 20)."),
        page: z.number().int().min(1).max(500).optional().describe("Page number (default 1)."),
      })
      .strict(),
  ),
  operation(
    "get_coin",
    "Get coin details",
    "Fetch detailed metadata, links, and current market stats for a single coin by its CoinGecko ID.",
    "read",
    z
      .object({
        id: coinId,
        localization: z.boolean().optional().describe("Include localized names (default false)."),
        tickers: z.boolean().optional().describe("Include exchange tickers (default false)."),
        marketData: z.boolean().optional().describe("Include current market data (default true)."),
        communityData: z.boolean().optional().describe("Include community stats (default false)."),
        developerData: z.boolean().optional().describe("Include developer stats (default false)."),
      })
      .strict(),
  ),
  operation(
    "get_trending",
    "Get trending coins",
    "Fetch the top trending coins, NFTs, and categories searched on CoinGecko in the last 24 hours.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_global",
    "Get global crypto market stats",
    "Fetch global cryptocurrency market statistics including active coins, markets, total market cap, and dominance.",
    "read",
    z.object({}).strict(),
  ),
];

export const COINGECKO_TOOLS = coingeckoOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function coingeckoRisk(name: string): "read" | "write" | "destructive" {
  return coingeckoOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  COINGECKO_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, coingeckoRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: coingeckoRisk(tool.name),
    },
  ]),
);

export function isCurrentCoingeckoCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isCoingeckoConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "coingecko" &&
    typeof methodKey === "string" &&
    COINGECKO_METHODS.has(methodKey) &&
    (connection.config.url === COINGECKO_API_URL || connection.config.url === `${COINGECKO_API_URL}/`)
  );
}
