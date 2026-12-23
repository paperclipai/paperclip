import { isIP } from "node:net";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  GEOAPIFY_BASE_URL,
  type GeoapifyToolName,
} from "./catalog.js";

export {
  GEOAPIFY_BASE_URL,
  GEOAPIFY_METHOD,
  GEOAPIFY_TOOLS,
  geoapifyRisk,
  isCurrentGeoapifyCatalogEntry,
  isGeoapifyConnection,
  type GeoapifyToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const LANG_PATTERN = /^[a-z]{2}(?:-[A-Z]{2})?$/;
const FILTER_PATTERN = /^[A-Za-z0-9:.,_-]{1,120}$/;
const CATEGORIES_PATTERN = /^[a-z0-9._,-]{1,200}$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "geoapify_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "geoapify_invalid_arguments",
      });
    }
  }
}

function requiredText(obj: Record<string, unknown>, key: string, maxLen: number): string {
  const raw = obj[key];
  if (typeof raw !== "string") {
    throw new HttpError(422, `${key} must be a non-empty string.`, {
      code: "geoapify_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLen || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, `${key} must be 1 to ${maxLen} characters without line breaks.`, {
      code: "geoapify_invalid_arguments",
    });
  }
  return trimmed;
}

function requiredCoord(obj: Record<string, unknown>, key: string, min: number, max: number): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be a finite number between ${min} and ${max}.`, {
      code: "geoapify_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "geoapify_invalid_arguments",
    });
  }
  return value;
}

function optionalPattern(obj: Record<string, unknown>, key: string, pattern: RegExp): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !pattern.test(value.trim())) {
    throw new HttpError(422, `${key} has an invalid format.`, {
      code: "geoapify_invalid_arguments",
    });
  }
  return value.trim();
}

function requiredIp(obj: Record<string, unknown>): string {
  const raw = obj.ip;
  if (typeof raw !== "string") {
    throw new HttpError(422, "ip must be a valid IPv4 or IPv6 address.", {
      code: "geoapify_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 45 || isIP(trimmed) === 0) {
    throw new HttpError(422, `ip "${raw}" is not a valid IPv4 or IPv6 address.`, {
      code: "geoapify_invalid_arguments",
    });
  }
  return trimmed;
}

function geoapifyHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Geoapify API key was rejected.", {
      code: "geoapify_auth_failed",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Geoapify denied access for this API key or plan.", {
      code: "geoapify_forbidden",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Geoapify rejected the query parameters.", {
      code: "geoapify_invalid_request",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Geoapify rate limit or daily credit quota was exceeded.", {
      code: "geoapify_rate_limited",
    });
  }
  return new HttpError(502, `Geoapify returned HTTP ${status}.`, {
    code: "geoapify_upstream_error",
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

function parseFeatureCollection(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Geoapify returned an invalid GeoJSON payload.", {
      code: "geoapify_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.features)) {
    throw new HttpError(502, "Geoapify GeoJSON response is missing features array.", {
      code: "geoapify_invalid_response",
    });
  }
  const results = record.features.map(feature => {
    if (!feature || typeof feature !== "object" || Array.isArray(feature)) {
      throw new HttpError(502, "Geoapify returned a malformed feature entry.", {
        code: "geoapify_invalid_response",
      });
    }
    const f = feature as Record<string, unknown>;
    const props = f.properties && typeof f.properties === "object" && !Array.isArray(f.properties)
      ? (f.properties as Record<string, unknown>)
      : null;
    if (!props) {
      throw new HttpError(502, "Geoapify feature is missing properties object.", {
        code: "geoapify_invalid_response",
      });
    }
    return {
      name: typeof props.name === "string" ? props.name : null,
      formatted: typeof props.formatted === "string" ? props.formatted : null,
      addressLine1: typeof props.address_line1 === "string" ? props.address_line1 : null,
      addressLine2: typeof props.address_line2 === "string" ? props.address_line2 : null,
      city: typeof props.city === "string" ? props.city : null,
      state: typeof props.state === "string" ? props.state : null,
      postcode: typeof props.postcode === "string" ? props.postcode : null,
      country: typeof props.country === "string" ? props.country : null,
      countryCode: typeof props.country_code === "string" ? props.country_code : null,
      lat: typeof props.lat === "number" ? props.lat : null,
      lon: typeof props.lon === "number" ? props.lon : null,
      placeId: typeof props.place_id === "string" ? props.place_id : null,
      categories: Array.isArray(props.categories) ? props.categories.filter(c => typeof c === "string") : [],
      distance: typeof props.distance === "number" ? props.distance : null,
    };
  });
  return { count: results.length, results };
}

function parseIpInfoResponse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Geoapify returned an invalid ipinfo payload.", {
      code: "geoapify_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  const city = record.city && typeof record.city === "object" && !Array.isArray(record.city)
    ? (record.city as Record<string, unknown>)
    : null;
  const country = record.country && typeof record.country === "object" && !Array.isArray(record.country)
    ? (record.country as Record<string, unknown>)
    : null;
  const continent = record.continent && typeof record.continent === "object" && !Array.isArray(record.continent)
    ? (record.continent as Record<string, unknown>)
    : null;
  const location = record.location && typeof record.location === "object" && !Array.isArray(record.location)
    ? (record.location as Record<string, unknown>)
    : null;
  if (!country && !location && !city) {
    throw new HttpError(502, "Geoapify ipinfo payload is missing geolocation fields.", {
      code: "geoapify_invalid_response",
    });
  }
  return {
    ip: typeof record.ip === "string" ? record.ip : null,
    city: typeof city?.name === "string" ? city.name : null,
    country: typeof country?.name === "string" ? country.name : null,
    countryCode: typeof country?.iso_code === "string" ? country.iso_code : null,
    continent: typeof continent?.name === "string" ? continent.name : null,
    lat: typeof location?.latitude === "number" ? location.latitude : null,
    lon: typeof location?.longitude === "number" ? location.longitude : null,
  };
}

export function geoapifyClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "geoapify_credential_missing",
    message: "Geoapify API key is missing or invalid.",
  });

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("apiKey", apiKey);
    return request(parsedUrl.toString(), { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: GEOAPIFY_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "geoapify_credential_missing",
        message: "Geoapify API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "geoapify_invalid_endpoint",
        message: "Geoapify request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "geoapify_deadline_exceeded",
        message: "Geoapify request exceeded its deadline.",
      },
      inputLimit: {
        code: "geoapify_input_limit",
        message: "Geoapify request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "geoapify_output_limit",
        message: "Geoapify response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "geoapify_outcome_unknown",
        transportMessage: () => "Geoapify read request failed due to a network or transport error.",
        serverErrorMessage: "Geoapify returned an unexpected server error.",
        interruptedMessage: "Geoapify response stream was interrupted.",
        unparseableWriteMessage: "Geoapify returned an unparseable response.",
      },
      invalidResponse: {
        code: "geoapify_invalid_response",
        message: "Geoapify returned invalid JSON.",
      },
      httpError: geoapifyHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKey(value, apiKey)) as T;
  }

  async function probe() {
    const { body } = await transport.send({
      path: "/v1/geocode/search",
      method: "GET",
      query: { text: "Berlin", limit: 1 },
    });
    const parsed = parseFeatureCollection(body);
    return sanitize({
      connected: true,
      sampleCount: parsed.count,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as GeoapifyToolName) {
      case "geoapify_geocode_search": {
        assertAllowedKeys(args, ["text", "lang", "limit", "filter"]);
        const query: Record<string, unknown> = {
          text: requiredText(args, "text", 300),
          limit: optionalInt(args, "limit", 1, 50) ?? 5,
        };
        const lang = optionalPattern(args, "lang", LANG_PATTERN);
        if (lang !== undefined) query.lang = lang;
        const filter = optionalPattern(args, "filter", FILTER_PATTERN);
        if (filter !== undefined) query.filter = filter;
        const { body } = await transport.send({ path: "/v1/geocode/search", method: "GET", query });
        return sanitize(parseFeatureCollection(body));
      }

      case "geoapify_geocode_reverse": {
        assertAllowedKeys(args, ["lat", "lon", "lang", "limit"]);
        const query: Record<string, unknown> = {
          lat: requiredCoord(args, "lat", -90, 90),
          lon: requiredCoord(args, "lon", -180, 180),
          limit: optionalInt(args, "limit", 1, 20) ?? 5,
        };
        const lang = optionalPattern(args, "lang", LANG_PATTERN);
        if (lang !== undefined) query.lang = lang;
        const { body } = await transport.send({ path: "/v1/geocode/reverse", method: "GET", query });
        return sanitize(parseFeatureCollection(body));
      }

      case "geoapify_autocomplete": {
        assertAllowedKeys(args, ["text", "lang", "limit", "filter"]);
        const query: Record<string, unknown> = {
          text: requiredText(args, "text", 300),
          limit: optionalInt(args, "limit", 1, 20) ?? 5,
        };
        const lang = optionalPattern(args, "lang", LANG_PATTERN);
        if (lang !== undefined) query.lang = lang;
        const filter = optionalPattern(args, "filter", FILTER_PATTERN);
        if (filter !== undefined) query.filter = filter;
        const { body } = await transport.send({ path: "/v1/geocode/autocomplete", method: "GET", query });
        return sanitize(parseFeatureCollection(body));
      }

      case "geoapify_search_places": {
        assertAllowedKeys(args, ["categories", "lat", "lon", "radius_meters", "limit", "offset", "lang"]);
        const categories = optionalPattern(args, "categories", CATEGORIES_PATTERN);
        if (!categories) {
          throw new HttpError(422, "categories is required and must contain valid Geoapify categories.", {
            code: "geoapify_invalid_arguments",
          });
        }
        const lat = requiredCoord(args, "lat", -90, 90);
        const lon = requiredCoord(args, "lon", -180, 180);
        const radius = optionalInt(args, "radius_meters", 1, 50000) ?? 1000;
        const limit = optionalInt(args, "limit", 1, 50) ?? 20;
        const offset = optionalInt(args, "offset", 0, 1000) ?? 0;
        const query: Record<string, unknown> = {
          categories,
          filter: `circle:${lon},${lat},${radius}`,
          bias: `proximity:${lon},${lat}`,
          limit,
          offset,
        };
        const lang = optionalPattern(args, "lang", LANG_PATTERN);
        if (lang !== undefined) query.lang = lang;
        const { body } = await transport.send({ path: "/v2/places", method: "GET", query });
        const parsed = parseFeatureCollection(body);
        return sanitize({
          count: parsed.count,
          offset,
          limit,
          places: parsed.results,
        });
      }

      case "geoapify_ip_geolocation": {
        assertAllowedKeys(args, ["ip"]);
        const ip = requiredIp(args);
        const { body } = await transport.send({
          path: "/v1/ipinfo",
          method: "GET",
          query: { ip },
        });
        return sanitize(parseIpInfoResponse(body));
      }

      default:
        throw new HttpError(404, `Unknown Geoapify tool: ${name}`, {
          code: "geoapify_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
