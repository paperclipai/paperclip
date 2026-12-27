import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MARKETSTACK_BASE_URL = "https://api.marketstack.com";
export const MARKETSTACK_MAX_OFFSET = 10_000;

const symbolSchema = z.string().trim().regex(/^[A-Za-z0-9.\-^]{1,20}$/, "Invalid ticker symbol.");
const exchangeMicSchema = z.string().trim().regex(/^[A-Za-z0-9]{2,12}$/, "Invalid exchange MIC.");
const isoDateSchema = z.string().trim().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD.");

export interface MarketstackToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean };
}

export interface MarketstackOperation {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly risk: "read";
  readonly schema: z.ZodTypeAny;
  readonly inputSchema: Record<string, unknown>;
}

const getLatestEodSchema = z.object({
  symbols: z.array(symbolSchema).min(1).max(10),
  exchange: exchangeMicSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(MARKETSTACK_MAX_OFFSET).optional(),
}).strict();

const getEodSchema = z.object({
  symbols: z.array(symbolSchema).min(1).max(10),
  dateFrom: isoDateSchema.optional(),
  dateTo: isoDateSchema.optional(),
  sort: z.enum(["ASC", "DESC"]).optional(),
  exchange: exchangeMicSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).max(MARKETSTACK_MAX_OFFSET).optional(),
}).strict();

const listTickersSchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  exchange: exchangeMicSchema.optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).max(MARKETSTACK_MAX_OFFSET).optional(),
}).strict();

const listExchangesSchema = z.object({
  search: z.string().trim().min(1).max(100).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  offset: z.number().int().min(0).max(MARKETSTACK_MAX_OFFSET).optional(),
}).strict();

export const MARKETSTACK_OPERATIONS: readonly MarketstackOperation[] = [
  {
    name: "marketstack_get_latest_eod",
    title: "Get latest end-of-day stock prices",
    description: "Retrieve the latest end-of-day open, high, low, close, adjusted close, and volume data for one or more stock ticker symbols.",
    risk: "read",
    schema: getLatestEodSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["symbols"],
      properties: {
        symbols: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string", pattern: "^[A-Za-z0-9.\\-^]{1,20}$" },
          description: "Ticker symbols to query, e.g. [\"AAPL\", \"MSFT\"].",
        },
        exchange: {
          type: "string",
          pattern: "^[A-Za-z0-9]{2,12}$",
          description: "Optional stock exchange MIC code, e.g. XNAS.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Maximum number of results to return (1-50, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: MARKETSTACK_MAX_OFFSET,
          description: "Pagination offset (0-10000).",
        },
      },
    },
  },
  {
    name: "marketstack_get_eod",
    title: "Get historical end-of-day stock prices",
    description: "Retrieve historical end-of-day OHLCV bars for one or more stock ticker symbols with optional date range and sort order.",
    risk: "read",
    schema: getEodSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["symbols"],
      properties: {
        symbols: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string", pattern: "^[A-Za-z0-9.\\-^]{1,20}$" },
          description: "Ticker symbols to query, e.g. [\"AAPL\"].",
        },
        dateFrom: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Optional start date (YYYY-MM-DD).",
        },
        dateTo: {
          type: "string",
          pattern: "^\\d{4}-\\d{2}-\\d{2}$",
          description: "Optional end date (YYYY-MM-DD).",
        },
        sort: {
          type: "string",
          enum: ["ASC", "DESC"],
          description: "Sort order by date (ASC or DESC).",
        },
        exchange: {
          type: "string",
          pattern: "^[A-Za-z0-9]{2,12}$",
          description: "Optional stock exchange MIC code, e.g. XNAS.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of bars to return (1-100, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: MARKETSTACK_MAX_OFFSET,
          description: "Pagination offset (0-10000).",
        },
      },
    },
  },
  {
    name: "marketstack_list_tickers",
    title: "Search Marketstack stock tickers",
    description: "Search or list stock ticker symbols across global exchanges with company name, exchange MIC, and EOD availability.",
    risk: "read",
    schema: listTickersSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        search: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Optional company name or ticker search query.",
        },
        exchange: {
          type: "string",
          pattern: "^[A-Za-z0-9]{2,12}$",
          description: "Optional stock exchange MIC filter, e.g. XNAS.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of tickers to return (1-100, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: MARKETSTACK_MAX_OFFSET,
          description: "Pagination offset (0-10000).",
        },
      },
    },
  },
  {
    name: "marketstack_list_exchanges",
    title: "Search Marketstack stock exchanges",
    description: "Search or list global stock exchanges indexed by Marketstack with MIC codes, countries, timezones, and currencies.",
    risk: "read",
    schema: listExchangesSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        search: {
          type: "string",
          minLength: 1,
          maxLength: 100,
          description: "Optional exchange name, acronym, or MIC search query.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum number of exchanges to return (1-100, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: MARKETSTACK_MAX_OFFSET,
          description: "Pagination offset (0-10000).",
        },
      },
    },
  },
];

export const MARKETSTACK_OPERATIONS_BY_NAME: ReadonlyMap<string, MarketstackOperation> = new Map(
  MARKETSTACK_OPERATIONS.map((op) => [op.name, op]),
);

export const MARKETSTACK_TOOLS: MarketstackToolDescriptor[] = MARKETSTACK_OPERATIONS.map((operation) => ({
  name: operation.name,
  title: operation.title,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

const currentContracts = new Map(
  MARKETSTACK_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, "read"),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: "read",
    },
  ]),
);

export function isCurrentMarketstackCatalogEntry(entry: {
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
