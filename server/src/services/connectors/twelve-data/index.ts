import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TWELVE_DATA_API_URL } from "./catalog.js";

export {
  TWELVE_DATA_API_URL,
  TWELVE_DATA_METHOD,
  TWELVE_DATA_TOOLS,
  TWELVE_DATA_CATALOG_TOOLS,
  twelveDataRisk,
  isTwelveDataConnection,
  isCurrentTwelveDataCatalogEntry,
} from "./catalog.js";

export type TwelveDataRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const SYMBOL_RE = /^[A-Za-z0-9._:/-]{1,32}$/;
const EXCHANGE_RE = /^[A-Za-z0-9 ._/-]{1,64}$/;
const MIC_RE = /^[A-Z0-9]{2,16}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const VALID_INTERVALS = new Set(["1min", "5min", "15min", "30min", "45min", "1h", "2h", "4h", "1day", "1week", "1month"]);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "twelvedata_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "twelvedata_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requireNonEmptyString(value: unknown, field: string, maxLen = 64): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLen) {
    throw failure(422, "twelvedata_invalid_input", `${field} must be a non-empty string (max ${maxLen} chars).`);
  }
  return value.trim();
}

function requireSymbol(value: unknown): string {
  const s = requireNonEmptyString(value, "symbol", 32);
  if (!SYMBOL_RE.test(s)) {
    throw failure(422, "twelvedata_invalid_input", "symbol contains unsupported characters.");
  }
  return s;
}

function optionalExchange(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const s = requireNonEmptyString(value, "exchange", 64);
  if (!EXCHANGE_RE.test(s)) {
    throw failure(422, "twelvedata_invalid_input", "exchange contains unsupported characters.");
  }
  return s;
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "twelvedata_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function parseCalendarDate(value: unknown, field: string): { iso: string; ms: number } {
  if (typeof value !== "string") {
    throw failure(422, "twelvedata_invalid_input", `${field} must be a YYYY-MM-DD date.`);
  }
  const trimmed = value.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) {
    throw failure(422, "twelvedata_invalid_input", `${field} must be a YYYY-MM-DD date.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw failure(422, "twelvedata_invalid_input", `${field} is not a valid calendar date.`);
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw failure(422, "twelvedata_invalid_input", `${field} is not a valid calendar date.`);
  }
  return { iso: trimmed, ms: d.getTime() };
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" && v.trim()) {
      return v.trim().replace(/^(?:Bearer|apikey)\s+/i, "").trim();
    }
    if ((lower === "x-api-key" || lower === "apikey") && v.trim()) {
      return v.trim();
    }
  }
  return "";
}

function checkApiError(body: unknown, sanitize: (value: unknown) => unknown) {
  const obj = record(body);
  if (obj.status !== "error") return;
  const code = typeof obj.code === "number" ? obj.code : 502;
  const rawMessage = typeof obj.message === "string" && obj.message.trim()
    ? obj.message.trim()
    : "Twelve Data returned an API error.";
  const sanitized = sanitize(rawMessage);
  const message = typeof sanitized === "string" ? sanitized : "Twelve Data returned an API error.";
  if (code === 401 || code === 403) {
    throw failure(401, "twelvedata_unauthorized", "Twelve Data rejected the API key.");
  }
  if (code === 429) {
    throw failure(429, "twelvedata_rate_limited", "Twelve Data rate limit exceeded.");
  }
  if (code === 404) {
    throw failure(404, "twelvedata_not_found", message);
  }
  if (code === 400) {
    throw failure(400, "twelvedata_bad_request", message);
  }
  throw failure(502, "twelvedata_api_error", message);
}

export function twelveDataClient(
  headers: Record<string, string>,
  request: TwelveDataRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);

  const twelveDataRequest: TwelveDataRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing.Authorization = `apikey ${apiKey}`;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    request: twelveDataRequest,
    baseUrl: TWELVE_DATA_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "twelvedata_credential_missing",
        message: "Twelve Data API key is missing. Reconnect Twelve Data with a valid API key.",
      },
      invalidEndpoint: {
        code: "twelvedata_invalid_endpoint",
        message: "Unexpected Twelve Data API endpoint.",
      },
      deadlineExceeded: {
        code: "twelvedata_deadline_exceeded",
        message: "The Twelve Data request timed out.",
      },
      inputLimit: {
        code: "twelvedata_input_limit",
        message: "The Twelve Data request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "twelvedata_output_limit",
        message: "Twelve Data response exceeded 4 MiB. Pass a smaller outputsize.",
      },
      outcomeUnknown: {
        code: "twelvedata_outcome_unknown",
        transportMessage: () => "Twelve Data did not return a result.",
        serverErrorMessage: "Twelve Data reported a server error.",
        interruptedMessage: "Twelve Data response was interrupted.",
        unparseableWriteMessage: "Twelve Data returned an unreadable response.",
      },
      invalidResponse: {
        code: "twelvedata_invalid_response",
        message: "Twelve Data returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "twelvedata_unauthorized", "Twelve Data rejected the API key.");
        }
        if (status === 404) return failure(404, "twelvedata_not_found", "Twelve Data resource was not found.");
        if (status === 429) return failure(429, "twelvedata_rate_limited", "Twelve Data rate limit exceeded.");
        if (status === 400 || status === 422) {
          return failure(status, "twelvedata_bad_request", "Twelve Data rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "twelvedata_http_error", `Twelve Data returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/api_usage", method: "GET" });
    checkApiError(res.body, transport.sanitize);
    const body = record(res.body);
    if (typeof body.plan_limit !== "number") {
      throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data api_usage probe response.");
    }
    return transport.sanitize({
      connected: true,
      planCategory: typeof body.plan_category === "string" ? body.plan_category : null,
      currentUsage: typeof body.current_usage === "number" ? body.current_usage : null,
      planLimit: body.plan_limit,
      dailyUsage: typeof body.daily_usage === "number" ? body.daily_usage : null,
      planDailyLimit: typeof body.plan_daily_limit === "number" ? body.plan_daily_limit : null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "twelvedata_get_quote": {
        const args = assertPlainObject(parameters, ["symbol", "exchange", "interval"]);
        const symbol = requireSymbol(args.symbol);
        const exchange = optionalExchange(args.exchange);
        const interval = args.interval !== undefined ? requireNonEmptyString(args.interval, "interval", 16) : undefined;
        if (interval !== undefined && !VALID_INTERVALS.has(interval)) {
          throw failure(422, "twelvedata_invalid_input", "interval must be a supported Twelve Data bar interval.");
        }
        const res = await transport.send({ path: "/quote", method: "GET", query: { symbol, exchange, interval } });
        checkApiError(res.body, transport.sanitize);
        const q = record(res.body);
        if (typeof q.symbol !== "string") {
          throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data quote payload.");
        }
        const ft = record(q.fifty_two_week);
        result = {
          symbol: q.symbol,
          name: typeof q.name === "string" ? q.name : null,
          exchange: typeof q.exchange === "string" ? q.exchange : null,
          micCode: typeof q.mic_code === "string" ? q.mic_code : null,
          currency: typeof q.currency === "string" ? q.currency : null,
          datetime: typeof q.datetime === "string" ? q.datetime : null,
          open: typeof q.open === "string" ? q.open : null,
          high: typeof q.high === "string" ? q.high : null,
          low: typeof q.low === "string" ? q.low : null,
          close: typeof q.close === "string" ? q.close : null,
          previousClose: typeof q.previous_close === "string" ? q.previous_close : null,
          change: typeof q.change === "string" ? q.change : null,
          percentChange: typeof q.percent_change === "string" ? q.percent_change : null,
          volume: typeof q.volume === "string" ? q.volume : null,
          isMarketOpen: typeof q.is_market_open === "boolean" ? q.is_market_open : null,
          fiftyTwoWeekLow: typeof ft.low === "string" ? ft.low : null,
          fiftyTwoWeekHigh: typeof ft.high === "string" ? ft.high : null,
        };
        break;
      }

      case "twelvedata_get_price": {
        const args = assertPlainObject(parameters, ["symbol", "exchange"]);
        const symbol = requireSymbol(args.symbol);
        const exchange = optionalExchange(args.exchange);
        const res = await transport.send({ path: "/price", method: "GET", query: { symbol, exchange } });
        checkApiError(res.body, transport.sanitize);
        const body = record(res.body);
        if (typeof body.price !== "string") {
          throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data price payload.");
        }
        result = { symbol, exchange: exchange ?? null, price: body.price };
        break;
      }

      case "twelvedata_get_time_series": {
        const args = assertPlainObject(parameters, ["symbol", "interval", "exchange", "outputsize", "startDate", "endDate"]);
        const symbol = requireSymbol(args.symbol);
        const interval = requireNonEmptyString(args.interval, "interval", 16);
        if (!VALID_INTERVALS.has(interval)) {
          throw failure(422, "twelvedata_invalid_input", "interval must be a supported Twelve Data bar interval.");
        }
        const exchange = optionalExchange(args.exchange);
        const outputsize = optionalInt(args.outputsize, "outputsize", 1, 100) ?? 30;
        const start = args.startDate !== undefined ? parseCalendarDate(args.startDate, "startDate") : undefined;
        const end = args.endDate !== undefined ? parseCalendarDate(args.endDate, "endDate") : undefined;
        if (start && end && end.ms < start.ms) {
          throw failure(422, "twelvedata_invalid_input", "endDate must be on or after startDate.");
        }
        const res = await transport.send({
          path: "/time_series",
          method: "GET",
          query: {
            symbol,
            interval,
            exchange,
            outputsize,
            start_date: start?.iso,
            end_date: end?.iso,
          },
        });
        checkApiError(res.body, transport.sanitize);
        const body = record(res.body);
        const meta = record(body.meta);
        if (!Array.isArray(body.values)) {
          throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data time_series payload.");
        }
        result = {
          meta: {
            symbol: typeof meta.symbol === "string" ? meta.symbol : symbol,
            interval: typeof meta.interval === "string" ? meta.interval : interval,
            currency: typeof meta.currency === "string" ? meta.currency : null,
            exchange: typeof meta.exchange === "string" ? meta.exchange : null,
            exchangeTimezone: typeof meta.exchange_timezone === "string" ? meta.exchange_timezone : null,
            type: typeof meta.type === "string" ? meta.type : null,
          },
          count: body.values.length,
          values: body.values.map((v) => {
            const bar = record(v);
            return {
              datetime: typeof bar.datetime === "string" ? bar.datetime : null,
              open: typeof bar.open === "string" ? bar.open : null,
              high: typeof bar.high === "string" ? bar.high : null,
              low: typeof bar.low === "string" ? bar.low : null,
              close: typeof bar.close === "string" ? bar.close : null,
              volume: typeof bar.volume === "string" ? bar.volume : null,
            };
          }),
        };
        break;
      }

      case "twelvedata_symbol_search": {
        const args = assertPlainObject(parameters, ["symbol", "outputsize"]);
        const symbol = requireNonEmptyString(args.symbol, "symbol", 64);
        const outputsize = optionalInt(args.outputsize, "outputsize", 1, 50) ?? 15;
        const res = await transport.send({ path: "/symbol_search", method: "GET", query: { symbol, outputsize } });
        checkApiError(res.body, transport.sanitize);
        const body = record(res.body);
        if (!Array.isArray(body.data)) {
          throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data symbol_search payload.");
        }
        result = {
          count: body.data.length,
          matches: body.data.map((m) => {
            const item = record(m);
            return {
              symbol: typeof item.symbol === "string" ? item.symbol : null,
              instrumentName: typeof item.instrument_name === "string" ? item.instrument_name : null,
              exchange: typeof item.exchange === "string" ? item.exchange : null,
              micCode: typeof item.mic_code === "string" ? item.mic_code : null,
              instrumentType: typeof item.instrument_type === "string" ? item.instrument_type : null,
              country: typeof item.country === "string" ? item.country : null,
              currency: typeof item.currency === "string" ? item.currency : null,
            };
          }),
        };
        break;
      }

      case "twelvedata_get_market_state": {
        const args = assertPlainObject(parameters, ["exchange", "code", "country"]);
        const exchange = optionalExchange(args.exchange);
        const code = args.code !== undefined ? requireNonEmptyString(args.code, "code", 16) : undefined;
        if (code !== undefined && !MIC_RE.test(code)) {
          throw failure(422, "twelvedata_invalid_input", "code must be an uppercase alphanumeric exchange MIC code.");
        }
        const country = args.country !== undefined ? requireNonEmptyString(args.country, "country", 64) : undefined;
        const res = await transport.send({ path: "/market_state", method: "GET", query: { exchange, code, country } });
        checkApiError(res.body, transport.sanitize);
        if (!Array.isArray(res.body)) {
          throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data market_state payload.");
        }
        result = {
          count: res.body.length,
          exchanges: res.body.map((ex) => {
            const e = record(ex);
            return {
              name: typeof e.name === "string" ? e.name : null,
              code: typeof e.code === "string" ? e.code : null,
              country: typeof e.country === "string" ? e.country : null,
              isMarketOpen: typeof e.is_market_open === "boolean" ? e.is_market_open : null,
              timeToOpen: typeof e.time_to_open === "string" ? e.time_to_open : null,
              timeToClose: typeof e.time_to_close === "string" ? e.time_to_close : null,
            };
          }),
        };
        break;
      }

      case "twelvedata_get_api_usage": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/api_usage", method: "GET" });
        checkApiError(res.body, transport.sanitize);
        const body = record(res.body);
        if (typeof body.plan_limit !== "number") {
          throw failure(502, "twelvedata_invalid_response", "Invalid Twelve Data api_usage payload.");
        }
        result = {
          timestamp: typeof body.timestamp === "string" ? body.timestamp : null,
          planCategory: typeof body.plan_category === "string" ? body.plan_category : null,
          currentUsage: typeof body.current_usage === "number" ? body.current_usage : null,
          planLimit: body.plan_limit,
          dailyUsage: typeof body.daily_usage === "number" ? body.daily_usage : null,
          planDailyLimit: typeof body.plan_daily_limit === "number" ? body.plan_daily_limit : null,
        };
        break;
      }

      default:
        throw failure(404, "twelvedata_unknown_tool", `Unknown Twelve Data tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
