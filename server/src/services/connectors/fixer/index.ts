import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { FIXER_DEFAULT_URL, fixerOperations } from "./catalog.js";
export {
  FIXER_DEFAULT_URL,
  FIXER_METHOD,
  FIXER_TOOLS,
  fixerRisk,
  isCurrentFixerCatalogEntry,
  isFixerConnection,
} from "./catalog.js";

export type FixerRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_RATE_LIMIT_DELAY_MS = 5_000;
const DEFAULT_RATE_LIMIT_DELAY_MS = 1_500;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

function extractAccessKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const cleaned = v.trim().replace(/^bearer\s+/i, "").trim();
      if (cleaned) return cleaned;
    }
  }
  throw failure(401, "fixer_auth_missing", "Configure a valid Fixer API access key before using Fixer tools.");
}

function redactKeyInText(text: string, key: string): string {
  if (!key) return text;
  const encoded = encodeURIComponent(key);
  let out = text.split(key).join("[REDACTED]");
  if (encoded !== key) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function redactKeyInValue(value: unknown, key: string): unknown {
  if (typeof value === "string") return redactKeyInText(value, key);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactKeyInValue(v, key)]),
    );
  }
  return value;
}

function parseRetryAfterMs(headerValue: string | null): number | null {
  if (!headerValue || !headerValue.trim()) return DEFAULT_RATE_LIMIT_DELAY_MS;
  const trimmed = headerValue.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    return Math.ceil(Number(trimmed) * 1000);
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }
  return null;
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(502, "fixer_invalid_response", `Fixer returned a malformed ${label} payload.`);
  }
  return value as Record<string, unknown>;
}

function parseFixerEnvelope(raw: unknown, apiKey: string): Record<string, unknown> {
  const obj = expectObject(raw, "API");
  if (obj.success === false) {
    const err = record(obj.error);
    const errCode = typeof err.code === "number" ? err.code : 0;
    const rawInfo = typeof err.info === "string"
      ? err.info
      : (typeof err.type === "string" ? err.type : "Fixer API returned an error.");
    const safeInfo = redactKeyInText(rawInfo, apiKey).trim().slice(0, 240);
    if (errCode === 101 || errCode === 102) {
      throw failure(401, "fixer_auth_failed", safeInfo || "Fixer rejected the API access key.");
    }
    if (errCode === 105) {
      throw failure(403, "fixer_plan_restricted", safeInfo || "This Fixer feature requires a higher subscription plan.");
    }
    if (errCode === 104 || errCode === 106) {
      throw failure(429, "fixer_rate_limited", safeInfo || "Fixer rate limit or monthly quota reached.");
    }
    throw failure(422, "fixer_invalid_request", safeInfo);
  }
  if (obj.success !== true) {
    throw failure(502, "fixer_invalid_response", "Fixer response is missing success=true.");
  }
  return obj;
}

function parseRatesPayload(obj: Record<string, unknown>) {
  if (typeof obj.base !== "string" || !obj.base.trim()) {
    throw failure(502, "fixer_invalid_response", "Fixer rates payload is missing base currency.");
  }
  if (typeof obj.date !== "string" || !obj.date.trim()) {
    throw failure(502, "fixer_invalid_response", "Fixer rates payload is missing date.");
  }
  const rawRates = expectObject(obj.rates, "rates");
  const rates: Record<string, number> = {};
  for (const [code, value] of Object.entries(rawRates)) {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      throw failure(502, "fixer_invalid_response", `Fixer returned an invalid numeric rate for ${code}.`);
    }
    rates[code] = value;
  }
  if (Object.keys(rates).length === 0) {
    throw failure(502, "fixer_invalid_response", "Fixer returned an empty rates map.");
  }
  return {
    base: obj.base,
    date: obj.date,
    timestamp: typeof obj.timestamp === "number" ? obj.timestamp : null,
    historical: typeof obj.historical === "boolean" ? obj.historical : false,
    rates,
  };
}

export function fixerClient(
  headers: Record<string, string>,
  request: FixerRequest,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const accessKey = extractAccessKey(headers);

  const wireRequest: FixerRequest = async (url, init) => {
    const parsed = new URL(url);
    parsed.searchParams.set("access_key", accessKey);
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("authorization");
    const wireUrl = parsed.toString();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await request(wireUrl, { ...init, headers: outHeaders });
      if (response.status !== 429 || attempt === 1) return response;
      const waitMs = parseRetryAfterMs(response.headers.get("retry-after"));
      const remainingMs = deadlineAt !== undefined ? deadlineAt - Date.now() : MAX_RATE_LIMIT_DELAY_MS + 1;
      if (waitMs === null || waitMs > MAX_RATE_LIMIT_DELAY_MS || waitMs >= remainingMs) {
        return response;
      }
      await response.body?.cancel().catch(() => {});
      await sleepWithSignal(waitMs, init.signal ?? signal);
    }
    return request(wireUrl, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: FIXER_DEFAULT_URL,
    headers: { ...headers, Authorization: `Bearer ${accessKey}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_BYTES,
    errors: {
      credentialMissing: {
        code: "fixer_auth_missing",
        message: "Configure a valid Fixer API access key before using Fixer tools.",
      },
      invalidEndpoint: {
        code: "fixer_invalid_endpoint",
        message: "Unexpected Fixer endpoint.",
      },
      deadlineExceeded: {
        code: "fixer_deadline_exceeded",
        message: "The Fixer request timed out.",
      },
      inputLimit: {
        code: "fixer_input_limit",
        message: "The Fixer request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "fixer_output_limit",
        message: "Fixer response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "fixer_request_failed",
        transportMessage: () => "Fixer could not be reached. Retry once connectivity recovers.",
        serverErrorMessage: "Fixer returned an upstream server error.",
        interruptedMessage: "Fixer response was interrupted.",
        unparseableWriteMessage: "Fixer returned an unreadable response.",
      },
      invalidResponse: {
        code: "fixer_invalid_response",
        message: "Fixer returned an invalid response.",
      },
      httpError: (responseStatus) => {
        if (responseStatus === 401 || responseStatus === 403) {
          return failure(responseStatus, "fixer_auth_failed", "Fixer rejected the API access key. Check your key in Fixer Dashboard.");
        }
        if (responseStatus === 429) {
          return failure(429, "fixer_rate_limited", "Fixer rate limit or monthly quota reached. Retry later.");
        }
        const status = [400, 422].includes(responseStatus) ? 422 : 502;
        return failure(status, "fixer_request_failed", `Fixer request failed with HTTP ${responseStatus}.`);
      },
    },
  });

  const clean = (value: unknown) => transport.sanitize(redactKeyInValue(value, accessKey));

  async function getEnvelope(path: string, query?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await transport.send({ method: "GET", path, query });
    return parseFixerEnvelope(clean(res.body), accessKey);
  }

  const schemas = new Map(fixerOperations.map((op) => [op.name, op.schema]));

  function validate<T>(name: string, parameters: unknown): T {
    const schema = schemas.get(name);
    if (!schema) throw failure(404, "fixer_unknown_tool", `Unknown Fixer tool: ${name}`);
    const parsed = schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "fixer_invalid_arguments",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "),
      );
    }
    return parsed.data as T;
  }

  return {
    async probe() {
      const obj = await getEnvelope("/symbols");
      const symbols = expectObject(obj.symbols, "symbols");
      const count = Object.keys(symbols).length;
      if (count === 0) {
        throw failure(502, "fixer_invalid_response", "Fixer probe returned an empty symbols map.");
      }
      return { ok: true, symbolCount: count };
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "fixer_list_symbols": {
          const input = validate<{ search?: string; offset?: number; limit?: number }>(name, parameters);
          const obj = await getEnvelope("/symbols");
          const rawSymbols = expectObject(obj.symbols, "symbols");
          const entries = Object.entries(rawSymbols).map(([code, label]) => {
            if (typeof label !== "string" || !label.trim()) {
              throw failure(502, "fixer_invalid_response", `Fixer returned an invalid symbol name for ${code}.`);
            }
            return { code, name: label };
          });
          if (entries.length === 0) {
            throw failure(502, "fixer_invalid_response", "Fixer returned an empty symbols list.");
          }
          const q = input.search?.toLowerCase();
          const filtered = q
            ? entries.filter((e) => e.code.toLowerCase().includes(q) || e.name.toLowerCase().includes(q))
            : entries;
          const offset = input.offset ?? 0;
          const limit = input.limit ?? 50;
          const page = filtered.slice(offset, offset + limit);
          const hasMore = offset + page.length < filtered.length;
          return {
            totalCount: filtered.length,
            count: page.length,
            offset,
            limit,
            hasMore,
            nextOffset: hasMore ? offset + page.length : null,
            symbols: page,
          };
        }

        case "fixer_get_latest_rates": {
          const input = validate<{ base?: string; symbols?: string[] }>(name, parameters);
          const uniqueSymbols = input.symbols ? [...new Set(input.symbols)] : undefined;
          const obj = await getEnvelope("/latest", compact({
            base: input.base,
            symbols: uniqueSymbols?.join(","),
          }));
          return parseRatesPayload(obj);
        }

        case "fixer_get_historical_rates": {
          const input = validate<{ date: string; base?: string; symbols?: string[] }>(name, parameters);
          const uniqueSymbols = input.symbols ? [...new Set(input.symbols)] : undefined;
          const obj = await getEnvelope(`/${encodeURIComponent(input.date)}`, compact({
            base: input.base,
            symbols: uniqueSymbols?.join(","),
          }));
          return parseRatesPayload(obj);
        }

        case "fixer_convert_currency": {
          const input = validate<{ from: string; to: string; amount: number; date?: string }>(name, parameters);
          const path = input.date ? `/${encodeURIComponent(input.date)}` : "/latest";
          const symbols = [...new Set([input.from, input.to])].join(",");
          const obj = await getEnvelope(path, { symbols });
          const parsed = parseRatesPayload(obj);
          const fromRate = input.from === parsed.base ? 1 : parsed.rates[input.from];
          const toRate = input.to === parsed.base ? 1 : parsed.rates[input.to];
          if (typeof fromRate !== "number" || typeof toRate !== "number") {
            throw failure(502, "fixer_invalid_response", `Fixer did not return rates for ${input.from} and ${input.to}.`);
          }
          const rate = toRate / fromRate;
          const convertedAmount = input.amount * rate;
          return {
            from: input.from,
            to: input.to,
            amount: input.amount,
            rate,
            convertedAmount,
            date: parsed.date,
            base: parsed.base,
          };
        }

        default:
          throw failure(404, "fixer_unknown_tool", `Unknown Fixer tool: ${name}`);
      }
    },
  };
}
