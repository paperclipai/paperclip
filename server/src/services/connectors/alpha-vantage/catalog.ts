import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ALPHA_VANTAGE_API_URL = "https://www.alphavantage.co";
export const ALPHA_VANTAGE_METHOD = "rest-api-key";

const tickerSchema = z
  .string()
  .trim()
  .min(1)
  .max(20)
  .regex(/^[A-Za-z0-9.\-^]+$/, "Ticker symbol must contain only letters, digits, dots, hyphens, or '^'.")
  .refine((v) => v !== "." && v !== "..", "Ticker symbol cannot be '.' or '..'.");

const currencyCodeSchema = z
  .string()
  .trim()
  .min(2)
  .max(10)
  .regex(/^[A-Za-z0-9]+$/, "Currency code must be alphanumeric (e.g. 'USD', 'EUR', 'BTC').");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `alpha_vantage_${name}`, title, description, risk, schema };
}

export const alphaVantageOperations = [
  operation(
    "get_quote",
    "Get stock quote",
    "Fetch the latest price, volume, and daily change for a stock or ETF ticker via Alpha Vantage GLOBAL_QUOTE.",
    "read",
    z
      .object({
        symbol: tickerSchema.describe("Ticker symbol (e.g. 'IBM', 'AAPL', 'MSFT')."),
      })
      .strict(),
  ),
  operation(
    "search_symbols",
    "Search stock symbols",
    "Search for matching equity and ETF ticker symbols by keyword or company name via Alpha Vantage SYMBOL_SEARCH.",
    "read",
    z
      .object({
        keywords: z.string().trim().min(1).max(100).describe("Search keywords or partial ticker (e.g. 'microsoft')."),
      })
      .strict(),
  ),
  operation(
    "get_daily_series",
    "Get daily time series",
    "Fetch daily open/high/low/close/volume (OHLCV) history for an equity ticker via TIME_SERIES_DAILY.",
    "read",
    z
      .object({
        symbol: tickerSchema.describe("Ticker symbol (e.g. 'IBM')."),
        outputsize: z
          .enum(["compact", "full"])
          .optional()
          .describe("'compact' (latest 100 trading days, default) or 'full' (20+ years, premium)."),
      })
      .strict(),
  ),
  operation(
    "get_company_overview",
    "Get company overview",
    "Fetch company fundamentals, valuation ratios, sector, and description via Alpha Vantage OVERVIEW.",
    "read",
    z
      .object({
        symbol: tickerSchema.describe("Equity ticker symbol (e.g. 'IBM')."),
      })
      .strict(),
  ),
  operation(
    "get_fx_rate",
    "Get currency exchange rate",
    "Fetch the real-time exchange rate between two fiat or digital currencies via CURRENCY_EXCHANGE_RATE.",
    "read",
    z
      .object({
        fromCurrency: currencyCodeSchema.describe("Source currency code (e.g. 'USD', 'BTC')."),
        toCurrency: currencyCodeSchema.describe("Destination currency code (e.g. 'EUR', 'USD')."),
      })
      .strict(),
  ),
  operation(
    "get_news_sentiment",
    "Get market news & sentiment",
    "Fetch recent financial news articles and ticker sentiment scores via Alpha Vantage NEWS_SENTIMENT.",
    "read",
    z
      .object({
        tickers: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9.,:_-]+$/, "Tickers must be a comma-separated list of symbols.")
          .optional()
          .describe("Comma-separated ticker filter (e.g. 'AAPL,IBM' or 'CRYPTO:BTC')."),
        topics: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .regex(/^[A-Za-z0-9,_ -]+$/, "Topics must be a comma-separated list of topic names.")
          .optional()
          .describe("Comma-separated topic filter (e.g. 'technology,earnings')."),
        sort: z.enum(["LATEST", "EARLIEST", "RELEVANCE"]).optional().describe("Sort order (default: LATEST)."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum articles to return (1-50, default: 20)."),
      })
      .strict(),
  ),
  operation(
    "get_market_status",
    "Get global market status",
    "Fetch current open/closed status for major global equity, forex, and crypto exchanges via MARKET_STATUS.",
    "read",
    z.object({}).strict(),
  ),
] as const;

export const ALPHA_VANTAGE_TOOLS = alphaVantageOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const ALPHA_VANTAGE_RISKS = new Map(alphaVantageOperations.map((op) => [op.name, op.risk]));

export function alphaVantageRisk(name: string): "read" | "write" | "destructive" {
  return ALPHA_VANTAGE_RISKS.get(name) ?? "write";
}

const ALPHA_VANTAGE_HASHES = new Map(
  ALPHA_VANTAGE_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, alphaVantageRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentAlphaVantageCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = ALPHA_VANTAGE_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === alphaVantageRisk(entry.toolName),
  );
}
