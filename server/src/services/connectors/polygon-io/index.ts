import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { POLYGON_IO_API_URL, polygonIoOperations } from "./catalog.js";
export {
  POLYGON_IO_API_URL,
  POLYGON_IO_METHOD,
  POLYGON_IO_TOOLS,
  polygonIoRisk,
  isCurrentPolygonIoCatalogEntry,
  isPolygonIoConnection,
} from "./catalog.js";

export type PolygonIoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: readonly string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const tickerFields = [
  "ticker",
  "name",
  "market",
  "locale",
  "primary_exchange",
  "type",
  "active",
  "currency_name",
  "cik",
  "composite_figi",
  "last_updated_utc",
] as const;

const tickerDetailFields = [
  "ticker",
  "name",
  "market",
  "locale",
  "primary_exchange",
  "type",
  "active",
  "currency_name",
  "cik",
  "market_cap",
  "description",
  "homepage_url",
  "total_employees",
  "list_date",
  "sic_description",
] as const;

const holidayFields = ["date", "exchange", "name", "status", "open", "close"] as const;

function summarizeBar(value: unknown): Record<string, unknown> {
  const bar = record(value);
  return {
    ticker: bar.T,
    open: bar.o,
    high: bar.h,
    low: bar.l,
    close: bar.c,
    volume: bar.v,
    vwap: bar.vw,
    timestamp: bar.t,
    transactions: bar.n,
  };
}

function summarizeArticle(value: unknown): Record<string, unknown> {
  const item = record(value);
  const publisher = record(item.publisher);
  return {
    id: item.id,
    title: item.title,
    author: item.author,
    publishedUtc: item.published_utc,
    articleUrl: item.article_url,
    tickers: Array.isArray(item.tickers) ? item.tickers : [],
    publisherName: publisher.name,
    description: item.description,
  };
}

function asResults(raw: Record<string, unknown>, label: string, allowEmptyZeroCount = false): unknown[] {
  if (Array.isArray(raw.results)) return raw.results;
  if (allowEmptyZeroCount && raw.resultsCount === 0) return [];
  throw failure(502, "polygon_io_invalid_response", `Polygon.io returned an invalid ${label} response.`);
}

export function polygonIoClient(
  headers: Record<string, string>,
  request: PolygonIoRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: POLYGON_IO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "polygon_io_credential_missing",
        message: "Reconnect Polygon.io to restore its API key.",
      },
      invalidEndpoint: { code: "polygon_io_invalid_endpoint", message: "Unexpected Polygon.io endpoint." },
      deadlineExceeded: {
        code: "polygon_io_deadline_exceeded",
        message: "The Polygon.io request timed out. Retry if needed.",
      },
      inputLimit: { code: "polygon_io_input_limit", message: "The Polygon.io request exceeds 4 MiB." },
      outputLimit: { code: "polygon_io_output_limit", message: "Polygon.io's response exceeded 4 MiB. Request a smaller limit." },
      outcomeUnknown: {
        code: "polygon_io_outcome_unknown",
        transportMessage: () => "Polygon.io did not return a result.",
        serverErrorMessage: "Polygon.io reported a server error.",
        interruptedMessage: "Polygon.io's response was interrupted.",
        unparseableWriteMessage: "Polygon.io returned an unreadable response.",
      },
      invalidResponse: { code: "polygon_io_invalid_response", message: "Polygon.io returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "polygon_io_request_failed",
          status === 401 || status === 403
            ? "Polygon.io rejected this API key or your plan does not include this endpoint."
            : status === 404
              ? "Polygon.io could not find the requested ticker or record."
              : status === 429
                ? "Polygon.io rate-limited this request. Free plans allow 5 requests per minute; retry later."
                : status === 400
                  ? "Polygon.io rejected the request parameters."
                  : `Polygon.io returned HTTP ${responseStatus}.`,
        );
      },
    },
  });

  async function send(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    const response = await transport.send({ path, method: "GET", query });
    return response.body;
  }

  function parseMarketStatus(body: unknown): Record<string, unknown> {
    const raw = record(body);
    if (typeof raw.market !== "string" || raw.market.trim().length === 0) {
      throw failure(502, "polygon_io_invalid_response", "Polygon.io did not return a valid market status payload.");
    }
    return raw;
  }

  const probe = async () => {
    const raw = parseMarketStatus(await send("/v1/marketstatus/now"));
    return transport.sanitize({
      ok: true,
      market: raw.market,
      exchanges: record(raw.exchanges),
    });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = polygonIoOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "polygon_io_unknown_tool", `Unknown Polygon.io tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "polygon_io_invalid_arguments", parsed.error.issues[0]?.message ?? "Invalid Polygon.io arguments.");
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "polygon_io_get_market_status") {
      const raw = parseMarketStatus(await send("/v1/marketstatus/now"));
      return transport.sanitize({
        market: raw.market,
        serverTime: raw.serverTime,
        afterHours: raw.afterHours,
        earlyHours: raw.earlyHours,
        exchanges: record(raw.exchanges),
        currencies: record(raw.currencies),
      });
    }

    if (name === "polygon_io_list_upcoming_holidays") {
      const raw = await send("/v1/marketstatus/upcoming");
      if (!Array.isArray(raw)) {
        throw failure(502, "polygon_io_invalid_response", "Polygon.io returned an invalid upcoming holidays response.");
      }
      const holidays = raw.map(item => pick(item, holidayFields));
      return transport.sanitize({ count: holidays.length, holidays });
    }

    if (name === "polygon_io_get_previous_close") {
      const ticker = encodeURIComponent(String(args.ticker).toUpperCase());
      const raw = record(await send(`/v2/aggs/ticker/${ticker}/prev`, {
        adjusted: args.adjusted,
      }));
      const bars = asResults(raw, "previous close", true).map(summarizeBar);
      return transport.sanitize({
        ticker: raw.ticker ?? String(args.ticker).toUpperCase(),
        adjusted: raw.adjusted,
        resultsCount: bars.length,
        results: bars,
      });
    }

    if (name === "polygon_io_get_aggregates") {
      const ticker = encodeURIComponent(String(args.ticker).toUpperCase());
      const multiplier = encodeURIComponent(String(args.multiplier));
      const timespan = encodeURIComponent(String(args.timespan));
      const from = encodeURIComponent(String(args.from));
      const to = encodeURIComponent(String(args.to));
      const raw = record(await send(`/v2/aggs/ticker/${ticker}/range/${multiplier}/${timespan}/${from}/${to}`, {
        adjusted: args.adjusted,
        sort: args.sort,
        limit: args.limit,
      }));
      const bars = asResults(raw, "aggregates", true).map(summarizeBar);
      return transport.sanitize({
        ticker: raw.ticker ?? String(args.ticker).toUpperCase(),
        adjusted: raw.adjusted,
        resultsCount: bars.length,
        results: bars,
      });
    }

    if (name === "polygon_io_list_tickers") {
      const raw = record(await send("/v3/reference/tickers", {
        search: args.search,
        ticker: args.ticker ? String(args.ticker).toUpperCase() : undefined,
        market: args.market,
        active: args.active,
        limit: args.limit,
      }));
      const tickers = asResults(raw, "tickers").map(item => pick(item, tickerFields));
      return transport.sanitize({ count: tickers.length, tickers });
    }

    if (name === "polygon_io_get_ticker_details") {
      const ticker = encodeURIComponent(String(args.ticker).toUpperCase());
      const raw = record(await send(`/v3/reference/tickers/${ticker}`, {
        date: args.date,
      }));
      const details = record(raw.results);
      if (typeof details.ticker !== "string" || details.ticker.length === 0) {
        throw failure(502, "polygon_io_invalid_response", "Polygon.io returned an invalid ticker details response.");
      }
      return transport.sanitize({ ticker: pick(details, tickerDetailFields) });
    }

    if (name === "polygon_io_list_news") {
      const raw = record(await send("/v2/reference/news", {
        ticker: args.ticker ? String(args.ticker).toUpperCase() : undefined,
        limit: args.limit,
        order: args.order,
      }));
      const articles = asResults(raw, "news").map(summarizeArticle);
      return transport.sanitize({ count: articles.length, articles });
    }

    throw failure(404, "polygon_io_unknown_tool", `Unknown Polygon.io tool: ${name}`);
  }

  return { probe, invoke };
}
