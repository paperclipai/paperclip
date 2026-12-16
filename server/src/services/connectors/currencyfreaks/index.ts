import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  CURRENCYFREAKS_API_URL,
  CURRENCYFREAKS_METHOD,
  CURRENCYFREAKS_TOOLS,
  currencyfreaksOperation,
  currencyfreaksRisk,
  isCurrentCurrencyFreaksCatalogEntry,
} from "./catalog.js";

export {
  CURRENCYFREAKS_API_URL,
  CURRENCYFREAKS_METHOD,
  CURRENCYFREAKS_TOOLS,
  currencyfreaksRisk,
  isCurrentCurrencyFreaksCatalogEntry,
};

type FetchRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseRate(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if ((lower === "authorization" || lower === "x-api-key") && value.trim()) {
      const trimmed = value.trim();
      return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
    }
  }
  throw failure(401, "currencyfreaks_missing_key", "CurrencyFreaks API key is required.");
}

function redactKeyInValue(value: unknown, apiKey: string): unknown {
  if (!apiKey) return value;
  const encoded = encodeURIComponent(apiKey);
  const redactStr = (s: string): string => {
    let out = s.split(apiKey).join("[redacted]");
    if (encoded !== apiKey) out = out.split(encoded).join("[redacted]");
    return out;
  };
  if (typeof value === "string") return redactStr(value);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, apiKey));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactKeyInValue(v, apiKey);
    }
    return out;
  }
  return value;
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw failure(502, "currencyfreaks_invalid_response", `CurrencyFreaks returned an invalid ${label} payload.`);
  }
  return value;
}

export function isCurrencyFreaksConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config;
  if (!cfg || typeof cfg !== "object") return false;
  const rawUrl = typeof cfg.url === "string"
    ? cfg.url.trim().replace(/\/+$/, "")
    : typeof cfg.serverUrl === "string"
      ? cfg.serverUrl.trim().replace(/\/+$/, "")
      : "";
  const template = typeof cfg.sourceTemplateKey === "string" ? cfg.sourceTemplateKey : "";
  const method = typeof cfg.connectionMethodKey === "string"
    ? cfg.connectionMethodKey
    : typeof cfg.methodKey === "string"
      ? cfg.methodKey
      : "";
  if (rawUrl !== CURRENCYFREAKS_API_URL) return false;
  if (template && template !== "currencyfreaks") return false;
  if (method && method !== CURRENCYFREAKS_METHOD) return false;
  return true;
}

export function currencyfreaksClient(
  headers: Record<string, string>,
  request: FetchRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);

  const wrappedRequest: FetchRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    reqHeaders.delete("Authorization");
    reqHeaders.set("Accept", "application/json");
    const parsedUrl = new URL(url);
    if (parsedUrl.pathname.startsWith("/v2.0/rates/")) {
      parsedUrl.searchParams.set("apikey", apiKey);
    }
    return request(parsedUrl.toString(), { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: CURRENCYFREAKS_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: { code: "currencyfreaks_missing_key", message: "CurrencyFreaks API key is required." },
      invalidEndpoint: { code: "currencyfreaks_invalid_endpoint", message: "CurrencyFreaks request URL is outside the allowed origin." },
      deadlineExceeded: { code: "currencyfreaks_deadline_exceeded", message: "CurrencyFreaks request timed out." },
      inputLimit: { code: "currencyfreaks_input_limit", message: "CurrencyFreaks request payload exceeds the size limit." },
      outputLimit: { code: "currencyfreaks_output_limit", message: "CurrencyFreaks response exceeds the 4 MiB size limit." },
      outcomeUnknown: {
        code: "currencyfreaks_outcome_unknown",
        transportMessage: () => "CurrencyFreaks request failed due to a transport error.",
        serverErrorMessage: "CurrencyFreaks returned a server error.",
        interruptedMessage: "CurrencyFreaks request was interrupted.",
        unparseableWriteMessage: "CurrencyFreaks returned an unparseable response.",
      },
      invalidResponse: { code: "currencyfreaks_invalid_response", message: "CurrencyFreaks returned an invalid response payload." },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "currencyfreaks_auth_failed", `CurrencyFreaks rejected the API key (HTTP ${status}).`);
        }
        if (status === 404) {
          return failure(404, "currencyfreaks_not_found", "CurrencyFreaks resource was not found.");
        }
        if (status === 429) {
          return failure(429, "currencyfreaks_rate_limited", "CurrencyFreaks rate limit exceeded.");
        }
        return failure(status >= 500 ? 502 : status, "currencyfreaks_http_error", `CurrencyFreaks returned HTTP ${status}.`);
      },
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKeyInValue(value, apiKey)) as T;
  }

  async function sendRead(path: string): Promise<unknown> {
    try {
      const res = await transport.send({ method: "GET", path });
      return res.body;
    } catch (err) {
      if (err instanceof HttpError) {
        const code = typeof (err.details as { code?: unknown } | undefined)?.code === "string"
          ? (err.details as { code: string }).code
          : "currencyfreaks_request_failed";
        throw failure(err.status, code, redactKeyInValue(err.message, apiKey) as string);
      }
      if (err instanceof Error) {
        throw failure(502, "currencyfreaks_request_failed", redactKeyInValue(err.message, apiKey) as string);
      }
      throw failure(502, "currencyfreaks_request_failed", "CurrencyFreaks request failed.");
    }
  }

  return {
    async probe() {
      const body = expectObject(await sendRead("/v2.0/rates/latest?symbols=EUR"), "latest rates");
      const base = optionalString(body.base);
      if (!base || !isPlainObject(body.rates) || Object.keys(body.rates).length === 0) {
        throw failure(502, "currencyfreaks_invalid_response", "CurrencyFreaks probe response is missing base or rates.");
      }
      return sanitize({
        ok: true,
        base,
        date: optionalString(body.date),
      });
    },

    async invoke(name: string, parameters: unknown) {
      const op = currencyfreaksOperation(name);
      if (!op) {
        throw failure(404, "currencyfreaks_unknown_tool", `Unknown CurrencyFreaks tool: ${name}`);
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw failure(422, "currencyfreaks_invalid_arguments", msg);
      }
      const args = parsed.data as Record<string, unknown>;

      switch (op.name) {
        case "currencyfreaks_get_latest_rates": {
          const params = new URLSearchParams();
          if (typeof args.base === "string") params.set("base", args.base.toUpperCase());
          if (Array.isArray(args.symbols) && args.symbols.length > 0) {
            const unique = [...new Set((args.symbols as string[]).map((s) => s.toUpperCase()))];
            params.set("symbols", unique.join(","));
          }
          const qs = params.toString();
          const body = expectObject(await sendRead(`/v2.0/rates/latest${qs ? `?${qs}` : ""}`), "latest rates");
          const base = optionalString(body.base);
          if (!base || !isPlainObject(body.rates)) {
            throw failure(502, "currencyfreaks_invalid_response", "CurrencyFreaks latest rates response is missing base or rates.");
          }
          const rates: Record<string, number> = {};
          for (const [code, rawVal] of Object.entries(body.rates)) {
            const num = parseRate(rawVal);
            if (num !== null) rates[code] = num;
          }
          return sanitize({
            date: optionalString(body.date),
            base,
            count: Object.keys(rates).length,
            rates,
          });
        }

        case "currencyfreaks_convert_currency": {
          const from = (args.from as string).toUpperCase();
          const to = (args.to as string).toUpperCase();
          const amount = args.amount as number;
          const symbols = [...new Set([from, to])];
          const params = new URLSearchParams({ symbols: symbols.join(",") });
          const body = expectObject(await sendRead(`/v2.0/rates/latest?${params.toString()}`), "latest rates");
          const base = optionalString(body.base);
          if (!base || !isPlainObject(body.rates)) {
            throw failure(502, "currencyfreaks_invalid_response", "CurrencyFreaks conversion response is missing base or rates.");
          }
          const fromRate = from === base.toUpperCase() ? 1 : parseRate(body.rates[from]);
          const toRate = to === base.toUpperCase() ? 1 : parseRate(body.rates[to]);
          if (fromRate === null || toRate === null) {
            throw failure(404, "currencyfreaks_currency_not_found", `Missing exchange rate for ${fromRate === null ? from : to}.`);
          }
          const rate = toRate / fromRate;
          const convertedAmount = amount * rate;
          return sanitize({
            date: optionalString(body.date),
            base,
            from,
            to,
            amount,
            rate,
            convertedAmount,
          });
        }

        case "currencyfreaks_list_supported_currencies": {
          const query = typeof args.query === "string" ? args.query.toLowerCase() : undefined;
          const statusFilter = typeof args.status === "string" ? args.status : undefined;
          const limit = (args.limit as number | undefined) ?? 25;
          const offset = (args.offset as number | undefined) ?? 0;
          const body = expectObject(await sendRead("/v2.0/supported-currencies"), "supported currencies");
          if (!isPlainObject(body.supportedCurrenciesMap)) {
            throw failure(502, "currencyfreaks_invalid_response", "CurrencyFreaks supported-currencies response is missing supportedCurrenciesMap.");
          }
          const matched: Array<Record<string, unknown>> = [];
          for (const entry of Object.values(body.supportedCurrenciesMap)) {
            if (!isPlainObject(entry)) continue;
            const code = optionalString(entry.currencyCode);
            const currencyName = optionalString(entry.currencyName);
            const countryName = optionalString(entry.countryName);
            const status = optionalString(entry.status);
            if (!code) continue;
            if (statusFilter && status !== statusFilter) continue;
            if (query) {
              const hay = `${code} ${currencyName ?? ""} ${countryName ?? ""}`.toLowerCase();
              if (!hay.includes(query)) continue;
            }
            matched.push({
              code,
              name: currencyName,
              countryCode: optionalString(entry.countryCode),
              countryName,
              status,
            });
          }
          const page = matched.slice(offset, offset + limit);
          const hasMore = offset + page.length < matched.length;
          return sanitize({
            count: page.length,
            totalCount: matched.length,
            offset,
            hasMore,
            nextOffset: hasMore ? offset + page.length : null,
            currencies: page,
          });
        }

        case "currencyfreaks_list_currency_symbols": {
          const query = typeof args.query === "string" ? args.query.toLowerCase() : undefined;
          const limit = (args.limit as number | undefined) ?? 25;
          const offset = (args.offset as number | undefined) ?? 0;
          const body = expectObject(await sendRead("/v2.0/currency-symbols"), "currency symbols");
          if (!isPlainObject(body.currencySymbols)) {
            throw failure(502, "currencyfreaks_invalid_response", "CurrencyFreaks currency-symbols response is missing currencySymbols.");
          }
          const matched: Array<{ code: string; name: string }> = [];
          for (const [code, rawName] of Object.entries(body.currencySymbols)) {
            if (typeof rawName !== "string") continue;
            if (query && !`${code} ${rawName}`.toLowerCase().includes(query)) continue;
            matched.push({ code, name: rawName });
          }
          const page = matched.slice(offset, offset + limit);
          const hasMore = offset + page.length < matched.length;
          return sanitize({
            count: page.length,
            totalCount: matched.length,
            offset,
            hasMore,
            nextOffset: hasMore ? offset + page.length : null,
            symbols: page,
          });
        }
      }
    },
  };
}
