import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import {
  IPGEOLOCATION_API_URL,
  IPGEOLOCATION_METHOD,
  IPGEOLOCATION_TOOLS,
  ipgeolocationOperation,
  ipgeolocationRisk,
  isCurrentIpGeolocationCatalogEntry,
} from "./catalog.js";

export {
  IPGEOLOCATION_API_URL,
  IPGEOLOCATION_METHOD,
  IPGEOLOCATION_TOOLS,
  ipgeolocationRisk,
  isCurrentIpGeolocationCatalogEntry,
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

function optionalNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function optionalBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if ((lower === "authorization" || lower === "x-api-key") && value.trim()) {
      const trimmed = value.trim();
      return /^bearer\s+/i.test(trimmed) ? trimmed.replace(/^bearer\s+/i, "").trim() : trimmed;
    }
  }
  throw failure(401, "ipgeolocation_missing_key", "IPGeolocation API key is required.");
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
    throw failure(502, "ipgeolocation_invalid_response", `IPGeolocation returned an invalid ${label} payload.`);
  }
  return value;
}

export function isIpGeolocationConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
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
  if (rawUrl !== IPGEOLOCATION_API_URL) return false;
  if (template && template !== "ipgeolocation") return false;
  if (method && method !== IPGEOLOCATION_METHOD) return false;
  return true;
}

export function ipgeolocationClient(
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
    parsedUrl.searchParams.set("apiKey", apiKey);
    return request(parsedUrl.toString(), { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: IPGEOLOCATION_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: { code: "ipgeolocation_missing_key", message: "IPGeolocation API key is required." },
      invalidEndpoint: { code: "ipgeolocation_invalid_endpoint", message: "IPGeolocation request URL is outside the allowed origin." },
      deadlineExceeded: { code: "ipgeolocation_deadline_exceeded", message: "IPGeolocation request timed out." },
      inputLimit: { code: "ipgeolocation_input_limit", message: "IPGeolocation request payload exceeds the size limit." },
      outputLimit: { code: "ipgeolocation_output_limit", message: "IPGeolocation response exceeds the 4 MiB size limit." },
      outcomeUnknown: {
        code: "ipgeolocation_outcome_unknown",
        transportMessage: () => "IPGeolocation request failed due to a transport error.",
        serverErrorMessage: "IPGeolocation returned a server error.",
        interruptedMessage: "IPGeolocation request was interrupted.",
        unparseableWriteMessage: "IPGeolocation returned an unparseable response.",
      },
      invalidResponse: { code: "ipgeolocation_invalid_response", message: "IPGeolocation returned an invalid response payload." },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "ipgeolocation_auth_failed", `IPGeolocation rejected the API key (HTTP ${status}).`);
        }
        if (status === 404) {
          return failure(404, "ipgeolocation_not_found", "IPGeolocation resource was not found.");
        }
        if (status === 429) {
          return failure(429, "ipgeolocation_rate_limited", "IPGeolocation rate limit exceeded.");
        }
        return failure(status >= 500 ? 502 : status, "ipgeolocation_http_error", `IPGeolocation returned HTTP ${status}.`);
      },
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKeyInValue(value, apiKey)) as T;
  }

  async function sendRead(path: string, extraHeaders?: Record<string, string>): Promise<unknown> {
    try {
      const res = await transport.send({ method: "GET", path, headers: extraHeaders });
      return res.body;
    } catch (err) {
      if (err instanceof HttpError) {
        const code = typeof (err.details as { code?: unknown } | undefined)?.code === "string"
          ? (err.details as { code: string }).code
          : "ipgeolocation_request_failed";
        throw failure(err.status, code, redactKeyInValue(err.message, apiKey) as string);
      }
      if (err instanceof Error) {
        throw failure(502, "ipgeolocation_request_failed", redactKeyInValue(err.message, apiKey) as string);
      }
      throw failure(502, "ipgeolocation_request_failed", "IPGeolocation request failed.");
    }
  }

  return {
    async probe() {
      const body = expectObject(await sendRead("/ipgeo?ip=8.8.8.8"), "ipgeo");
      const sampleIp = optionalString(body.ip);
      if (!sampleIp) {
        throw failure(502, "ipgeolocation_invalid_response", "IPGeolocation probe response is missing ip.");
      }
      return sanitize({
        ok: true,
        sampleIp,
        sampleCountry: optionalString(body.country_name),
      });
    },

    async invoke(name: string, parameters: unknown) {
      const op = ipgeolocationOperation(name);
      if (!op) {
        throw failure(404, "ipgeolocation_unknown_tool", `Unknown IPGeolocation tool: ${name}`);
      }
      const parsed = op.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ");
        throw failure(422, "ipgeolocation_invalid_arguments", msg);
      }
      const args = parsed.data as Record<string, unknown>;

      switch (op.name) {
        case "ipgeolocation_lookup_ip": {
          const params = new URLSearchParams();
          if (typeof args.ip === "string") params.set("ip", args.ip);
          if (typeof args.lang === "string") params.set("lang", args.lang);
          const qs = params.toString();
          const body = expectObject(await sendRead(`/ipgeo${qs ? `?${qs}` : ""}`), "ipgeo");
          const ip = optionalString(body.ip);
          if (!ip) {
            throw failure(502, "ipgeolocation_invalid_response", "IPGeolocation ipgeo response is missing ip.");
          }
          const tz = isPlainObject(body.time_zone)
            ? {
                name: optionalString(body.time_zone.name),
                offset: optionalNumber(body.time_zone.offset),
                currentTime: optionalString(body.time_zone.current_time),
                isDst: optionalBoolean(body.time_zone.is_dst),
              }
            : null;
          const currency = isPlainObject(body.currency)
            ? {
                code: optionalString(body.currency.code),
                name: optionalString(body.currency.name),
                symbol: optionalString(body.currency.symbol),
              }
            : null;
          return sanitize({
            ip,
            continentCode: optionalString(body.continent_code),
            continentName: optionalString(body.continent_name),
            countryCode2: optionalString(body.country_code2),
            countryCode3: optionalString(body.country_code3),
            countryName: optionalString(body.country_name),
            stateProv: optionalString(body.state_prov),
            city: optionalString(body.city),
            zipcode: optionalString(body.zipcode),
            latitude: optionalNumber(body.latitude),
            longitude: optionalNumber(body.longitude),
            isp: optionalString(body.isp),
            organization: optionalString(body.organization),
            timeZone: tz,
            currency,
          });
        }

        case "ipgeolocation_get_timezone": {
          const params = new URLSearchParams();
          if (typeof args.tz === "string") params.set("tz", args.tz);
          if (typeof args.ip === "string") params.set("ip", args.ip);
          if (typeof args.location === "string") params.set("location", args.location);
          if (typeof args.lat === "number" && typeof args.long === "number") {
            params.set("lat", String(args.lat));
            params.set("long", String(args.long));
          }
          const qs = params.toString();
          const body = expectObject(await sendRead(`/timezone${qs ? `?${qs}` : ""}`), "timezone");
          const timezone = optionalString(body.timezone);
          if (!timezone) {
            throw failure(502, "ipgeolocation_invalid_response", "IPGeolocation timezone response is missing timezone.");
          }
          return sanitize({
            timezone,
            timezoneOffset: optionalNumber(body.timezone_offset),
            timezoneOffsetWithDst: optionalNumber(body.timezone_offset_with_dst),
            date: optionalString(body.date),
            dateTime: optionalString(body.date_time),
            dateTimeTxt: optionalString(body.date_time_txt),
            isDst: optionalBoolean(body.is_dst),
            dstSavings: optionalNumber(body.dst_savings),
            geo: isPlainObject(body.geo)
              ? {
                  countryName: optionalString(body.geo.country_name),
                  stateProv: optionalString(body.geo.state_prov),
                  city: optionalString(body.geo.city),
                }
              : null,
          });
        }

        case "ipgeolocation_get_astronomy": {
          const params = new URLSearchParams();
          if (typeof args.location === "string") params.set("location", args.location);
          if (typeof args.ip === "string") params.set("ip", args.ip);
          if (typeof args.lat === "number" && typeof args.long === "number") {
            params.set("lat", String(args.lat));
            params.set("long", String(args.long));
          }
          if (typeof args.date === "string") params.set("date", args.date);
          const qs = params.toString();
          const body = expectObject(await sendRead(`/astronomy${qs ? `?${qs}` : ""}`), "astronomy");
          const date = optionalString(body.date);
          if (!date) {
            throw failure(502, "ipgeolocation_invalid_response", "IPGeolocation astronomy response is missing date.");
          }
          return sanitize({
            location: isPlainObject(body.location)
              ? {
                  location: optionalString(body.location.location),
                  country: optionalString(body.location.country),
                  state: optionalString(body.location.state),
                  city: optionalString(body.location.city),
                  latitude: optionalNumber(body.location.latitude),
                  longitude: optionalNumber(body.location.longitude),
                }
              : null,
            date,
            currentTime: optionalString(body.current_time),
            sunrise: optionalString(body.sunrise),
            sunset: optionalString(body.sunset),
            solarNoon: optionalString(body.solar_noon),
            dayLength: optionalString(body.day_length),
            moonrise: optionalString(body.moonrise),
            moonset: optionalString(body.moonset),
            moonStatus: optionalString(body.moon_status),
          });
        }

        case "ipgeolocation_parse_user_agent": {
          const userAgent = args.userAgent as string;
          const body = expectObject(
            await sendRead("/user-agent", { "User-Agent": userAgent }),
            "user-agent",
          );
          const userAgentString = optionalString(body.userAgentString);
          const uaName = optionalString(body.name);
          if (!userAgentString && !uaName) {
            throw failure(502, "ipgeolocation_invalid_response", "IPGeolocation user-agent response is missing identity fields.");
          }
          return sanitize({
            userAgentString,
            name: uaName,
            type: optionalString(body.type),
            version: optionalString(body.version),
            versionMajor: optionalString(body.versionMajor),
            device: isPlainObject(body.device)
              ? {
                  name: optionalString(body.device.name),
                  type: optionalString(body.device.type),
                  brand: optionalString(body.device.brand),
                }
              : null,
            engine: isPlainObject(body.engine)
              ? {
                  name: optionalString(body.engine.name),
                  type: optionalString(body.engine.type),
                  version: optionalString(body.engine.version),
                }
              : null,
            operatingSystem: isPlainObject(body.operatingSystem)
              ? {
                  name: optionalString(body.operatingSystem.name),
                  type: optionalString(body.operatingSystem.type),
                  version: optionalString(body.operatingSystem.version),
                }
              : null,
          });
        }
      }
    },
  };
}
