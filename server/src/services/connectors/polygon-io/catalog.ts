import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const POLYGON_IO_API_URL = "https://api.polygon.io";
export const POLYGON_IO_METHOD = "rest-api-key";

const tickerSchema = z
  .string()
  .regex(/^[A-Za-z0-9:._-]{1,32}$/)
  .describe("Ticker symbol (for example AAPL, MSFT, X:BTCUSD, C:EURUSD).");

function isCalendarDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine(isCalendarDate, { message: "Date must be a valid calendar date in YYYY-MM-DD format." })
  .describe("ISO date in YYYY-MM-DD format.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `polygon_io_${name}`, title, description, risk, schema };
}

export const polygonIoOperations = [
  operation(
    "get_market_status",
    "Get market status",
    "Return the current open/closed trading status for US stock exchanges, crypto, and FX markets.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_upcoming_holidays",
    "List upcoming market holidays",
    "List upcoming exchange holidays and early-close dates.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_previous_close",
    "Get previous day close",
    "Fetch the previous trading day's OHLCV aggregate bar for a ticker.",
    "read",
    z.object({
      ticker: tickerSchema,
      adjusted: z.boolean().optional().describe("Whether results are adjusted for splits (default true)."),
    }).strict(),
  ),
  operation(
    "get_aggregates",
    "Get aggregate bars",
    "Fetch custom OHLCV aggregate bars for a ticker over a date range.",
    "read",
    z.object({
      ticker: tickerSchema,
      multiplier: z.number().int().min(1).max(1000).describe("Size of the timespan multiplier (for example 1)."),
      timespan: z.enum(["minute", "hour", "day", "week", "month", "quarter", "year"]).describe("Size of the time window."),
      from: isoDateSchema.describe("Start date (YYYY-MM-DD)."),
      to: isoDateSchema.describe("End date (YYYY-MM-DD)."),
      adjusted: z.boolean().optional().describe("Whether results are adjusted for splits."),
      sort: z.enum(["asc", "desc"]).optional().describe("Sort order of bars."),
      limit: z.number().int().min(1).max(5000).optional().describe("Maximum bars to return (1-5000)."),
    })
      .strict()
      .refine((value) => value.from <= value.to, {
        message: "from date must be on or before to date.",
        path: ["to"],
      }),
  ),
  operation(
    "list_tickers",
    "List tickers",
    "Search and list reference tickers across stocks, crypto, FX, OTC, and indices.",
    "read",
    z.object({
      search: z.string().min(1).max(128).optional().describe("Search query matching ticker or company name."),
      ticker: tickerSchema.optional().describe("Exact ticker symbol filter."),
      market: z.enum(["stocks", "crypto", "fx", "otc", "indices"]).optional().describe("Asset market filter."),
      active: z.boolean().optional().describe("Filter by active trading status."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum tickers to return (1-100)."),
    }).strict(),
  ),
  operation(
    "get_ticker_details",
    "Get ticker details",
    "Fetch reference company details, market cap, primary exchange, and identifiers for a ticker.",
    "read",
    z.object({
      ticker: tickerSchema,
      date: isoDateSchema.optional().describe("Optional point-in-time date (YYYY-MM-DD)."),
    }).strict(),
  ),
  operation(
    "list_news",
    "List ticker news",
    "Fetch recent financial news articles optionally filtered by ticker symbol.",
    "read",
    z.object({
      ticker: tickerSchema.optional().describe("Optional ticker symbol filter."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum articles to return (1-50)."),
      order: z.enum(["asc", "desc"]).optional().describe("Sort order by publish time."),
    }).strict(),
  ),
];

export const POLYGON_IO_TOOLS = polygonIoOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function polygonIoRisk(name: string): "read" | "write" | "destructive" {
  return polygonIoOperations.find(entry => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(POLYGON_IO_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, polygonIoRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: polygonIoRisk(tool.name),
}]));

export function isCurrentPolygonIoCatalogEntry(entry: {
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

export function isPolygonIoConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "polygon-io"
    && connection.config.connectionMethodKey === POLYGON_IO_METHOD
    && (connection.config.url === POLYGON_IO_API_URL || connection.config.url === `${POLYGON_IO_API_URL}/`);
}
