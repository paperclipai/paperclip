import { HttpError, notFound, unprocessable } from "../../../errors.js";
import { ToolGatewayHttpError } from "../../tool-gateway.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import { ALPHA_VANTAGE_API_URL, ALPHA_VANTAGE_METHOD, alphaVantageOperations } from "./catalog.js";

export {
  ALPHA_VANTAGE_API_URL,
  ALPHA_VANTAGE_METHOD,
  ALPHA_VANTAGE_TOOLS,
  alphaVantageRisk,
  isCurrentAlphaVantageCatalogEntry,
} from "./catalog.js";

export type AlphaVantageRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 4 * 1024 * 1024;

export function isAlphaVantageConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "alpha-vantage" &&
    connection.config.connectionMethodKey === ALPHA_VANTAGE_METHOD &&
    (connection.config.url === ALPHA_VANTAGE_API_URL ||
      connection.config.url === `${ALPHA_VANTAGE_API_URL}/` ||
      connection.config.url === `${ALPHA_VANTAGE_API_URL}/query`)
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Alpha Vantage returned an unexpected ${label} response.`, {
      code: "alpha_vantage_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function isPerSecondBurstNotice(obj: Record<string, unknown>): boolean {
  const notice =
    typeof obj.Note === "string" ? obj.Note : typeof obj.Information === "string" ? obj.Information : null;
  return Boolean(
    notice &&
      Object.keys(obj).length <= 2 &&
      /1 request per second|spreading out your free API requests/i.test(notice),
  );
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function checkAlphaVantageEnvelope(obj: Record<string, unknown>): void {
  const errorMsg = typeof obj["Error Message"] === "string" ? obj["Error Message"] : null;
  if (errorMsg) {
    if (/invalid api call|apikey|api key/i.test(errorMsg) && /api\s?key/i.test(errorMsg)) {
      throw new HttpError(401, "Alpha Vantage rejected the API key. Reconnect with a valid Alpha Vantage API key.", {
        code: "alpha_vantage_unauthorized",
      });
    }
    throw new HttpError(400, `Alpha Vantage rejected the request: ${errorMsg}`, {
      code: "alpha_vantage_bad_request",
    });
  }

  const notice =
    typeof obj.Note === "string" ? obj.Note : typeof obj.Information === "string" ? obj.Information : null;
  if (notice && Object.keys(obj).length <= 2) {
    if (/rate limit|requests per|call frequency|thank you for using alpha vantage/i.test(notice)) {
      throw new ToolGatewayHttpError(429, `Alpha Vantage rate limit reached: ${notice}`, "rate_limited", {
        code: "alpha_vantage_rate_limited",
      });
    }
    if (/invalid api key|api key/i.test(notice)) {
      throw new HttpError(401, "Alpha Vantage rejected the API key. Reconnect with a valid Alpha Vantage API key.", {
        code: "alpha_vantage_unauthorized",
      });
    }
    throw new HttpError(502, `Alpha Vantage returned a notice instead of data: ${notice}`, {
      code: "alpha_vantage_upstream_notice",
    });
  }
}

function alphaVantageHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Alpha Vantage rejected the API key.", { code: "alpha_vantage_unauthorized" });
  }
  if (status === 403) {
    return new HttpError(403, "Alpha Vantage denied access to this endpoint.", { code: "alpha_vantage_forbidden" });
  }
  if (status === 429) {
    return new HttpError(429, "Alpha Vantage rate-limited this request.", { code: "alpha_vantage_rate_limited" });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Alpha Vantage rejected the request (HTTP ${status}).`, {
      code: "alpha_vantage_bad_request",
    });
  }
  return new HttpError(502, `Alpha Vantage API failed with HTTP ${status}.`, {
    code: "alpha_vantage_upstream_error",
  });
}

export function alphaVantageClient(
  headers: Record<string, string>,
  request: AlphaVantageRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
  burstRetryDelayMs = 2_000,
) {
  const credentialError = {
    code: "alpha_vantage_credential_missing",
    message: "Reconnect Alpha Vantage with a valid API key.",
    pattern: /^Bearer [^\s\r\n]+$/,
  };
  const { token } = extractBearerAuthorization(headers, credentialError);

  const wireRequest: AlphaVantageRequest = (url, init) => {
    const parsed = new URL(url);
    if (parsed.origin !== ALPHA_VANTAGE_API_URL || parsed.pathname !== "/query") {
      throw new HttpError(400, "Alpha Vantage request resolved outside the allowed /query endpoint.", {
        code: "alpha_vantage_invalid_endpoint",
      });
    }
    parsed.searchParams.set("apikey", token);
    const wireHeaders = new Headers(init.headers);
    wireHeaders.delete("authorization");
    return request(parsed.toString(), { ...init, headers: wireHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: ALPHA_VANTAGE_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: {
        code: "alpha_vantage_invalid_endpoint",
        message: "Alpha Vantage request resolved outside the allowed origin.",
      },
      deadlineExceeded: {
        code: "alpha_vantage_deadline_exceeded",
        message: "Alpha Vantage request exceeded the execution deadline.",
      },
      inputLimit: {
        code: "alpha_vantage_input_limit",
        message: "Alpha Vantage request exceeded the maximum allowed size.",
      },
      outputLimit: {
        code: "alpha_vantage_output_limit",
        message: "Alpha Vantage response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "alpha_vantage_outcome_unknown",
        transportMessage: () => "Alpha Vantage request failed over the network.",
        serverErrorMessage: "Alpha Vantage returned a server error.",
        interruptedMessage: "Alpha Vantage request was interrupted.",
        unparseableWriteMessage: "Alpha Vantage returned an unparseable response.",
      },
      invalidResponse: {
        code: "alpha_vantage_invalid_response",
        message: "Alpha Vantage returned an invalid JSON response.",
      },
      httpError: alphaVantageHttpError,
    },
  });

  async function queryAlphaVantage(params: Record<string, string | number>, label: string) {
    for (let attempt = 0; attempt < 2; attempt++) {
      let response;
      try {
        response = await transport.send({
          method: "GET",
          path: "/query",
          query: params,
        });
      } catch (err) {
        if (err instanceof HttpError && err.status === 429) {
          throw new ToolGatewayHttpError(429, err.message, "rate_limited", {
            code: "alpha_vantage_rate_limited",
          });
        }
        throw err;
      }
      const obj = asObject(transport.sanitize(response.body), label);
      if (attempt === 0 && isPerSecondBurstNotice(obj)) {
        const remaining = deadlineAt !== undefined ? deadlineAt - Date.now() : Infinity;
        if (remaining > burstRetryDelayMs + 500) {
          await waitWithSignal(burstRetryDelayMs, signal);
          continue;
        }
      }
      checkAlphaVantageEnvelope(obj);
      return obj;
    }
    throw new ToolGatewayHttpError(
      429,
      "Alpha Vantage per-second rate limit persisted after retry.",
      "rate_limited",
      { code: "alpha_vantage_rate_limited" },
    );
  }

  async function probe() {
    const obj = await queryAlphaVantage({ function: "GLOBAL_QUOTE", symbol: "IBM" }, "global quote");
    const quote = obj["Global Quote"];
    if (!quote || typeof quote !== "object" || Array.isArray(quote) || Object.keys(quote).length === 0) {
      throw new HttpError(502, "Alpha Vantage probe did not return a valid quote.", {
        code: "alpha_vantage_invalid_response",
      });
    }
    return { ok: true, quote };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const op = alphaVantageOperations.find((entry) => entry.name === name);
    if (!op) throw notFound(`Unknown Alpha Vantage tool: ${name}`);

    const parsed = op.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw unprocessable(
        issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid Alpha Vantage arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    switch (name) {
      case "alpha_vantage_get_quote": {
        const obj = await queryAlphaVantage(
          { function: "GLOBAL_QUOTE", symbol: (args.symbol as string).toUpperCase() },
          "global quote",
        );
        return { quote: obj["Global Quote"] ?? {} };
      }
      case "alpha_vantage_search_symbols": {
        const obj = await queryAlphaVantage(
          { function: "SYMBOL_SEARCH", keywords: args.keywords as string },
          "symbol search",
        );
        const matches = Array.isArray(obj.bestMatches) ? obj.bestMatches : [];
        return { count: matches.length, matches };
      }
      case "alpha_vantage_get_daily_series": {
        const params: Record<string, string> = {
          function: "TIME_SERIES_DAILY",
          symbol: (args.symbol as string).toUpperCase(),
        };
        if (typeof args.outputsize === "string") params.outputsize = args.outputsize;
        const obj = await queryAlphaVantage(params, "daily time series");
        return {
          metaData: obj["Meta Data"] ?? null,
          timeSeries: obj["Time Series (Daily)"] ?? {},
        };
      }
      case "alpha_vantage_get_company_overview": {
        return queryAlphaVantage(
          { function: "OVERVIEW", symbol: (args.symbol as string).toUpperCase() },
          "company overview",
        );
      }
      case "alpha_vantage_get_fx_rate": {
        const obj = await queryAlphaVantage(
          {
            function: "CURRENCY_EXCHANGE_RATE",
            from_currency: (args.fromCurrency as string).toUpperCase(),
            to_currency: (args.toCurrency as string).toUpperCase(),
          },
          "exchange rate",
        );
        return { exchangeRate: obj["Realtime Currency Exchange Rate"] ?? {} };
      }
      case "alpha_vantage_get_news_sentiment": {
        const params: Record<string, string | number> = { function: "NEWS_SENTIMENT" };
        if (typeof args.tickers === "string") params.tickers = args.tickers;
        if (typeof args.topics === "string") params.topics = args.topics;
        if (typeof args.sort === "string") params.sort = args.sort;
        if (typeof args.limit === "number") params.limit = args.limit;
        const obj = await queryAlphaVantage(params, "news sentiment");
        const feed = Array.isArray(obj.feed) ? obj.feed : [];
        return {
          items: typeof obj.items === "string" ? obj.items : String(feed.length),
          feed,
        };
      }
      case "alpha_vantage_get_market_status": {
        const obj = await queryAlphaVantage({ function: "MARKET_STATUS" }, "market status");
        const markets = Array.isArray(obj.markets) ? obj.markets : [];
        return { endpoint: obj.endpoint ?? null, count: markets.length, markets };
      }
      default:
        throw notFound(`Unknown Alpha Vantage tool: ${name}`);
    }
  }

  return { probe, invoke };
}
