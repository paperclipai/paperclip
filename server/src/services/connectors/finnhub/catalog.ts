import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FINNHUB_API_URL = "https://finnhub.io/api/v1";
export const FINNHUB_METHOD = "rest-api-key";

const symbolSchema = z.string().trim().regex(/^[A-Za-z0-9._:-]{1,32}$/, "Must be a valid ticker symbol.");
const exchangeSchema = z.string().trim().regex(/^[A-Za-z0-9]{1,16}$/, "Must be a valid exchange code.");

function isRealCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

const dateSchema = z.string().trim().refine(isRealCalendarDate, "Must be a valid calendar date (YYYY-MM-DD).");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `finnhub_${name}`, title, description, risk, schema };
}

export const finnhubOperations = [
  operation(
    "get_quote",
    "Get Finnhub real-time quote",
    "Return real-time price, daily change, high, low, open, previous close, and timestamp for a stock symbol.",
    "read",
    z.object({
      symbol: symbolSchema.describe("Ticker symbol (e.g. AAPL, MSFT, BINANCE:BTCUSDT)."),
    }).strict(),
  ),
  operation(
    "get_company_profile",
    "Get Finnhub company profile",
    "Return general company profile including name, exchange, industry, currency, IPO date, market cap, and website.",
    "read",
    z.object({
      symbol: symbolSchema.describe("Stock ticker symbol (e.g. AAPL)."),
    }).strict(),
  ),
  operation(
    "search_symbols",
    "Search Finnhub symbols",
    "Search for best-matching stock symbols and security descriptions by query string and optional exchange.",
    "read",
    z.object({
      query: z.string().trim().min(1).max(128).describe("Search text such as company name, ticker, or ISIN."),
      exchange: exchangeSchema.optional().describe("Optional exchange code filter (e.g. US)."),
    }).strict(),
  ),
  operation(
    "get_market_status",
    "Get Finnhub market status",
    "Return current open/closed market status, trading session, holiday status, and timezone for an exchange.",
    "read",
    z.object({
      exchange: exchangeSchema.default("US").describe("Exchange code (default: US)."),
    }).strict(),
  ),
  operation(
    "list_company_news",
    "List Finnhub company news",
    "List company-specific news articles for a stock symbol within a calendar date range (YYYY-MM-DD).",
    "read",
    z.object({
      symbol: symbolSchema.describe("Stock ticker symbol (e.g. AAPL)."),
      from: dateSchema.describe("Start date inclusive (YYYY-MM-DD)."),
      to: dateSchema.describe("End date inclusive (YYYY-MM-DD)."),
    }).strict(),
  ),
  operation(
    "list_market_news",
    "List Finnhub market news",
    "List latest market news articles by category with optional minId cursor for newer items.",
    "read",
    z.object({
      category: z.enum(["general", "forex", "crypto", "merger"]).default("general").describe("News category (default: general)."),
      minId: z.number().int().min(0).optional().describe("Optional minimum article ID to fetch only newer news items."),
    }).strict(),
  ),
  operation(
    "get_recommendation_trends",
    "Get Finnhub analyst recommendations",
    "Return latest monthly analyst recommendation trends (strongBuy, buy, hold, sell, strongSell) for a stock symbol.",
    "read",
    z.object({
      symbol: symbolSchema.describe("Stock ticker symbol (e.g. AAPL)."),
    }).strict(),
  ),
];

export const FINNHUB_TOOLS = finnhubOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function finnhubRisk(name: string): "read" | "write" | "destructive" {
  return finnhubOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(FINNHUB_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, finnhubRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: finnhubRisk(tool.name),
}]));

export function isCurrentFinnhubCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isFinnhubConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "finnhub"
    && connection.config.connectionMethodKey === FINNHUB_METHOD
    && (connection.config.url === FINNHUB_API_URL || connection.config.url === `${FINNHUB_API_URL}/`);
}
