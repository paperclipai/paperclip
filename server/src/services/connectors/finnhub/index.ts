import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { FINNHUB_API_URL, finnhubOperations } from "./catalog.js";
export {
  FINNHUB_API_URL,
  FINNHUB_METHOD,
  FINNHUB_TOOLS,
  finnhubRisk,
  isCurrentFinnhubCatalogEntry,
  isFinnhubConnection,
} from "./catalog.js";

export type FinnhubRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function summarizeArticle(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  return {
    id: typeof row.id === "number" ? row.id : null,
    category: typeof row.category === "string" ? row.category : null,
    datetime: typeof row.datetime === "number" ? row.datetime : null,
    headline: typeof row.headline === "string" ? row.headline : null,
    source: typeof row.source === "string" ? row.source : null,
    summary: typeof row.summary === "string" ? row.summary : null,
    url: typeof row.url === "string" ? row.url : null,
    related: typeof row.related === "string" ? row.related : null,
  };
}

export function finnhubClient(
  headers: Record<string, string>,
  request: FinnhubRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "finnhub_credential_missing",
    message: "Reconnect Finnhub to restore its API key.",
  });

  const wireRequest: FinnhubRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.delete("Authorization");
    nextHeaders.set("X-Finnhub-Token", token);
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: FINNHUB_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "finnhub_credential_missing",
        message: "Reconnect Finnhub to restore its API key.",
      },
      invalidEndpoint: { code: "finnhub_invalid_endpoint", message: "Unexpected Finnhub endpoint." },
      deadlineExceeded: { code: "finnhub_deadline_exceeded", message: "The Finnhub request timed out." },
      inputLimit: { code: "finnhub_input_limit", message: "The Finnhub request exceeds 4 MiB." },
      outputLimit: { code: "finnhub_output_limit", message: "Finnhub's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "finnhub_outcome_unknown",
        transportMessage: () => "Finnhub did not return a result. Retry when ready.",
        serverErrorMessage: "Finnhub reported a server error.",
        interruptedMessage: "Finnhub's response was interrupted.",
        unparseableWriteMessage: "Finnhub returned an unreadable response.",
      },
      invalidResponse: { code: "finnhub_invalid_response", message: "Finnhub returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "finnhub_request_failed",
          status === 401 || status === 403
            ? "Finnhub denied access. Check your API key and plan tier, then reconnect."
            : status === 429
              ? "Finnhub rate limited this request (60 calls/min on Free tier). Wait before retrying."
              : "Finnhub could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function probe() {
    const response = await transport.send({
      path: "/stock/market-status",
      method: "GET",
      query: { exchange: "US" },
    });
    const body = record(response.body);
    if (!body || typeof body.exchange !== "string" || typeof body.isOpen !== "boolean") {
      throw failure(502, "finnhub_invalid_response", "Finnhub did not return a valid market status.");
    }
    return sanitize({
      exchange: body.exchange,
      isOpen: body.isOpen,
      timezone: typeof body.timezone === "string" ? body.timezone : null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = finnhubOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "finnhub_tool_not_found", "Finnhub action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "finnhub_arguments_invalid", "Invalid Finnhub action arguments.");
    const args = parsed.data as Record<string, unknown>;

    let result: unknown;
    switch (name) {
      case "finnhub_get_quote": {
        const symbol = String(args.symbol).toUpperCase();
        const response = await transport.send({ path: "/quote", method: "GET", query: { symbol } });
        const body = record(response.body);
        if (!body || typeof body.c !== "number") {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid quote payload.");
        }
        result = {
          symbol,
          currentPrice: body.c,
          change: typeof body.d === "number" ? body.d : null,
          percentChange: typeof body.dp === "number" ? body.dp : null,
          high: typeof body.h === "number" ? body.h : null,
          low: typeof body.l === "number" ? body.l : null,
          open: typeof body.o === "number" ? body.o : null,
          previousClose: typeof body.pc === "number" ? body.pc : null,
          timestamp: typeof body.t === "number" ? body.t : null,
        };
        break;
      }
      case "finnhub_get_company_profile": {
        const symbol = String(args.symbol).toUpperCase();
        const response = await transport.send({ path: "/stock/profile2", method: "GET", query: { symbol } });
        const body = record(response.body);
        if (!body) {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid company profile payload.");
        }
        result = {
          symbol,
          found: typeof body.ticker === "string" && body.ticker.length > 0,
          ticker: typeof body.ticker === "string" ? body.ticker : null,
          name: typeof body.name === "string" ? body.name : null,
          country: typeof body.country === "string" ? body.country : null,
          currency: typeof body.currency === "string" ? body.currency : null,
          exchange: typeof body.exchange === "string" ? body.exchange : null,
          ipo: typeof body.ipo === "string" ? body.ipo : null,
          marketCapitalization: typeof body.marketCapitalization === "number" ? body.marketCapitalization : null,
          shareOutstanding: typeof body.shareOutstanding === "number" ? body.shareOutstanding : null,
          finnhubIndustry: typeof body.finnhubIndustry === "string" ? body.finnhubIndustry : null,
          weburl: typeof body.weburl === "string" ? body.weburl : null,
          logo: typeof body.logo === "string" ? body.logo : null,
        };
        break;
      }
      case "finnhub_search_symbols": {
        const query: Record<string, unknown> = { q: String(args.query) };
        if (typeof args.exchange === "string") query.exchange = args.exchange.toUpperCase();
        const response = await transport.send({ path: "/search", method: "GET", query });
        const body = record(response.body);
        if (!body || !Array.isArray(body.result)) {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid search payload.");
        }
        const results = body.result.map((entry) => {
          const item = record(entry) ?? {};
          return {
            symbol: typeof item.symbol === "string" ? item.symbol : null,
            displaySymbol: typeof item.displaySymbol === "string" ? item.displaySymbol : null,
            description: typeof item.description === "string" ? item.description : null,
            type: typeof item.type === "string" ? item.type : null,
          };
        });
        result = {
          count: typeof body.count === "number" ? body.count : results.length,
          results,
        };
        break;
      }
      case "finnhub_get_market_status": {
        const exchange = String(args.exchange ?? "US").toUpperCase();
        const response = await transport.send({ path: "/stock/market-status", method: "GET", query: { exchange } });
        const body = record(response.body);
        if (!body || typeof body.isOpen !== "boolean") {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid market status payload.");
        }
        result = {
          exchange: typeof body.exchange === "string" ? body.exchange : exchange,
          isOpen: body.isOpen,
          holiday: typeof body.holiday === "string" ? body.holiday : null,
          session: typeof body.session === "string" ? body.session : null,
          timezone: typeof body.timezone === "string" ? body.timezone : null,
          timestamp: typeof body.t === "number" ? body.t : null,
        };
        break;
      }
      case "finnhub_list_company_news": {
        const symbol = String(args.symbol).toUpperCase();
        const from = String(args.from);
        const to = String(args.to);
        if (from > to) {
          throw failure(422, "finnhub_arguments_invalid", "from date must be on or before to date.");
        }
        const response = await transport.send({
          path: "/company-news",
          method: "GET",
          query: { symbol, from, to },
        });
        if (!Array.isArray(response.body)) {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid company news payload.");
        }
        const articles = response.body.map(summarizeArticle);
        result = { symbol, from, to, count: articles.length, articles };
        break;
      }
      case "finnhub_list_market_news": {
        const category = String(args.category ?? "general");
        const query: Record<string, unknown> = { category };
        if (typeof args.minId === "number") query.minId = args.minId;
        const response = await transport.send({ path: "/news", method: "GET", query });
        if (!Array.isArray(response.body)) {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid market news payload.");
        }
        const articles = response.body.map(summarizeArticle);
        let maxId: number | null = null;
        for (const article of articles) {
          if (typeof article.id === "number" && (maxId === null || article.id > maxId)) {
            maxId = article.id;
          }
        }
        result = {
          category,
          count: articles.length,
          lastId: maxId,
          articles,
        };
        break;
      }
      case "finnhub_get_recommendation_trends": {
        const symbol = String(args.symbol).toUpperCase();
        const response = await transport.send({ path: "/stock/recommendation", method: "GET", query: { symbol } });
        if (!Array.isArray(response.body)) {
          throw failure(502, "finnhub_invalid_response", "Finnhub returned an invalid recommendation trends payload.");
        }
        const trends = response.body.map((entry) => {
          const row = record(entry) ?? {};
          return {
            period: typeof row.period === "string" ? row.period : null,
            strongBuy: typeof row.strongBuy === "number" ? row.strongBuy : null,
            buy: typeof row.buy === "number" ? row.buy : null,
            hold: typeof row.hold === "number" ? row.hold : null,
            sell: typeof row.sell === "number" ? row.sell : null,
            strongSell: typeof row.strongSell === "number" ? row.strongSell : null,
          };
        });
        result = { symbol, count: trends.length, trends };
        break;
      }
      default:
        throw failure(404, "finnhub_tool_not_found", "Finnhub action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
