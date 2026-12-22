import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import {
  WHOISXML_API_URL,
  WHOISXML_AVAILABILITY_URL,
  WHOISXML_METHOD,
  WHOISXML_TOOLS,
  WHOISXML_USER_API_URL,
  isCurrentWhoisXmlCatalogEntry,
  isWhoisXmlConnection,
  whoisXmlOperations,
  whoisXmlRisk,
} from "./catalog.js";

export {
  WHOISXML_API_URL,
  WHOISXML_AVAILABILITY_URL,
  WHOISXML_METHOD,
  WHOISXML_TOOLS,
  WHOISXML_USER_API_URL,
  isCurrentWhoisXmlCatalogEntry,
  isWhoisXmlConnection,
  whoisXmlOperations,
  whoisXmlRisk,
} from "./catalog.js";

export type WhoisXmlRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_DNS_LIMIT = 50;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  const encoded = encodeURIComponent(apiKey);
  let out = text.split(apiKey).join("[REDACTED]");
  if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
  out = out.replace(/apikey=[^&\s]+/gi, "apiKey=[REDACTED]");
  return out;
}

function redactValue(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactKey(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, redactKey(k, apiKey), {
        value: redactValue(v, apiKey),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function mapWhoisError(data: Record<string, unknown>, apiKey: string, sanitize: (v: unknown) => unknown): HttpError | null {
  const errMsg = record(data.ErrorMessage);
  if (errMsg) {
    const rawMsg = typeof errMsg.msg === "string" ? errMsg.msg : "WhoisXML API returned an error.";
    const safeMsg = String(sanitize(redactKey(rawMsg, apiKey)));
    const errCode = typeof errMsg.errorCode === "string" ? errMsg.errorCode : "";
    if (/auth|key|restrict/i.test(safeMsg) || errCode === "API_KEY_05" || errCode === "API_KEY_01") {
      return failure(401, "whoisxml_unauthorized", safeMsg);
    }
    if (/credit|balance|quota|limit/i.test(safeMsg)) {
      return failure(429, "whoisxml_rate_limited", safeMsg);
    }
    return failure(422, "whoisxml_arguments_invalid", safeMsg);
  }
  if (typeof data.code === "number" && data.code >= 400 && typeof data.messages === "string") {
    const safeMsg = String(sanitize(redactKey(data.messages, apiKey)));
    if (data.code === 401) return failure(401, "whoisxml_unauthorized", safeMsg);
    if (data.code === 403) return failure(403, "whoisxml_forbidden", safeMsg);
    if (data.code === 429) return failure(429, "whoisxml_rate_limited", safeMsg);
    if (data.code === 400 || data.code === 422) return failure(422, "whoisxml_arguments_invalid", safeMsg);
    return failure(502, "whoisxml_request_failed", safeMsg);
  }
  return null;
}

export function whoisXmlClient(
  headers: Record<string, string>,
  request: WhoisXmlRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "whoisxml_credential_missing",
    message: "WhoisXML API key is missing or invalid.",
  });

  const stripAuthRequest: WhoisXmlRequest = (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("Authorization");
    return request(url, { ...init, headers: outHeaders });
  };

  const sharedErrors = {
    credentialMissing: {
      code: "whoisxml_credential_missing",
      message: "WhoisXML API key is missing or invalid.",
    },
    invalidEndpoint: {
      code: "whoisxml_invalid_endpoint",
      message: "WhoisXML request URL is outside the allowed API origin.",
    },
    deadlineExceeded: {
      code: "whoisxml_deadline_exceeded",
      message: "WhoisXML request timed out before completing.",
    },
    inputLimit: {
      code: "whoisxml_input_limit",
      message: "WhoisXML request exceeds the maximum allowed size.",
    },
    outputLimit: {
      code: "whoisxml_output_limit",
      message: "WhoisXML response exceeds the 4 MiB output limit.",
    },
    outcomeUnknown: {
      code: "whoisxml_request_failed",
      transportMessage: () => "WhoisXML request failed due to a network error.",
      serverErrorMessage: "WhoisXML returned a server error.",
      interruptedMessage: "WhoisXML response was interrupted.",
      unparseableWriteMessage: "WhoisXML returned an invalid response.",
    },
    invalidResponse: {
      code: "whoisxml_invalid_response",
      message: "WhoisXML returned an invalid JSON response.",
    },
    httpError: (status: number) => {
      if (status === 401) return failure(401, "whoisxml_unauthorized", "WhoisXML rejected the API key.");
      if (status === 403) return failure(403, "whoisxml_forbidden", "WhoisXML denied access (check credits or plan).");
      if (status === 404) return failure(404, "whoisxml_not_found", "WhoisXML resource was not found.");
      if (status === 400 || status === 422) return failure(422, "whoisxml_arguments_invalid", "WhoisXML rejected the request parameters.");
      if (status === 429) return failure(429, "whoisxml_rate_limited", "WhoisXML rate limit exceeded.");
      return failure(502, "whoisxml_request_failed", `WhoisXML request failed (${status}).`);
    },
  };

  const mainTransport = createGovernedRestTransport({
    baseUrl: WHOISXML_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  const availabilityTransport = createGovernedRestTransport({
    baseUrl: WHOISXML_AVAILABILITY_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  const userTransport = createGovernedRestTransport({
    baseUrl: WHOISXML_USER_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  async function getJson(
    transport: ReturnType<typeof createGovernedRestTransport>,
    path: string,
    query: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({
        path,
        method: "GET",
        query: { ...query, apiKey },
      });
      const sanitized = transport.sanitize(redactValue(response.body, apiKey));
      const data = record(sanitized);
      if (!data) {
        throw failure(502, "whoisxml_invalid_response", "WhoisXML returned a non-object JSON payload.");
      }
      const apiErr = mapWhoisError(data, apiKey, transport.sanitize);
      if (apiErr) throw apiErr;
      return data;
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "whoisxml_request_failed";
        throw failure(error.status, code, String(transport.sanitize(redactKey(error.message, apiKey))));
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "whoisxml_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
    }
  }

  async function probe() {
    const data = await getJson(userTransport, "/service/account-balance");
    if (!Array.isArray(data.data)) {
      throw failure(502, "whoisxml_invalid_response", "WhoisXML balance probe returned an unexpected payload.");
    }
    return { ok: true, productCount: data.data.length };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = whoisXmlOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "whoisxml_tool_not_found", `Unknown WhoisXML tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "whoisxml_arguments_invalid", "Invalid WhoisXML action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "whoisxml_lookup_whois": {
        const domainName = args.domainName as string;
        const data = await getJson(mainTransport, "/whoisserver/WhoisService", {
          domainName,
          outputFormat: "JSON",
        });
        const whois = record(data.WhoisRecord);
        if (!whois || typeof whois.domainName !== "string") {
          throw failure(502, "whoisxml_invalid_response", "WhoisXML returned an unexpected WHOIS payload.");
        }
        const registrant = record(whois.registrant);
        const ns = record(whois.nameServers);
        const hostNames = Array.isArray(ns?.hostNames)
          ? ns.hostNames.filter((host): host is string => typeof host === "string")
          : [];
        return {
          domainName: whois.domainName,
          registrarName: typeof whois.registrarName === "string" ? whois.registrarName : null,
          createdDate: typeof whois.createdDate === "string" ? whois.createdDate : null,
          updatedDate: typeof whois.updatedDate === "string" ? whois.updatedDate : null,
          expiresDate: typeof whois.expiresDate === "string" ? whois.expiresDate : null,
          estimatedDomainAge: typeof whois.estimatedDomainAge === "number" ? whois.estimatedDomainAge : null,
          status: typeof whois.status === "string" ? whois.status : null,
          nameServers: hostNames,
          registrantOrganization: typeof registrant?.organization === "string" ? registrant.organization : null,
          registrantCountry: typeof registrant?.country === "string" ? registrant.country : null,
          registrantCountryCode: typeof registrant?.countryCode === "string" ? registrant.countryCode : null,
          dataError: typeof whois.dataError === "string" ? whois.dataError : null,
        };
      }

      case "whoisxml_lookup_dns": {
        const domainName = args.domainName as string;
        const types = typeof args.types === "string" ? args.types : "_all";
        const limit = typeof args.limit === "number" ? args.limit : DEFAULT_DNS_LIMIT;
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const data = await getJson(mainTransport, "/whoisserver/DNSService", {
          domainName,
          type: types,
          outputFormat: "JSON",
        });
        const dnsData = record(data.DNSData);
        if (!dnsData || typeof dnsData.domainName !== "string" || !Array.isArray(dnsData.dnsRecords)) {
          throw failure(502, "whoisxml_invalid_response", "WhoisXML returned an unexpected DNS payload.");
        }
        const validated: Record<string, unknown>[] = [];
        for (const item of dnsData.dnsRecords) {
          const obj = record(item);
          if (!obj || typeof obj.dnsType !== "string") {
            throw failure(502, "whoisxml_invalid_response", "WhoisXML returned a malformed DNS record entry.");
          }
          const summary: Record<string, unknown> = {
            dnsType: obj.dnsType,
            name: typeof obj.name === "string" ? obj.name : null,
            ttl: typeof obj.ttl === "number" ? obj.ttl : null,
            address: typeof obj.address === "string" ? obj.address : null,
            target: typeof obj.target === "string" ? obj.target : null,
            priority: typeof obj.priority === "number" ? obj.priority : null,
            strings: Array.isArray(obj.strings) ? obj.strings.filter((s): s is string => typeof s === "string") : null,
          };
          if (typeof obj.admin === "string") summary.admin = obj.admin;
          if (typeof obj.host === "string") summary.host = obj.host;
          if (typeof obj.serial === "number") summary.serial = obj.serial;
          if (typeof obj.refresh === "number") summary.refresh = obj.refresh;
          if (typeof obj.retry === "number") summary.retry = obj.retry;
          if (typeof obj.expire === "number") summary.expire = obj.expire;
          if (typeof obj.minimum === "number") summary.minimum = obj.minimum;
          if (typeof obj.flags === "number") summary.flags = obj.flags;
          if (typeof obj.tag === "string") summary.tag = obj.tag;
          if (typeof obj.value === "string") summary.value = obj.value;
          if (typeof obj.port === "number") summary.port = obj.port;
          if (typeof obj.weight === "number") summary.weight = obj.weight;
          validated.push(summary);
        }
        const sliced = validated.slice(offset, offset + limit);
        const hasMore = offset + sliced.length < validated.length;
        return {
          domainName: dnsData.domainName,
          dnsTypes: typeof dnsData.dnsTypes === "string" ? dnsData.dnsTypes : types,
          totalCount: validated.length,
          hasMore,
          nextOffset: hasMore ? offset + sliced.length : null,
          records: sliced,
        };
      }

      case "whoisxml_check_availability": {
        const domainName = args.domainName as string;
        const data = await getJson(availabilityTransport, "/api/v1", {
          domainName,
          outputFormat: "JSON",
        });
        const info = record(data.DomainInfo);
        if (!info || typeof info.domainName !== "string" || typeof info.domainAvailability !== "string") {
          throw failure(502, "whoisxml_invalid_response", "WhoisXML returned an unexpected domain availability payload.");
        }
        return {
          domainName: info.domainName,
          domainAvailability: info.domainAvailability,
          available: info.domainAvailability === "AVAILABLE" ? true : info.domainAvailability === "UNAVAILABLE" ? false : null,
        };
      }

      case "whoisxml_get_balance": {
        const data = await getJson(userTransport, "/service/account-balance");
        if (!Array.isArray(data.data)) {
          throw failure(502, "whoisxml_invalid_response", "WhoisXML returned an unexpected account balance payload.");
        }
        const products: Array<{ productId: number | null; productName: string | null; credits: number | null }> = [];
        for (const item of data.data) {
          const obj = record(item);
          if (!obj) {
            throw failure(502, "whoisxml_invalid_response", "WhoisXML returned a malformed balance entry.");
          }
          const product = record(obj.product);
          products.push({
            productId: typeof obj.product_id === "number" ? obj.product_id : null,
            productName: typeof product?.name === "string" ? product.name : null,
            credits: typeof obj.credits === "number" ? obj.credits : null,
          });
        }
        return { count: products.length, products };
      }

      default:
        throw failure(404, "whoisxml_tool_not_found", `Unknown WhoisXML tool: ${name}`);
    }
  }

  return { probe, invoke };
}
