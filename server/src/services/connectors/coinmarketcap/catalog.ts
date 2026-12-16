import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const COINMARKETCAP_API_URL = "https://pro-api.coinmarketcap.com/v1";
export const COINMARKETCAP_METHOD = "rest-api-key";

const tickerList = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9,_-]+$/, "Must be a comma-separated list of ticker symbols or slugs.");

const idList = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[0-9]+(,[0-9]+)*$/, "Must be a comma-separated list of numeric CoinMarketCap IDs.");

const currencyCode = z
  .string()
  .min(2)
  .max(12)
  .regex(/^[A-Za-z0-9]+$/, "Must be a valid currency ticker (e.g. USD, EUR, BTC).");

const quoteSelectorSchema = z.union([
  z
    .object({
      symbol: tickerList.describe("Comma-separated crypto symbols (e.g. 'BTC,ETH')."),
      convert: currencyCode.optional().describe("Quote currency symbol (default USD)."),
    })
    .strict(),
  z
    .object({
      slug: tickerList.describe("Comma-separated CoinMarketCap slugs (e.g. 'bitcoin,ethereum')."),
      convert: currencyCode.optional().describe("Quote currency symbol (default USD)."),
    })
    .strict(),
  z
    .object({
      id: idList.describe("Comma-separated numeric CoinMarketCap IDs (e.g. '1,1027')."),
      convert: currencyCode.optional().describe("Quote currency symbol (default USD)."),
    })
    .strict(),
]);

const metadataSelectorSchema = z.union([
  z
    .object({
      symbol: tickerList.describe("Comma-separated crypto symbols (e.g. 'BTC,ETH')."),
    })
    .strict(),
  z
    .object({
      slug: tickerList.describe("Comma-separated CoinMarketCap slugs (e.g. 'bitcoin,ethereum')."),
    })
    .strict(),
  z
    .object({
      id: idList.describe("Comma-separated numeric CoinMarketCap IDs (e.g. '1,1027')."),
    })
    .strict(),
]);

const convertPriceSchema = z.union([
  z
    .object({
      amount: z.number().positive().max(1e12).describe("Amount to convert."),
      symbol: tickerList.describe("Source currency symbol (e.g. 'BTC')."),
      convert: currencyCode.describe("Target currency symbol (e.g. 'USD', 'ETH')."),
    })
    .strict(),
  z
    .object({
      amount: z.number().positive().max(1e12).describe("Amount to convert."),
      id: idList.describe("Source numeric CoinMarketCap ID (e.g. '1')."),
      convert: currencyCode.describe("Target currency symbol (e.g. 'USD', 'ETH')."),
    })
    .strict(),
]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `coinmarketcap_${name}`, title, description, risk, schema };
}

export const coinmarketcapOperations = [
  operation(
    "get_key_info",
    "Get CoinMarketCap API key usage",
    "Return API plan limits, rate limits, and current credit usage (consumes 0 credits).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_listings",
    "List latest cryptocurrency listings",
    "Return a paginated list of active cryptocurrencies with latest market quotes.",
    "read",
    z
      .object({
        limit: z.number().int().min(1).max(100).optional().describe("Number of results to return (1-100, default 10)."),
        start: z.number().int().min(1).optional().describe("1-based offset for pagination (default 1)."),
        convert: currencyCode.optional().describe("Quote currency symbol (default USD)."),
        sort: z
          .enum(["market_cap", "name", "symbol", "price", "volume_24h", "percent_change_24h", "cmc_rank"])
          .optional()
          .describe("Sort field."),
      })
      .strict(),
  ),
  operation(
    "get_quotes",
    "Get latest cryptocurrency quotes",
    "Return latest market quotes for one or more cryptocurrencies by symbol, slug, or numeric ID.",
    "read",
    quoteSelectorSchema,
  ),
  operation(
    "get_metadata",
    "Get cryptocurrency metadata",
    "Return static metadata (description, logo, URLs, category, tags) for one or more cryptocurrencies.",
    "read",
    metadataSelectorSchema,
  ),
  operation(
    "list_map",
    "List CoinMarketCap ID map",
    "Map cryptocurrency ticker symbols to CoinMarketCap numeric IDs and slugs.",
    "read",
    z
      .object({
        symbol: tickerList.optional().describe("Optional comma-separated symbols to map (e.g. 'BTC,ETH')."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum records to return (1-100)."),
        start: z.number().int().min(1).optional().describe("1-based offset for pagination."),
      })
      .strict(),
  ),
  operation(
    "get_global_metrics",
    "Get global crypto market metrics",
    "Return latest global cryptocurrency market cap, 24h volume, BTC/ETH dominance, and active markets.",
    "read",
    z
      .object({
        convert: currencyCode.optional().describe("Quote currency symbol (default USD)."),
      })
      .strict(),
  ),
  operation(
    "convert_price",
    "Convert cryptocurrency price",
    "Convert an amount of one cryptocurrency or fiat currency into another using latest market rates.",
    "read",
    convertPriceSchema,
  ),
] as const;

export const COINMARKETCAP_TOOLS = coinmarketcapOperations.map(
  ({ name, title, description, risk, schema }) => ({
    name,
    title,
    description,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    annotations: {
      readOnlyHint: risk === "read",
      destructiveHint: risk === "destructive",
      idempotentHint: risk === "read",
      openWorldHint: true,
    },
  }),
);

export const COINMARKETCAP_TOOL_BY_NAME = new Map<
  string,
  (typeof coinmarketcapOperations)[number]
>(coinmarketcapOperations.map((op) => [op.name, op]));

export function coinmarketcapRisk(name: string): "read" | "write" | "destructive" {
  return COINMARKETCAP_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  COINMARKETCAP_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, coinmarketcapRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: coinmarketcapRisk(tool.name),
    },
  ]),
);

export function isCurrentCoinmarketcapCatalogEntry(entry: {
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

export function isCoinmarketcapConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "coinmarketcap" &&
    connection.config.connectionMethodKey === COINMARKETCAP_METHOD &&
    (connection.config.url === COINMARKETCAP_API_URL ||
      connection.config.url === `${COINMARKETCAP_API_URL}/`)
  );
}
