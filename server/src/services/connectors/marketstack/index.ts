import type { ToolRiskLevel } from "@paperclipai/shared";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  MARKETSTACK_BASE_URL,
  MARKETSTACK_MAX_OFFSET,
  MARKETSTACK_OPERATIONS_BY_NAME,
  MARKETSTACK_TOOLS,
  isCurrentMarketstackCatalogEntry,
} from "./catalog.js";

export { MARKETSTACK_TOOLS, isCurrentMarketstackCatalogEntry };

const MARKETSTACK_MAX_BODY_BYTES = 4 * 1024 * 1024;

type ConnectionLike = {
  transport: string;
  config?: Record<string, unknown>;
};

function connectorError(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function extractAccessKey(headers: Record<string, string>): string {
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === "authorization") {
      const stripped = val.replace(/^Bearer\s+/i, "").trim();
      if (stripped.length > 0) return stripped;
    }
  }
  throw connectorError(
    401,
    "marketstack_credential_missing",
    "Reconnect Marketstack to restore your API Access Key.",
  );
}

function redactSecretInString(text: string, secret: string): string {
  if (!secret) return text;
  const encoded = encodeURIComponent(secret);
  let out = text.split(secret).join("[REDACTED]");
  if (encoded !== secret) {
    out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

function redactSecretValue(value: unknown, secret: string): unknown {
  if (typeof value === "string") return redactSecretInString(value, secret);
  if (Array.isArray(value)) return value.map((item) => redactSecretValue(item, secret));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, k, {
        value: redactSecretValue(v, secret),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function redactError(err: unknown, secret: string): unknown {
  if (err instanceof HttpError) {
    const message = redactSecretInString(err.message, secret);
    const details = err.details ? redactSecretValue(err.details, secret) : undefined;
    return new HttpError(err.status, message, details);
  }
  if (err instanceof Error) {
    return new Error(redactSecretInString(err.message, secret));
  }
  return err;
}

function computeNextOffset(offset: number, returned: number, total: number | null): number | null {
  if (returned <= 0) return null;
  const candidate = offset + returned;
  if (candidate > MARKETSTACK_MAX_OFFSET) return null;
  if (total !== null && candidate >= total) return null;
  return candidate;
}

function normalizeEodBar(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  return {
    symbol: asNonEmptyString(rec.symbol),
    exchange: asNonEmptyString(rec.exchange),
    date: asNonEmptyString(rec.date),
    open: asFiniteNumber(rec.open),
    high: asFiniteNumber(rec.high),
    low: asFiniteNumber(rec.low),
    close: asFiniteNumber(rec.close),
    volume: asFiniteNumber(rec.volume),
    adjOpen: asFiniteNumber(rec.adj_open),
    adjHigh: asFiniteNumber(rec.adj_high),
    adjLow: asFiniteNumber(rec.adj_low),
    adjClose: asFiniteNumber(rec.adj_close),
    adjVolume: asFiniteNumber(rec.adj_volume),
    splitFactor: asFiniteNumber(rec.split_factor),
    dividend: asFiniteNumber(rec.dividend),
  };
}

function normalizeTicker(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  const exchange = asRecord(rec.stock_exchange);
  return {
    name: asNonEmptyString(rec.name),
    symbol: asNonEmptyString(rec.symbol),
    hasIntraday: typeof rec.has_intraday === "boolean" ? rec.has_intraday : null,
    hasEod: typeof rec.has_eod === "boolean" ? rec.has_eod : null,
    country: asNonEmptyString(rec.country),
    exchangeName: asNonEmptyString(exchange?.name),
    exchangeAcronym: asNonEmptyString(exchange?.acronym),
    exchangeMic: asNonEmptyString(exchange?.mic),
    exchangeCountryCode: asNonEmptyString(exchange?.country_code),
    exchangeCity: asNonEmptyString(exchange?.city),
  };
}

function normalizeExchange(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  const tz = asRecord(rec.timezone);
  const currency = asRecord(rec.currency);
  return {
    name: asNonEmptyString(rec.name),
    acronym: asNonEmptyString(rec.acronym),
    mic: asNonEmptyString(rec.mic),
    country: asNonEmptyString(rec.country),
    countryCode: asNonEmptyString(rec.country_code),
    city: asNonEmptyString(rec.city),
    website: asNonEmptyString(rec.website),
    timezone: asNonEmptyString(tz?.timezone),
    currencyCode: asNonEmptyString(currency?.code),
    currencyName: asNonEmptyString(currency?.name),
  };
}

function mapApiError(errorObj: Record<string, unknown>, secret: string): HttpError {
  const code = asNonEmptyString(errorObj.code) ?? "marketstack_request_failed";
  const rawMessage = asNonEmptyString(errorObj.message) ?? "Marketstack could not complete this request.";
  const message = redactSecretInString(rawMessage, secret);
  if (code === "invalid_access_key" || code === "missing_access_key" || code === "inactive_user") {
    return connectorError(401, "marketstack_auth_failed", "Marketstack rejected your API Access Key. Check your key and reconnect.");
  }
  if (code === "usage_limit_reached" || code === "rate_limit_reached") {
    return connectorError(429, "marketstack_rate_limited", "Marketstack rate limit or monthly quota reached.");
  }
  if (code === "function_access_restricted" || code === "https_access_restricted") {
    return connectorError(403, "marketstack_plan_restricted", message);
  }
  if (code === "validation_error") {
    return connectorError(400, "invalid_input", message);
  }
  if (code === "not_found") {
    return connectorError(404, "marketstack_not_found", message);
  }
  return connectorError(502, "marketstack_request_failed", message);
}

export function isMarketstackConnection(connection: ConnectionLike): boolean {
  if (connection.transport !== "rest_api") return false;
  const templateKey = asNonEmptyString(connection.config?.sourceTemplateKey);
  if (templateKey === "marketstack") return true;
  const serverUrl = asNonEmptyString(connection.config?.serverUrl);
  if (!serverUrl) return false;
  try {
    return new URL(serverUrl).origin === MARKETSTACK_BASE_URL;
  } catch {
    return false;
  }
}

export function marketstackRisk(_name: string): ToolRiskLevel {
  return "read";
}

export function marketstackClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const accessKey = extractAccessKey(headers);

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const outgoing = new Headers(init.headers);
    outgoing.delete("authorization");
    outgoing.delete("Authorization");
    outgoing.set("Accept", "application/json");
    const parsed = new URL(url);
    parsed.searchParams.set("access_key", accessKey);
    return request(parsed.toString(), { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${accessKey}` },
    request: wireRequest,
    baseUrl: MARKETSTACK_BASE_URL,
    maxBytes: MARKETSTACK_MAX_BODY_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "marketstack_credential_missing",
        message: "Reconnect Marketstack to restore your API Access Key.",
      },
      invalidEndpoint: { code: "marketstack_invalid_endpoint", message: "Unexpected Marketstack endpoint." },
      deadlineExceeded: { code: "marketstack_deadline_exceeded", message: "The Marketstack request timed out." },
      inputLimit: { code: "marketstack_input_limit", message: "The Marketstack request exceeds 4 MiB." },
      outputLimit: { code: "marketstack_output_limit", message: "Marketstack's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "marketstack_outcome_unknown",
        transportMessage: () => "Marketstack did not return a result. Retry the read request if needed.",
        serverErrorMessage: "Marketstack returned an unexpected server error.",
        interruptedMessage: "Marketstack's response was interrupted.",
        unparseableWriteMessage: "Marketstack returned an unreadable response.",
      },
      invalidResponse: { code: "marketstack_invalid_response", message: "Marketstack returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return connectorError(
          status,
          "marketstack_request_failed",
          status === 401
            ? "Marketstack rejected your API Access Key. Check your key and reconnect."
            : status === 403
              ? "Marketstack denied access for this endpoint on your plan."
              : status === 429
                ? "Marketstack rate limit or monthly quota reached."
                : "Marketstack could not complete this request. Check the arguments and retry.",
        );
      },
    },
  });

  function sanitizeOutput<T>(payload: T): unknown {
    return transport.sanitize(redactSecretValue(payload, accessKey));
  }

  async function getJson(
    path: string,
    query?: Record<string, string | number | undefined>,
  ): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined) params.set(k, String(v));
      }
    }
    const qs = params.toString();
    const fullPath = qs ? `${path}?${qs}` : path;
    try {
      const response = await transport.send({ method: "GET", path: fullPath });
      const rec = asRecord(response.body);
      if (!rec) {
        throw connectorError(502, "marketstack_bad_response", "Marketstack returned a non-object JSON payload.");
      }
      const apiErr = asRecord(rec.error);
      if (apiErr) {
        throw mapApiError(apiErr, accessKey);
      }
      if (!Array.isArray(rec.data)) {
        throw connectorError(
          502,
          "marketstack_invalid_response",
          "Marketstack response is missing a valid data array.",
        );
      }
      return rec;
    } catch (err) {
      throw redactError(err, accessKey);
    }
  }

  return {
    async probe() {
      const data = await getJson("/v1/exchanges", { limit: 1 });
      const pagination = asRecord(data.pagination);
      return sanitizeOutput({
        ok: true,
        totalExchanges: asFiniteNumber(pagination?.total),
      });
    },

    async invoke(name: string, parameters: unknown) {
      const operation = MARKETSTACK_OPERATIONS_BY_NAME.get(name);
      if (!operation) {
        throw connectorError(404, "unknown_tool", `Unknown Marketstack tool: ${name}`);
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw connectorError(
          400,
          "invalid_input",
          issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Invalid input parameters.",
        );
      }

      if (name === "marketstack_get_latest_eod") {
        const input = parsed.data as {
          symbols: string[];
          exchange?: string;
          limit?: number;
          offset?: number;
        };
        const limit = input.limit ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/v1/eod/latest", {
          symbols: input.symbols.join(","),
          exchange: input.exchange,
          limit,
          offset: offset > 0 ? offset : undefined,
        });
        const rows = Array.isArray(data.data) ? data.data : [];
        const pagination = asRecord(data.pagination);
        const total = asFiniteNumber(pagination?.total);
        return sanitizeOutput({
          total,
          count: rows.length,
          nextOffset: computeNextOffset(offset, rows.length, total),
          bars: rows.map(normalizeEodBar),
        });
      }

      if (name === "marketstack_get_eod") {
        const input = parsed.data as {
          symbols: string[];
          dateFrom?: string;
          dateTo?: string;
          sort?: "ASC" | "DESC";
          exchange?: string;
          limit?: number;
          offset?: number;
        };
        const limit = input.limit ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/v1/eod", {
          symbols: input.symbols.join(","),
          date_from: input.dateFrom,
          date_to: input.dateTo,
          sort: input.sort,
          exchange: input.exchange,
          limit,
          offset: offset > 0 ? offset : undefined,
        });
        const rows = Array.isArray(data.data) ? data.data : [];
        const pagination = asRecord(data.pagination);
        const total = asFiniteNumber(pagination?.total);
        return sanitizeOutput({
          total,
          count: rows.length,
          nextOffset: computeNextOffset(offset, rows.length, total),
          bars: rows.map(normalizeEodBar),
        });
      }

      if (name === "marketstack_list_tickers") {
        const input = parsed.data as {
          search?: string;
          exchange?: string;
          limit?: number;
          offset?: number;
        };
        const limit = input.limit ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/v1/tickers", {
          search: input.search,
          exchange: input.exchange,
          limit,
          offset: offset > 0 ? offset : undefined,
        });
        const rows = Array.isArray(data.data) ? data.data : [];
        const pagination = asRecord(data.pagination);
        const total = asFiniteNumber(pagination?.total);
        return sanitizeOutput({
          total,
          count: rows.length,
          nextOffset: computeNextOffset(offset, rows.length, total),
          tickers: rows.map(normalizeTicker),
        });
      }

      if (name === "marketstack_list_exchanges") {
        const input = parsed.data as {
          search?: string;
          limit?: number;
          offset?: number;
        };
        const limit = input.limit ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/v1/exchanges", {
          search: input.search,
          limit,
          offset: offset > 0 ? offset : undefined,
        });
        const rows = Array.isArray(data.data) ? data.data : [];
        const pagination = asRecord(data.pagination);
        const total = asFiniteNumber(pagination?.total);
        return sanitizeOutput({
          total,
          count: rows.length,
          nextOffset: computeNextOffset(offset, rows.length, total),
          exchanges: rows.map(normalizeExchange),
        });
      }

      throw connectorError(404, "unknown_tool", `Unknown Marketstack tool: ${name}`);
    },
  };
}
