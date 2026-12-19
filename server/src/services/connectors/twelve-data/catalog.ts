import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TWELVE_DATA_API_URL = "https://api.twelvedata.com";
export const TWELVE_DATA_METHOD = "rest-api-key";

export interface TwelveDataToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: "read";
  inputSchema: Record<string, unknown>;
}

const SYMBOL_SCHEMA = {
  type: "string",
  pattern: "^[A-Za-z0-9._:/-]{1,32}$",
  description: "Ticker symbol (e.g. AAPL, BTC/USD, EUR/USD, MSFT).",
};

const EXCHANGE_SCHEMA = {
  type: "string",
  pattern: "^[A-Za-z0-9 ._/-]{1,64}$",
  description: "Optional exchange name or MIC code (e.g. NASDAQ, NYSE, XNGS).",
};

const INTERVAL_ENUM = ["1min", "5min", "15min", "30min", "45min", "1h", "2h", "4h", "1day", "1week", "1month"] as const;

export const TWELVE_DATA_TOOLS: readonly TwelveDataToolDefinition[] = [
  {
    name: "twelvedata_get_quote",
    title: "Get Twelve Data quote",
    description: "Fetch the latest OHLCV quote, change, percent change, market-open status, and 52-week range for a symbol.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["symbol"],
      properties: {
        symbol: SYMBOL_SCHEMA,
        exchange: EXCHANGE_SCHEMA,
        interval: { type: "string", enum: [...INTERVAL_ENUM], description: "Optional quote interval (default 1day)." },
      },
    },
  },
  {
    name: "twelvedata_get_price",
    title: "Get Twelve Data real-time price",
    description: "Fetch the latest real-time price for a stock, ETF, forex pair, or crypto symbol.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["symbol"],
      properties: {
        symbol: SYMBOL_SCHEMA,
        exchange: EXCHANGE_SCHEMA,
      },
    },
  },
  {
    name: "twelvedata_get_time_series",
    title: "Get Twelve Data OHLCV time series",
    description: "Fetch historical OHLCV price bars for a symbol at a given interval and optional date range.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["symbol", "interval"],
      properties: {
        symbol: SYMBOL_SCHEMA,
        interval: { type: "string", enum: [...INTERVAL_ENUM], description: "Bar interval (e.g. 1day, 1h, 5min)." },
        exchange: EXCHANGE_SCHEMA,
        outputsize: { type: "integer", minimum: 1, maximum: 100, description: "Number of bars to return (default 30, max 100)." },
        startDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional start date (YYYY-MM-DD)." },
        endDate: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Optional end date (YYYY-MM-DD)." },
      },
    },
  },
  {
    name: "twelvedata_symbol_search",
    title: "Search Twelve Data symbols",
    description: "Search ticker symbols across global stocks, ETFs, forex pairs, and cryptocurrencies.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["symbol"],
      properties: {
        symbol: { type: "string", minLength: 1, maxLength: 64, description: "Symbol or instrument name query (e.g. AAPL, Bitcoin)." },
        outputsize: { type: "integer", minimum: 1, maximum: 50, description: "Maximum matches to return (default 15, max 50)." },
      },
    },
  },
  {
    name: "twelvedata_get_market_state",
    title: "Get Twelve Data market state",
    description: "Check whether one or more stock exchanges are currently open, plus time to open or close.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        exchange: EXCHANGE_SCHEMA,
        code: { type: "string", pattern: "^[A-Z0-9]{2,16}$", description: "Optional exchange MIC code (e.g. XNGS, XNYS)." },
        country: { type: "string", minLength: 2, maxLength: 64, description: "Optional country name (e.g. United States)." },
      },
    },
  },
  {
    name: "twelvedata_get_api_usage",
    title: "Get Twelve Data API usage",
    description: "Return current minute and daily API credit usage and plan limits for the connected Twelve Data key.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
] as const;

export const TWELVE_DATA_CATALOG_TOOLS = TWELVE_DATA_TOOLS.map(({ name, title, description, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, TwelveDataToolDefinition>(TWELVE_DATA_TOOLS.map((t) => [t.name, t]));
const HASH_BY_NAME = new Map<string, { schemaHash: string; versionHash: string; riskLevel: "read" }>(
  TWELVE_DATA_CATALOG_TOOLS.map((t) => [
    t.name,
    {
      schemaHash: stableHash(t.inputSchema),
      versionHash: descriptorHash(t, "read"),
      riskLevel: "read",
    },
  ]),
);

export function twelveDataRisk(name: string): "read" | "write" | "destructive" {
  return TOOL_BY_NAME.get(name)?.riskLevel ?? "destructive";
}

export function isTwelveDataConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "twelve-data" &&
    connection.config.connectionMethodKey === TWELVE_DATA_METHOD &&
    (connection.config.url === TWELVE_DATA_API_URL || connection.config.url === `${TWELVE_DATA_API_URL}/`)
  );
}

export function isCurrentTwelveDataCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = HASH_BY_NAME.get(entry.toolName);
  if (!current) return false;
  return (
    entry.riskLevel === current.riskLevel &&
    entry.schemaHash === current.schemaHash &&
    entry.versionHash === current.versionHash
  );
}
