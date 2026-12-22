import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import {
  IPSTACK_API_URL,
  IPSTACK_METHOD,
  IPSTACK_TOOLS,
  ipstackOperations,
  ipstackRisk,
  isCurrentIpstackCatalogEntry,
  isIpstackConnection,
} from "./catalog.js";

export {
  IPSTACK_API_URL,
  IPSTACK_METHOD,
  IPSTACK_TOOLS,
  ipstackOperations,
  ipstackRisk,
  isCurrentIpstackCatalogEntry,
  isIpstackConnection,
} from "./catalog.js";

export type IpstackRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string, extra?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...extra });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  const encoded = encodeURIComponent(apiKey);
  let out = text.split(apiKey).join("[REDACTED]");
  if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
  out = out.replace(/access_key=[^&\s]+/gi, "access_key=[REDACTED]");
  return out;
}

function redactValue(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactKey(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactKey(k, apiKey)] = redactValue(v, apiKey);
    }
    return out;
  }
  return value;
}

function mapIpstackApiError(body: Record<string, unknown>, apiKey: string, sanitize: (v: unknown) => unknown): HttpError {
  const err = record(body.error);
  const errCode = typeof err?.code === "number" ? err.code : null;
  const errType = typeof err?.type === "string" ? err.type : "";
  const rawInfo = typeof err?.info === "string" ? err.info : "ipstack API returned an error.";
  const safeInfo = String(sanitize(redactKey(rawInfo, apiKey)));

  if (errCode === 101 || errType === "invalid_access_key" || errType === "missing_access_key") {
    return failure(401, "ipstack_unauthorized", safeInfo);
  }
  if (errCode === 104 || errType === "usage_limit_reached") {
    return failure(429, "ipstack_rate_limited", safeInfo, { retryable: false });
  }
  if (errCode === 106 || errType === "rate_limit_reached") {
    return failure(429, "ipstack_rate_limited", safeInfo, { retryable: true });
  }
  if (
    errCode === 105 ||
    errCode === 303 ||
    errType === "https_access_restricted" ||
    errType === "function_access_restricted" ||
    errType === "batch_not_supported_on_plan"
  ) {
    return failure(403, "ipstack_forbidden", safeInfo);
  }
  if (errCode === 103 || errCode === 301 || errCode === 302) {
    return failure(422, "ipstack_arguments_invalid", safeInfo);
  }
  return failure(502, "ipstack_request_failed", safeInfo);
}

function summarizeIpRecord(row: Record<string, unknown>, allowOmittedIp = false) {
  const hasIp = typeof row.ip === "string" && row.ip.length > 0;
  if (!hasIp && (!allowOmittedIp || Object.keys(row).length === 0)) {
    throw failure(502, "ipstack_invalid_response", "ipstack returned a geolocation record without an IP address.");
  }
  const location = record(row.location);
  const timeZone = record(row.time_zone);
  const currency = record(row.currency);
  const connection = record(row.connection);
  const security = record(row.security);

  return {
    ip: hasIp ? (row.ip as string) : null,
    type: typeof row.type === "string" ? row.type : null,
    hostname: typeof row.hostname === "string" ? row.hostname : null,
    continentCode: typeof row.continent_code === "string" ? row.continent_code : null,
    continentName: typeof row.continent_name === "string" ? row.continent_name : null,
    countryCode: typeof row.country_code === "string" ? row.country_code : null,
    countryName: typeof row.country_name === "string" ? row.country_name : null,
    regionCode: typeof row.region_code === "string" ? row.region_code : null,
    regionName: typeof row.region_name === "string" ? row.region_name : null,
    city: typeof row.city === "string" ? row.city : null,
    zip: typeof row.zip === "string" ? row.zip : null,
    latitude: typeof row.latitude === "number" ? row.latitude : null,
    longitude: typeof row.longitude === "number" ? row.longitude : null,
    location: location
      ? {
          capital: typeof location.capital === "string" ? location.capital : null,
          callingCode: typeof location.calling_code === "string" ? location.calling_code : null,
          isEu: typeof location.is_eu === "boolean" ? location.is_eu : null,
          countryFlagEmoji: typeof location.country_flag_emoji === "string" ? location.country_flag_emoji : null,
          languages: Array.isArray(location.languages)
            ? location.languages
                .map((lang) => record(lang))
                .filter((lang): lang is Record<string, unknown> => lang !== null)
                .map((lang) => ({
                  code: typeof lang.code === "string" ? lang.code : null,
                  name: typeof lang.name === "string" ? lang.name : null,
                }))
            : [],
        }
      : null,
    timeZone: timeZone
      ? {
          id: typeof timeZone.id === "string" ? timeZone.id : null,
          code: typeof timeZone.code === "string" ? timeZone.code : null,
          gmtOffset: typeof timeZone.gmt_offset === "number" ? timeZone.gmt_offset : null,
          isDaylightSaving: typeof timeZone.is_daylight_saving === "boolean" ? timeZone.is_daylight_saving : null,
        }
      : null,
    currency: currency
      ? {
          code: typeof currency.code === "string" ? currency.code : null,
          name: typeof currency.name === "string" ? currency.name : null,
          symbol: typeof currency.symbol === "string" ? currency.symbol : null,
        }
      : null,
    connection: connection
      ? {
          asn: typeof connection.asn === "number" ? connection.asn : null,
          isp: typeof connection.isp === "string" ? connection.isp : null,
        }
      : null,
    security: security
      ? {
          isProxy: typeof security.is_proxy === "boolean" ? security.is_proxy : null,
          proxyType: typeof security.proxy_type === "string" ? security.proxy_type : null,
          isCrawler: typeof security.is_crawler === "boolean" ? security.is_crawler : null,
          isTor: typeof security.is_tor === "boolean" ? security.is_tor : null,
          threatLevel: typeof security.threat_level === "string" ? security.threat_level : null,
        }
      : null,
  };
}

function buildQuery(args: Record<string, unknown>): Record<string, unknown> {
  const query: Record<string, unknown> = {};
  if (args.hostname === true) query.hostname = "1";
  if (args.security === true) query.security = "1";
  if (typeof args.language === "string") query.language = args.language;
  if (typeof args.fields === "string") {
    const tokens = args.fields.split(",").map((part) => part.trim()).filter(Boolean);
    query.fields = tokens.includes("ip") ? args.fields : `ip,${args.fields}`;
  }
  return query;
}

export function ipstackClient(
  headers: Record<string, string>,
  request: IpstackRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "ipstack_credential_missing",
    message: "ipstack API access key is missing or invalid.",
  });

  const stripAuthRequest: IpstackRequest = (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("Authorization");
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: IPSTACK_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "ipstack_credential_missing",
        message: "ipstack API access key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "ipstack_invalid_endpoint",
        message: "ipstack request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "ipstack_deadline_exceeded",
        message: "ipstack request timed out before completing.",
      },
      inputLimit: {
        code: "ipstack_input_limit",
        message: "ipstack request exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "ipstack_output_limit",
        message: "ipstack response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "ipstack_request_failed",
        transportMessage: () => "ipstack request failed due to a network error.",
        serverErrorMessage: "ipstack returned a server error.",
        interruptedMessage: "ipstack response was interrupted.",
        unparseableWriteMessage: "ipstack returned an invalid response.",
      },
      invalidResponse: {
        code: "ipstack_invalid_response",
        message: "ipstack returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401) return failure(401, "ipstack_unauthorized", "ipstack rejected the API access key.");
        if (status === 403) return failure(403, "ipstack_forbidden", "ipstack denied access on the current plan.");
        if (status === 404) return failure(404, "ipstack_not_found", "ipstack resource was not found.");
        if (status === 400 || status === 422) return failure(422, "ipstack_arguments_invalid", "ipstack rejected the request parameters.");
        if (status === 429) return failure(429, "ipstack_rate_limited", "ipstack rate limit exceeded.");
        return failure(502, "ipstack_request_failed", `ipstack request failed (${status}).`);
      },
    },
  });

  async function sleepWithAbort(ms: number): Promise<void> {
    if (signal?.aborted) {
      throw failure(504, "ipstack_deadline_exceeded", "ipstack request timed out before completing.");
    }
    if (deadlineAt !== undefined && Date.now() + ms >= deadlineAt) {
      throw failure(429, "ipstack_rate_limited", "ipstack rate limit exceeded.");
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(failure(504, "ipstack_deadline_exceeded", "ipstack request timed out before completing."));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function getJson(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const response = await transport.send({
          path,
          method: "GET",
          query: { ...query, access_key: apiKey },
        });
        const sanitized = transport.sanitize(redactValue(response.body, apiKey));
        const obj = record(sanitized);
        if (obj && obj.success === false) {
          throw mapIpstackApiError(obj, apiKey, transport.sanitize);
        }
        return sanitized;
      } catch (error) {
        if (error instanceof HttpError) {
          const details = record(error.details) ?? {};
          const code = typeof details.code === "string" ? details.code : "ipstack_request_failed";
          if (error.status === 429 && details.retryable !== false && attempt < 2) {
            await sleepWithAbort(1100 * (attempt + 1));
            continue;
          }
          throw failure(error.status, code, String(transport.sanitize(redactKey(error.message, apiKey))));
        }
        const rawMessage = error instanceof Error ? error.message : String(error);
        throw failure(502, "ipstack_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
      }
    }
    throw failure(429, "ipstack_rate_limited", "ipstack rate limit exceeded.");
  }

  async function probe() {
    const raw = await getJson("/check", { fields: "ip,country_code" });
    const data = record(raw);
    if (!data || typeof data.ip !== "string" || data.ip.length === 0) {
      throw failure(502, "ipstack_invalid_response", "ipstack probe returned an unexpected payload.");
    }
    return {
      ok: true,
      ip: data.ip,
      countryCode: typeof data.country_code === "string" ? data.country_code : null,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = ipstackOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "ipstack_tool_not_found", `Unknown ipstack tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "ipstack_arguments_invalid", "Invalid ipstack action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "ipstack_lookup_ip": {
        const ip = args.ip as string;
        const raw = await getJson(`/${encodeURIComponent(ip)}`, buildQuery(args));
        const data = record(raw);
        if (!data) throw failure(502, "ipstack_invalid_response", "ipstack returned a non-object geolocation payload.");
        return summarizeIpRecord(data, typeof args.fields === "string");
      }

      case "ipstack_lookup_requester": {
        const raw = await getJson("/check", buildQuery(args));
        const data = record(raw);
        if (!data) throw failure(502, "ipstack_invalid_response", "ipstack returned a non-object requester payload.");
        return summarizeIpRecord(data, typeof args.fields === "string");
      }

      case "ipstack_bulk_lookup": {
        const ips = args.ips as string[];
        const path = `/${ips.map((ip) => encodeURIComponent(ip)).join(",")}`;
        const raw = await getJson(path, buildQuery(args));
        const list = Array.isArray(raw) ? raw : ips.length === 1 && record(raw) ? [raw] : null;
        if (!list) {
          throw failure(502, "ipstack_invalid_response", "ipstack bulk lookup returned a non-array payload.");
        }
        const allowOmittedIp = typeof args.fields === "string";
        const results = list.map((item) => {
          const obj = record(item);
          if (!obj) throw failure(502, "ipstack_invalid_response", "ipstack bulk lookup returned a malformed entry.");
          return summarizeIpRecord(obj, allowOmittedIp);
        });
        return { count: results.length, results };
      }

      default:
        throw failure(404, "ipstack_tool_not_found", `Unknown ipstack tool: ${name}`);
    }
  }

  return { probe, invoke };
}
