import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  NUMVERIFY_BASE_URL,
  type NumverifyToolName,
} from "./catalog.js";

export {
  NUMVERIFY_BASE_URL,
  NUMVERIFY_METHOD,
  NUMVERIFY_TOOLS,
  isCurrentNumverifyCatalogEntry,
  isNumverifyConnection,
  numverifyRisk,
  type NumverifyToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_RATE_LIMIT_RETRIES = 2;
const DEFAULT_RATE_LIMIT_DELAY_MS = 1100;
const MAX_RATE_LIMIT_DELAY_MS = 5000;
const PHONE_PATTERN = /^\+?[0-9][0-9\s\-().]{4,30}$/;
const COUNTRY_CODE_PATTERN = /^[A-Z]{2}$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "numverify_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "numverify_invalid_arguments",
      });
    }
  }
}

function requiredPhoneNumber(obj: Record<string, unknown>): string {
  const raw = obj.number;
  if (typeof raw !== "string") {
    throw new HttpError(422, "number is required.", {
      code: "numverify_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!PHONE_PATTERN.test(trimmed)) {
    throw new HttpError(422, "number must be a valid phone number (5-32 digits/formatting characters).", {
      code: "numverify_invalid_arguments",
    });
  }
  const digits = trimmed.replace(/[^0-9]/g, "");
  if (digits.length < 5 || digits.length > 15) {
    throw new HttpError(422, "number must contain between 5 and 15 digits.", {
      code: "numverify_invalid_arguments",
    });
  }
  return digits;
}

function optionalCountryCode(obj: Record<string, unknown>): string | undefined {
  const raw = obj.country_code;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(422, "country_code must be a 2-letter ISO country code.", {
      code: "numverify_invalid_arguments",
    });
  }
  const normalized = raw.trim().toUpperCase();
  if (!COUNTRY_CODE_PATTERN.test(normalized)) {
    throw new HttpError(422, "country_code must be a 2-letter ISO country code.", {
      code: "numverify_invalid_arguments",
    });
  }
  return normalized;
}

function optionalQuery(obj: Record<string, unknown>): string | undefined {
  const raw = obj.query;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(422, "query must be a string.", {
      code: "numverify_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length > 64 || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, "query must be at most 64 characters without line breaks.", {
      code: "numverify_invalid_arguments",
    });
  }
  return trimmed || undefined;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "numverify_invalid_arguments",
    });
  }
  return value;
}

function numverifyHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(401, "Numverify API Access Key was rejected.", {
      code: "numverify_auth_failed",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Numverify rejected the phone number or query parameters.", {
      code: "numverify_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Numverify endpoint was not found.", {
      code: "numverify_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Numverify rate limit or monthly quota was exceeded.", {
      code: "numverify_rate_limited",
    });
  }
  return new HttpError(502, `Numverify returned HTTP ${status}.`, {
    code: "numverify_upstream_error",
  });
}

function checkApiLayerError(record: Record<string, unknown>): void {
  if (record.success !== false) return;
  const errObj =
    record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : {};
  const code = typeof errObj.code === "number" ? errObj.code : 0;
  if (code === 101 || code === 102 || code === 103) {
    throw new HttpError(401, "Numverify API Access Key is invalid or inactive.", {
      code: "numverify_auth_failed",
    });
  }
  if (code === 104 || code === 106) {
    throw new HttpError(429, "Numverify rate limit or monthly quota was exceeded.", {
      code: "numverify_rate_limited",
    });
  }
  if (code === 210 || code === 211) {
    throw new HttpError(422, "Numverify rejected the phone number.", {
      code: "numverify_invalid_request",
    });
  }
  throw new HttpError(502, "Numverify returned an upstream API error.", {
    code: "numverify_upstream_error",
  });
}

function redactKey(value: unknown, apiKey: string): unknown {
  if (!apiKey) return value;
  const encoded = encodeURIComponent(apiKey);
  const scrub = (text: string): string => {
    let out = text.includes(apiKey) ? text.split(apiKey).join("[REDACTED]") : text;
    if (encoded !== apiKey && out.includes(encoded)) {
      out = out.split(encoded).join("[REDACTED]");
    }
    return out;
  };
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactKey(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, scrub(k), {
        value: redactKey(v, apiKey),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function parseRetryDelayMs(response: Response, attempt: number): number | null {
  const header = response.headers.get("retry-after")?.trim();
  if (!header) return DEFAULT_RATE_LIMIT_DELAY_MS * (attempt + 1);
  if (/^\d+$/.test(header)) {
    const seconds = Number.parseInt(header, 10);
    return Number.isFinite(seconds) ? seconds * 1000 : null;
  }
  const parsedDate = Date.parse(header);
  if (!Number.isNaN(parsedDate)) {
    return Math.max(0, parsedDate - Date.now());
  }
  return null;
}

async function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) {
    throw new HttpError(504, "Numverify request exceeded its deadline.", {
      code: "numverify_deadline_exceeded",
    });
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(
        new HttpError(504, "Numverify request exceeded its deadline.", {
          code: "numverify_deadline_exceeded",
        }),
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseValidateResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Numverify returned an invalid validation response.", {
      code: "numverify_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  checkApiLayerError(record);
  if (typeof record.valid !== "boolean") {
    throw new HttpError(502, "Numverify returned a validation payload missing valid boolean.", {
      code: "numverify_invalid_response",
    });
  }
  return record;
}

interface CountryItem {
  code: string;
  country_name: string;
  dialling_code: string;
}

function parseCountriesResponse(body: unknown): CountryItem[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Numverify returned an invalid countries response.", {
      code: "numverify_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  checkApiLayerError(record);
  const entries = Object.entries(record);
  if (entries.length === 0) {
    throw new HttpError(502, "Numverify returned an empty countries map.", {
      code: "numverify_invalid_response",
    });
  }
  const items: CountryItem[] = [];
  for (const [code, raw] of entries) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new HttpError(502, "Numverify returned a malformed country entry.", {
        code: "numverify_invalid_response",
      });
    }
    const entry = raw as Record<string, unknown>;
    if (
      typeof entry.country_name !== "string" ||
      !entry.country_name.trim() ||
      typeof entry.dialling_code !== "string" ||
      !entry.dialling_code.trim()
    ) {
      throw new HttpError(502, "Numverify returned a country entry missing name or dialling_code.", {
        code: "numverify_invalid_response",
      });
    }
    items.push({
      code,
      country_name: entry.country_name,
      dialling_code: entry.dialling_code,
    });
  }
  return items;
}

export function numverifyClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "numverify_credential_missing",
    message: "Numverify API Access Key is missing or invalid.",
  });

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("access_key", apiKey);
    const finalUrl = parsedUrl.toString();
    const finalInit = { ...init, headers: reqHeaders };

    let response = await request(finalUrl, finalInit);
    for (let attempt = 0; attempt < MAX_RATE_LIMIT_RETRIES && response.status === 429; attempt++) {
      const delayMs = parseRetryDelayMs(response, attempt);
      if (delayMs === null || delayMs > MAX_RATE_LIMIT_DELAY_MS || Date.now() + delayMs >= deadlineAt) {
        break;
      }
      await response.body?.cancel().catch(() => {});
      await waitWithSignal(delayMs, init.signal ?? signal);
      response = await request(finalUrl, finalInit);
    }
    return response;
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: NUMVERIFY_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "numverify_credential_missing",
        message: "Numverify API Access Key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "numverify_invalid_endpoint",
        message: "Numverify request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "numverify_deadline_exceeded",
        message: "Numverify request exceeded its deadline.",
      },
      inputLimit: {
        code: "numverify_input_limit",
        message: "Numverify request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "numverify_output_limit",
        message: "Numverify response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "numverify_outcome_unknown",
        transportMessage: () => "Numverify request failed with an unknown transport error.",
        serverErrorMessage: "Numverify returned an unexpected server error.",
        interruptedMessage: "Numverify response stream was interrupted.",
        unparseableWriteMessage: "Numverify returned an unparseable response.",
      },
      invalidResponse: {
        code: "numverify_invalid_response",
        message: "Numverify returned invalid JSON.",
      },
      httpError: numverifyHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKey(value, apiKey)) as T;
  }

  async function probe() {
    const { body } = await transport.send({ path: "/countries", method: "GET" });
    const countries = parseCountriesResponse(body);
    return sanitize({
      connected: true,
      countryCount: countries.length,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as NumverifyToolName) {
      case "numverify_validate_phone": {
        assertAllowedKeys(args, ["number", "country_code"]);
        const number = requiredPhoneNumber(args);
        const countryCode = optionalCountryCode(args);
        const query: Record<string, unknown> = { number, format: 1 };
        if (countryCode !== undefined) query.country_code = countryCode;
        const { body } = await transport.send({ path: "/validate", method: "GET", query });
        return sanitize(parseValidateResponse(body));
      }

      case "numverify_list_countries": {
        assertAllowedKeys(args, ["query", "limit", "offset"]);
        const filter = optionalQuery(args)?.toLowerCase();
        const limit = optionalInt(args, "limit", 1, 250) ?? 50;
        const offset = optionalInt(args, "offset", 0, 1000) ?? 0;
        const { body } = await transport.send({ path: "/countries", method: "GET" });
        const all = parseCountriesResponse(body);
        const filtered = filter
          ? all.filter(
              item =>
                item.code.toLowerCase().includes(filter) ||
                item.country_name.toLowerCase().includes(filter) ||
                item.dialling_code.toLowerCase().includes(filter),
            )
          : all;
        const page = filtered.slice(offset, offset + limit);
        const hasMore = offset + page.length < filtered.length;
        return sanitize({
          totalCount: filtered.length,
          count: page.length,
          offset,
          hasMore,
          nextOffset: hasMore ? offset + page.length : null,
          countries: page,
        });
      }

      default:
        throw new HttpError(404, `Unknown Numverify tool: ${name}`, {
          code: "numverify_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
