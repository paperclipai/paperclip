import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  OPENCAGE_BASE_URL,
  type OpenCageToolName,
} from "./catalog.js";

export {
  OPENCAGE_BASE_URL,
  OPENCAGE_METHOD,
  OPENCAGE_TOOLS,
  isCurrentOpenCageCatalogEntry,
  isOpenCageConnection,
  openCageRisk,
  type OpenCageToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_PROBE_BYTES = 64 * 1024;
const COUNTRYCODE_PATTERN = /^[a-z]{2}(?:,[a-z]{2}){0,9}$/i;
const LANGUAGE_PATTERN = /^[a-z]{2}(?:-[A-Za-z]{2,4})?$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "opencage_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "opencage_invalid_arguments",
      });
    }
  }
}

function requiredQuery(obj: Record<string, unknown>): string {
  const raw = obj.query;
  if (typeof raw !== "string") {
    throw new HttpError(422, "query must be a non-empty string.", {
      code: "opencage_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 300 || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, "query must be 1 to 300 characters without line breaks.", {
      code: "opencage_invalid_arguments",
    });
  }
  return trimmed;
}

function requiredCoord(obj: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be a finite number between ${min} and ${max}.`, {
      code: "opencage_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "opencage_invalid_arguments",
    });
  }
  return value;
}

function optionalBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${key} must be a boolean.`, {
      code: "opencage_invalid_arguments",
    });
  }
  return value;
}

function optionalPattern(obj: Record<string, unknown>, key: string, pattern: RegExp): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !pattern.test(value.trim())) {
    throw new HttpError(422, `${key} has an invalid format.`, {
      code: "opencage_invalid_arguments",
    });
  }
  return value.trim();
}

function openCageHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "OpenCage API key was rejected.", {
      code: "opencage_auth_failed",
    });
  }
  if (status === 402) {
    return new HttpError(402, "OpenCage daily request quota was exceeded.", {
      code: "opencage_quota_exceeded",
    });
  }
  if (status === 403) {
    return new HttpError(403, "OpenCage API key is disabled or forbidden.", {
      code: "opencage_forbidden",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "OpenCage rejected the query parameters.", {
      code: "opencage_invalid_request",
    });
  }
  if (status === 429) {
    return new HttpError(429, "OpenCage rate limit was exceeded.", {
      code: "opencage_rate_limited",
    });
  }
  return new HttpError(502, `OpenCage returned HTTP ${status}.`, {
    code: "opencage_upstream_error",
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

function parseGeocodeResponse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "OpenCage returned an invalid JSON payload.", {
      code: "opencage_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.results)) {
    throw new HttpError(502, "OpenCage response is missing results array.", {
      code: "opencage_invalid_response",
    });
  }
  const rateRaw = record.rate && typeof record.rate === "object" && !Array.isArray(record.rate)
    ? (record.rate as Record<string, unknown>)
    : null;
  const rate = rateRaw
    ? {
        limit: typeof rateRaw.limit === "number" ? rateRaw.limit : null,
        remaining: typeof rateRaw.remaining === "number" ? rateRaw.remaining : null,
        reset: typeof rateRaw.reset === "number" ? rateRaw.reset : null,
      }
    : null;

  const results = record.results.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(502, "OpenCage returned a malformed result item.", {
        code: "opencage_invalid_response",
      });
    }
    const r = item as Record<string, unknown>;
    const geom = r.geometry && typeof r.geometry === "object" && !Array.isArray(r.geometry)
      ? (r.geometry as Record<string, unknown>)
      : null;
    const comp = r.components && typeof r.components === "object" && !Array.isArray(r.components)
      ? (r.components as Record<string, unknown>)
      : null;
    const ann = r.annotations && typeof r.annotations === "object" && !Array.isArray(r.annotations)
      ? (r.annotations as Record<string, unknown>)
      : null;
    const tz = ann?.timezone && typeof ann.timezone === "object" && !Array.isArray(ann.timezone)
      ? (ann.timezone as Record<string, unknown>)
      : null;
    const cur = ann?.currency && typeof ann.currency === "object" && !Array.isArray(ann.currency)
      ? (ann.currency as Record<string, unknown>)
      : null;

    return {
      formatted: typeof r.formatted === "string" ? r.formatted : null,
      confidence: typeof r.confidence === "number" ? r.confidence : null,
      lat: typeof geom?.lat === "number" ? geom.lat : null,
      lng: typeof geom?.lng === "number" ? geom.lng : null,
      city:
        typeof comp?.city === "string"
          ? comp.city
          : typeof comp?._normalized_city === "string"
            ? comp._normalized_city
            : null,
      state: typeof comp?.state === "string" ? comp.state : null,
      postcode: typeof comp?.postcode === "string" ? comp.postcode : null,
      country: typeof comp?.country === "string" ? comp.country : null,
      countryCode: typeof comp?.country_code === "string" ? comp.country_code : null,
      timezone: typeof tz?.name === "string" ? tz.name : null,
      currencyCode: typeof cur?.iso_code === "string" ? cur.iso_code : null,
    };
  });

  return {
    count: results.length,
    totalResults: typeof record.total_results === "number" ? record.total_results : results.length,
    rate,
    results,
  };
}

export function openCageClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "opencage_credential_missing",
    message: "OpenCage API key is missing or invalid.",
  });

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("key", apiKey);
    return request(parsedUrl.toString(), { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: OPENCAGE_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "opencage_credential_missing",
        message: "OpenCage API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "opencage_invalid_endpoint",
        message: "OpenCage request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "opencage_deadline_exceeded",
        message: "OpenCage request exceeded its deadline.",
      },
      inputLimit: {
        code: "opencage_input_limit",
        message: "OpenCage request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "opencage_output_limit",
        message: "OpenCage response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "opencage_outcome_unknown",
        transportMessage: () => "OpenCage read request failed due to a network or transport error.",
        serverErrorMessage: "OpenCage returned an unexpected server error.",
        interruptedMessage: "OpenCage response stream was interrupted.",
        unparseableWriteMessage: "OpenCage returned an unparseable response.",
      },
      invalidResponse: {
        code: "opencage_invalid_response",
        message: "OpenCage returned invalid JSON.",
      },
      httpError: openCageHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKey(value, apiKey)) as T;
  }

  async function readBoundedText(response: Response, limit: number): Promise<string> {
    if (!response.body) return "";
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let total = 0;
    let out = "";
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > limit) {
          await reader.cancel().catch(() => {});
          throw new HttpError(502, "OpenCage response exceeded the size limit.", {
            code: "opencage_output_limit",
          });
        }
        out += decoder.decode(value, { stream: true });
      }
      out += decoder.decode();
      return out;
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
  }

  async function probe() {
    const response = await transport.withinDeadline(async () => {
      try {
        return await wireRequest(`${OPENCAGE_BASE_URL}/json`, {
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": "Paperclip" },
          signal,
        });
      } catch (err) {
        if (signal?.aborted) {
          throw new HttpError(504, "OpenCage request exceeded its deadline.", {
            code: "opencage_deadline_exceeded",
          });
        }
        if (err instanceof HttpError) throw err;
        throw new HttpError(502, "OpenCage read request failed due to a network or transport error.", {
          code: "opencage_outcome_unknown",
        });
      }
    });

    if (response.status !== 400) {
      if (response.status >= 400) {
        throw openCageHttpError(response.status);
      }
      throw new HttpError(502, `OpenCage probe returned unexpected HTTP ${response.status}.`, {
        code: "opencage_invalid_response",
      });
    }

    const rawText = await transport.withinDeadline(() => readBoundedText(response, MAX_PROBE_BYTES));
    let body: unknown;
    try {
      body = JSON.parse(rawText);
    } catch {
      throw new HttpError(502, "OpenCage probe returned invalid JSON.", {
        code: "opencage_invalid_response",
      });
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new HttpError(502, "OpenCage probe returned an invalid payload.", {
        code: "opencage_invalid_response",
      });
    }
    const record = body as Record<string, unknown>;
    const statusObj =
      record.status && typeof record.status === "object" && !Array.isArray(record.status)
        ? (record.status as Record<string, unknown>)
        : null;
    if (
      statusObj?.code !== 400 ||
      typeof statusObj.message !== "string" ||
      !/missing or bad query/i.test(statusObj.message)
    ) {
      throw new HttpError(502, "OpenCage probe returned an unexpected 400 payload.", {
        code: "opencage_invalid_response",
      });
    }
    const rateRaw =
      record.rate && typeof record.rate === "object" && !Array.isArray(record.rate)
        ? (record.rate as Record<string, unknown>)
        : null;
    return sanitize({
      connected: true,
      rateLimit: typeof rateRaw?.limit === "number" ? rateRaw.limit : null,
      rateRemaining: typeof rateRaw?.remaining === "number" ? rateRaw.remaining : null,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as OpenCageToolName) {
      case "opencage_forward_geocode": {
        assertAllowedKeys(args, ["query", "countrycode", "language", "limit", "no_annotations"]);
        const query: Record<string, unknown> = {
          q: requiredQuery(args),
          limit: optionalInt(args, "limit", 1, 20) ?? 5,
          no_annotations: (optionalBool(args, "no_annotations") ?? true) ? 1 : 0,
        };
        const countrycode = optionalPattern(args, "countrycode", COUNTRYCODE_PATTERN);
        if (countrycode !== undefined) query.countrycode = countrycode.toLowerCase();
        const language = optionalPattern(args, "language", LANGUAGE_PATTERN);
        if (language !== undefined) query.language = language;
        const { body } = await transport.send({ path: "/json", method: "GET", query });
        return sanitize(parseGeocodeResponse(body));
      }

      case "opencage_reverse_geocode": {
        assertAllowedKeys(args, ["lat", "lng", "language", "limit", "no_annotations"]);
        const lat = requiredCoord(args, "lat", -90, 90);
        const lng = requiredCoord(args, "lng", -180, 180);
        const query: Record<string, unknown> = {
          q: `${lat},${lng}`,
          limit: optionalInt(args, "limit", 1, 20) ?? 5,
          no_annotations: (optionalBool(args, "no_annotations") ?? false) ? 1 : 0,
        };
        const language = optionalPattern(args, "language", LANGUAGE_PATTERN);
        if (language !== undefined) query.language = language;
        const { body } = await transport.send({ path: "/json", method: "GET", query });
        return sanitize(parseGeocodeResponse(body));
      }

      case "opencage_get_rate_limit": {
        assertAllowedKeys(args, []);
        const { body } = await transport.send({
          path: "/json",
          method: "GET",
          query: { q: "0,0", limit: 1, no_annotations: 1 },
        });
        const parsed = parseGeocodeResponse(body);
        if (!parsed.rate) {
          throw new HttpError(502, "OpenCage response is missing rate limit metadata.", {
            code: "opencage_invalid_response",
          });
        }
        return sanitize(parsed.rate);
      }

      default:
        throw new HttpError(404, `Unknown OpenCage tool: ${name}`, {
          code: "opencage_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
