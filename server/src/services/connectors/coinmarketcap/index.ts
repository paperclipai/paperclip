import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { COINMARKETCAP_API_URL, COINMARKETCAP_TOOL_BY_NAME } from "./catalog.js";
export {
  COINMARKETCAP_API_URL,
  COINMARKETCAP_METHOD,
  COINMARKETCAP_TOOLS,
  coinmarketcapRisk,
  isCoinmarketcapConnection,
  isCurrentCoinmarketcapCatalogEntry,
} from "./catalog.js";

export type CoinmarketcapRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function extractCmcApiKey(headers: Record<string, string>): string {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-cmc_pro_api_key");
  const raw = entry?.[1]?.trim() ?? "";
  if (!raw || /[\r\n]/.test(raw)) {
    throw new HttpError(422, "CoinMarketCap connection is missing a valid X-CMC_PRO_API_KEY credential.", {
      code: "coinmarketcap_credential_missing",
    });
  }
  return raw;
}

function cmcHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, "CoinMarketCap rejected the connected API key or plan lacks endpoint access.", {
      code: "coinmarketcap_auth_failed",
    });
  }
  if (status === 429) {
    return new HttpError(429, "CoinMarketCap rate or credit limit exceeded. Retry after backing off.", {
      code: "coinmarketcap_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `CoinMarketCap rejected the request (HTTP ${status}).`, {
      code: "coinmarketcap_bad_request",
    });
  }
  return new HttpError(502, `CoinMarketCap returned an upstream server error (HTTP ${status}).`, {
    code: "coinmarketcap_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `CoinMarketCap returned an unexpected non-object payload for ${context}.`, {
      code: "coinmarketcap_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertDataEnvelope(value: unknown, context: string): Record<string, unknown> {
  const obj = assertObject(value, context);
  if (!("data" in obj)) {
    throw new HttpError(502, `CoinMarketCap response for ${context} is missing the data field.`, {
      code: "coinmarketcap_invalid_response",
    });
  }
  return obj;
}

export function coinmarketcapClient(
  headers: Record<string, string>,
  request: CoinmarketcapRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const apiKey = extractCmcApiKey(headers);
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("authorization");
    outHeaders.set("X-CMC_PRO_API_KEY", apiKey);
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    baseUrl: COINMARKETCAP_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "coinmarketcap_credential_missing",
        message: "CoinMarketCap connection is missing a valid X-CMC_PRO_API_KEY credential.",
      },
      invalidEndpoint: {
        code: "coinmarketcap_invalid_endpoint",
        message: "CoinMarketCap request path escaped the pinned pro-api.coinmarketcap.com/v1 endpoint.",
      },
      deadlineExceeded: {
        code: "coinmarketcap_deadline_exceeded",
        message: "CoinMarketCap request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "coinmarketcap_input_limit",
        message: "CoinMarketCap request exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "coinmarketcap_output_limit",
        message: "CoinMarketCap response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "coinmarketcap_outcome_unknown",
        transportMessage: () => "CoinMarketCap request failed due to a network transport error.",
        serverErrorMessage: "CoinMarketCap returned an upstream 5xx error.",
        interruptedMessage: "CoinMarketCap response was interrupted before completion.",
        unparseableWriteMessage: "CoinMarketCap returned an unparseable response.",
      },
      invalidResponse: {
        code: "coinmarketcap_invalid_response",
        message: "CoinMarketCap returned an invalid JSON response.",
      },
      httpError: cmcHttpError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/key/info", method: "GET" });
      const env = assertDataEnvelope(res.body, "key_info");
      const data = assertObject(env.data, "key_info.data");
      return transport.sanitize({ ok: true, plan: data.plan ?? null, usage: data.usage ?? null });
    },
    async invoke(toolName: string, args: unknown) {
      const op = COINMARKETCAP_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown CoinMarketCap tool: ${toolName}`, {
          code: "coinmarketcap_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new HttpError(400, `Invalid arguments for ${toolName}: ${parsed.error.message}`, {
          code: "coinmarketcap_invalid_arguments",
        });
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "coinmarketcap_get_key_info": {
          const res = await transport.send({ path: "/key/info", method: "GET" });
          const env = assertDataEnvelope(res.body, "get_key_info");
          return transport.sanitize({ data: assertObject(env.data, "get_key_info.data"), status: env.status ?? null });
        }
        case "coinmarketcap_list_listings": {
          const query: Record<string, unknown> = {
            limit: input.limit ?? 10,
            start: input.start ?? 1,
          };
          if (input.convert !== undefined) query.convert = String(input.convert).toUpperCase();
          if (input.sort !== undefined) query.sort = input.sort;
          const res = await transport.send({ path: "/cryptocurrency/listings/latest", method: "GET", query });
          const env = assertDataEnvelope(res.body, "list_listings");
          if (!Array.isArray(env.data)) {
            throw new HttpError(502, "CoinMarketCap returned a non-array listings payload.", {
              code: "coinmarketcap_invalid_response",
            });
          }
          return transport.sanitize({ listings: env.data, count: env.data.length, status: env.status ?? null });
        }
        case "coinmarketcap_get_quotes": {
          const query: Record<string, unknown> = {};
          if (input.symbol !== undefined) query.symbol = String(input.symbol).toUpperCase();
          if (input.slug !== undefined) query.slug = String(input.slug).toLowerCase();
          if (input.id !== undefined) query.id = input.id;
          if (input.convert !== undefined) query.convert = String(input.convert).toUpperCase();
          const res = await transport.send({ path: "/cryptocurrency/quotes/latest", method: "GET", query });
          const env = assertDataEnvelope(res.body, "get_quotes");
          return transport.sanitize({ quotes: assertObject(env.data, "get_quotes.data"), status: env.status ?? null });
        }
        case "coinmarketcap_get_metadata": {
          const query: Record<string, unknown> = {};
          if (input.symbol !== undefined) query.symbol = String(input.symbol).toUpperCase();
          if (input.slug !== undefined) query.slug = String(input.slug).toLowerCase();
          if (input.id !== undefined) query.id = input.id;
          const res = await transport.send({ path: "/cryptocurrency/info", method: "GET", query });
          const env = assertDataEnvelope(res.body, "get_metadata");
          return transport.sanitize({ metadata: assertObject(env.data, "get_metadata.data"), status: env.status ?? null });
        }
        case "coinmarketcap_list_map": {
          const query: Record<string, unknown> = {};
          if (input.symbol !== undefined) query.symbol = String(input.symbol).toUpperCase();
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.start !== undefined) query.start = input.start;
          const res = await transport.send({ path: "/cryptocurrency/map", method: "GET", query });
          const env = assertDataEnvelope(res.body, "list_map");
          if (!Array.isArray(env.data)) {
            throw new HttpError(502, "CoinMarketCap returned a non-array map payload.", {
              code: "coinmarketcap_invalid_response",
            });
          }
          return transport.sanitize({ entries: env.data, count: env.data.length, status: env.status ?? null });
        }
        case "coinmarketcap_get_global_metrics": {
          const query: Record<string, unknown> = {};
          if (input.convert !== undefined) query.convert = String(input.convert).toUpperCase();
          const res = await transport.send({ path: "/global-metrics/quotes/latest", method: "GET", query });
          const env = assertDataEnvelope(res.body, "get_global_metrics");
          return transport.sanitize({
            metrics: assertObject(env.data, "get_global_metrics.data"),
            status: env.status ?? null,
          });
        }
        case "coinmarketcap_convert_price": {
          const query: Record<string, unknown> = {
            amount: input.amount,
            convert: String(input.convert).toUpperCase(),
          };
          if (input.symbol !== undefined) query.symbol = String(input.symbol).toUpperCase();
          if (input.id !== undefined) query.id = input.id;
          const res = await transport.send({ path: "/tools/price-conversion", method: "GET", query });
          const env = assertDataEnvelope(res.body, "convert_price");
          return transport.sanitize({ conversion: env.data, status: env.status ?? null });
        }
        default:
          throw new HttpError(404, `Unknown CoinMarketCap tool: ${toolName}`, {
            code: "coinmarketcap_unknown_tool",
          });
      }
    },
  };
}
