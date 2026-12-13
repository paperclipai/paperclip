import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, redactorFor, type GovernedRestRequest } from "../rest-transport.js";
import { COINGECKO_API_URL, coingeckoOperations } from "./catalog.js";
export {
  COINGECKO_API_URL,
  COINGECKO_METHODS,
  COINGECKO_TOOLS,
  coingeckoRisk,
  isCoingeckoConnection,
  isCurrentCoingeckoCatalogEntry,
} from "./catalog.js";

export type CoingeckoRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const INTERNAL_PUBLIC_PLACEHOLDER = "coingecko-public-no-auth";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

function extractOptionalDemoApiKey(headers: Record<string, string>): string | undefined {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === "x-cg-demo-api-key") {
      const trimmed = value.trim();
      if (!trimmed) continue;
      if (/[\r\n]/.test(trimmed)) {
        throw failure(422, "coingecko_credential_invalid", "CoinGecko API key contains invalid characters.");
      }
      return trimmed;
    }
  }
  return undefined;
}

export function coingeckoClient(
  headers: Record<string, string>,
  request: CoingeckoRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractOptionalDemoApiKey(headers);
  const sanitizeKey = apiKey ? redactorFor(apiKey) : (value: unknown) => value;

  const coingeckoRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        const lower = k.toLowerCase();
        if (lower !== "authorization" && lower !== "x-cg-demo-api-key") {
          outgoingHeaders[k] = v;
        }
      }
    }
    if (apiKey) {
      outgoingHeaders["x-cg-demo-api-key"] = apiKey;
    }
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${INTERNAL_PUBLIC_PLACEHOLDER}` },
    request: coingeckoRequest,
    baseUrl: COINGECKO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "coingecko_credential_missing",
        message: "CoinGecko request configuration is missing.",
      },
      invalidEndpoint: { code: "coingecko_invalid_endpoint", message: "Unexpected CoinGecko endpoint." },
      deadlineExceeded: { code: "coingecko_deadline_exceeded", message: "The CoinGecko request timed out." },
      inputLimit: { code: "coingecko_input_limit", message: "The CoinGecko request exceeds 4 MiB." },
      outputLimit: {
        code: "coingecko_output_limit",
        message: "CoinGecko's response exceeded 4 MiB. Pass a smaller perPage or fewer coin IDs.",
      },
      outcomeUnknown: {
        code: "coingecko_outcome_unknown",
        transportMessage: () => "CoinGecko did not return a result. Retry shortly.",
        serverErrorMessage: "CoinGecko reported a server error.",
        interruptedMessage: "CoinGecko's response was interrupted.",
        unparseableWriteMessage: "CoinGecko returned an unreadable response.",
      },
      invalidResponse: { code: "coingecko_invalid_response", message: "CoinGecko returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "coingecko_request_failed",
          status === 401 || status === 403
            ? "CoinGecko denied access. Verify your Demo API key or switch to the public endpoint."
            : status === 429
              ? "CoinGecko rate limited this request. Wait before retrying or configure a Demo API key."
              : status === 404
                ? "CoinGecko could not find the requested coin or resource."
                : "CoinGecko could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  async function send(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    const response = await transport.send({ path, method: "GET", query });
    return sanitizeKey(response.body);
  }

  async function probe() {
    const data = record(await send("/ping"));
    if (typeof data.gecko_says !== "string" || !data.gecko_says) {
      throw failure(502, "coingecko_invalid_response", "CoinGecko did not return a valid ping response.");
    }
    return sanitizeKey({ gecko_says: data.gecko_says });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = coingeckoOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "coingecko_tool_not_found", "CoinGecko action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "coingecko_arguments_invalid", "Invalid CoinGecko action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "coingecko_ping": {
        const data = record(await send("/ping"));
        if (typeof data.gecko_says !== "string") {
          throw failure(502, "coingecko_invalid_response", "CoinGecko did not return a valid ping response.");
        }
        result = { gecko_says: data.gecko_says };
        break;
      }
      case "coingecko_get_simple_price": {
        const raw = await send("/simple/price", {
          ids: (args.ids as string[]).join(","),
          vs_currencies: (args.vsCurrencies as string[]).join(","),
          include_market_cap: args.includeMarketCap,
          include_24hr_vol: args.include24hrVol,
          include_24hr_change: args.include24hrChange,
        });
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          throw failure(502, "coingecko_invalid_response", "CoinGecko returned an invalid price response.");
        }
        result = raw;
        break;
      }
      case "coingecko_search": {
        const raw = record(await send("/search", { query: args.query }));
        if (!Array.isArray(raw.coins)) {
          throw failure(502, "coingecko_invalid_response", "CoinGecko search did not return a coins array.");
        }
        result = {
          coins: raw.coins.slice(0, 25).map((coin) =>
            pick(coin, ["id", "name", "api_symbol", "symbol", "market_cap_rank", "thumb"]),
          ),
          categories: Array.isArray(raw.categories)
            ? raw.categories.slice(0, 10).map((cat) => pick(cat, ["id", "name"]))
            : [],
          exchanges: Array.isArray(raw.exchanges)
            ? raw.exchanges.slice(0, 10).map((ex) => pick(ex, ["id", "name", "market_type"]))
            : [],
          nfts: Array.isArray(raw.nfts)
            ? raw.nfts.slice(0, 15).map((nft) => pick(nft, ["id", "name", "symbol", "thumb"]))
            : [],
        };
        break;
      }
      case "coingecko_get_coin_markets": {
        const raw = await send("/coins/markets", {
          vs_currency: args.vsCurrency ?? "usd",
          ids: Array.isArray(args.ids) ? (args.ids as string[]).join(",") : undefined,
          category: args.category,
          order: args.order ?? "market_cap_desc",
          per_page: args.perPage ?? 20,
          page: args.page ?? 1,
        });
        if (!Array.isArray(raw)) {
          throw failure(502, "coingecko_invalid_response", "CoinGecko markets endpoint did not return an array.");
        }
        result = {
          markets: raw.map((item) =>
            pick(item, [
              "id",
              "symbol",
              "name",
              "current_price",
              "market_cap",
              "market_cap_rank",
              "total_volume",
              "high_24h",
              "low_24h",
              "price_change_percentage_24h",
              "circulating_supply",
              "last_updated",
            ]),
          ),
        };
        break;
      }
      case "coingecko_get_coin": {
        const raw = record(
          await send(`/coins/${encodeURIComponent(String(args.id))}`, {
            localization: args.localization ?? false,
            tickers: args.tickers ?? false,
            market_data: args.marketData ?? true,
            community_data: args.communityData ?? false,
            developer_data: args.developerData ?? false,
            sparkline: false,
          }),
        );
        if (typeof raw.id !== "string" || !raw.id) {
          throw failure(502, "coingecko_invalid_response", "CoinGecko did not return a valid coin record.");
        }
        const marketData = record(raw.market_data);
        const description = record(raw.description);
        const links = record(raw.links);
        const localization = args.localization ? record(raw.localization) : undefined;
        const communityData = args.communityData ? record(raw.community_data) : undefined;
        const developerData = args.developerData ? record(raw.developer_data) : undefined;
        result = {
          id: raw.id,
          symbol: raw.symbol,
          name: raw.name,
          categories: Array.isArray(raw.categories) ? raw.categories : [],
          market_cap_rank: raw.market_cap_rank ?? null,
          description_en: typeof description.en === "string" ? description.en.slice(0, 1200) : null,
          homepage: Array.isArray(links.homepage) ? links.homepage.filter(Boolean).slice(0, 3) : [],
          market_data: Object.keys(marketData).length
            ? pick(marketData, [
                "current_price",
                "market_cap",
                "total_volume",
                "price_change_percentage_24h",
                "price_change_percentage_7d",
                "price_change_percentage_30d",
                "circulating_supply",
                "total_supply",
                "max_supply",
              ])
            : undefined,
          localization:
            localization && Object.keys(localization).length
              ? Object.fromEntries(Object.entries(localization).slice(0, 25))
              : undefined,
          tickers:
            args.tickers && Array.isArray(raw.tickers)
              ? raw.tickers.slice(0, 20).map((ticker) => {
                  const t = record(ticker);
                  const market = record(t.market);
                  return {
                    base: t.base,
                    target: t.target,
                    market: typeof market.name === "string" ? market.name : undefined,
                    last: t.last,
                    volume: t.volume,
                    trust_score: t.trust_score,
                    trade_url: t.trade_url,
                  };
                })
              : undefined,
          community_data:
            communityData && Object.keys(communityData).length
              ? pick(communityData, [
                  "facebook_likes",
                  "reddit_average_posts_48h",
                  "reddit_average_comments_48h",
                  "reddit_subscribers",
                  "reddit_accounts_active_48h",
                  "telegram_channel_user_count",
                ])
              : undefined,
          developer_data:
            developerData && Object.keys(developerData).length
              ? pick(developerData, [
                  "forks",
                  "stars",
                  "subscribers",
                  "total_issues",
                  "closed_issues",
                  "pull_requests_merged",
                  "pull_request_contributors",
                  "commit_count_4_weeks",
                ])
              : undefined,
          last_updated: raw.last_updated ?? null,
        };
        break;
      }
      case "coingecko_get_trending": {
        const raw = record(await send("/search/trending"));
        if (!Array.isArray(raw.coins)) {
          throw failure(502, "coingecko_invalid_response", "CoinGecko trending endpoint did not return a coins array.");
        }
        result = {
          coins: raw.coins.slice(0, 15).map((entry) => {
            const item = record(record(entry).item);
            return pick(item, ["id", "coin_id", "name", "symbol", "market_cap_rank", "score", "slug"]);
          }),
          nfts: Array.isArray(raw.nfts)
            ? raw.nfts.slice(0, 15).map((nft) =>
                pick(nft, [
                  "id",
                  "name",
                  "symbol",
                  "floor_price_in_native_currency",
                  "floor_price_24h_percentage_change",
                  "thumb",
                ]),
              )
            : [],
          categories: Array.isArray(raw.categories)
            ? raw.categories.slice(0, 10).map((cat) => pick(cat, ["id", "name", "slug", "coins_count"]))
            : [],
        };
        break;
      }
      case "coingecko_get_global": {
        const raw = record(await send("/global"));
        const data = record(raw.data);
        if (typeof data.active_cryptocurrencies !== "number") {
          throw failure(502, "coingecko_invalid_response", "CoinGecko global endpoint did not return market statistics.");
        }
        result = pick(data, [
          "active_cryptocurrencies",
          "markets",
          "total_market_cap",
          "total_volume",
          "market_cap_percentage",
          "market_cap_change_percentage_24h_usd",
          "updated_at",
        ]);
        break;
      }
      default:
        throw failure(404, "coingecko_tool_not_found", "CoinGecko action not found.");
    }
    return sanitizeKey(result);
  }

  return { probe, invoke };
}
