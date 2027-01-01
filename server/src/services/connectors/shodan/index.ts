import { isIP } from "node:net";
import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  SHODAN_BASE_URL,
  type ShodanToolName,
} from "./catalog.js";

export {
  SHODAN_BASE_URL,
  SHODAN_METHOD,
  SHODAN_TOOLS,
  isCurrentShodanCatalogEntry,
  isShodanConnection,
  shodanRisk,
  type ShodanToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const HOSTNAME_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "shodan_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "shodan_invalid_arguments",
      });
    }
  }
}

function normalizeHostname(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new HttpError(422, `${fieldName} must be a valid bare hostname.`, {
      code: "shodan_invalid_arguments",
    });
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 253 || !HOSTNAME_PATTERN.test(normalized)) {
    throw new HttpError(422, `${fieldName} "${raw}" is not a valid bare hostname.`, {
      code: "shodan_invalid_arguments",
    });
  }
  return normalized;
}

function normalizeIp(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new HttpError(422, `${fieldName} must be a valid IPv4 or IPv6 address.`, {
      code: "shodan_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 45 || isIP(trimmed) === 0) {
    throw new HttpError(422, `${fieldName} "${raw}" is not a valid IPv4 or IPv6 address.`, {
      code: "shodan_invalid_arguments",
    });
  }
  return trimmed;
}

function optionalQuery(obj: Record<string, unknown>): string | undefined {
  const raw = obj.query;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new HttpError(422, "query must be a string.", {
      code: "shodan_invalid_arguments",
    });
  }
  const trimmed = raw.trim();
  if (trimmed.length > 64 || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, "query must be at most 64 characters without line breaks.", {
      code: "shodan_invalid_arguments",
    });
  }
  return trimmed || undefined;
}

function optionalBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${key} must be a boolean.`, {
      code: "shodan_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "shodan_invalid_arguments",
    });
  }
  return value;
}

function shodanHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "Shodan API key was rejected.", {
      code: "shodan_auth_failed",
    });
  }
  if (status === 403) {
    return new HttpError(403, "Shodan denied access (higher plan tier or membership required).", {
      code: "shodan_forbidden",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Shodan rejected the query parameters.", {
      code: "shodan_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "No Shodan information available for that resource.", {
      code: "shodan_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Shodan rate limit was exceeded.", {
      code: "shodan_rate_limited",
    });
  }
  return new HttpError(502, `Shodan returned HTTP ${status}.`, {
    code: "shodan_upstream_error",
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

function parseApiInfoResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Shodan returned an invalid api-info response.", {
      code: "shodan_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (
    typeof record.plan !== "string" ||
    !record.plan.trim() ||
    typeof record.query_credits !== "number" ||
    !Number.isFinite(record.query_credits) ||
    typeof record.scan_credits !== "number" ||
    !Number.isFinite(record.scan_credits)
  ) {
    throw new HttpError(502, "Shodan returned a malformed api-info payload.", {
      code: "shodan_invalid_response",
    });
  }
  return record;
}

function parseDnsMapResponse(
  body: unknown,
  kind: "dns_resolve" | "dns_reverse",
  scrub: (value: string) => string,
): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, `Shodan returned an invalid ${kind} response.`, {
      code: "shodan_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.error === "string") {
    throw new HttpError(403, `Shodan ${kind} error: ${scrub(record.error)}`, {
      code: "shodan_forbidden",
    });
  }
  const entries = Object.entries(record);
  if (entries.length === 0) {
    throw new HttpError(502, `Shodan returned an empty ${kind} response.`, {
      code: "shodan_invalid_response",
    });
  }
  for (const [, value] of entries) {
    if (kind === "dns_resolve") {
      if (value !== null && typeof value !== "string") {
        throw new HttpError(502, "Shodan returned a malformed dns_resolve value.", {
          code: "shodan_invalid_response",
        });
      }
    } else if (
      value !== null &&
      (!Array.isArray(value) || value.some(item => typeof item !== "string"))
    ) {
      throw new HttpError(502, "Shodan returned a malformed dns_reverse value.", {
        code: "shodan_invalid_response",
      });
    }
  }
  return record;
}

function parsePortsResponse(body: unknown): number[] {
  if (!Array.isArray(body) || body.length === 0 || body.some(item => typeof item !== "number" || !Number.isInteger(item))) {
    throw new HttpError(502, "Shodan returned an invalid ports list.", {
      code: "shodan_invalid_response",
    });
  }
  return body as number[];
}

function parseProtocolsResponse(body: unknown): Array<{ name: string; description: string }> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Shodan returned an invalid protocols map.", {
      code: "shodan_invalid_response",
    });
  }
  const entries = Object.entries(body as Record<string, unknown>);
  if (entries.length === 0) {
    throw new HttpError(502, "Shodan returned an empty protocols map.", {
      code: "shodan_invalid_response",
    });
  }
  return entries.map(([name, description]) => {
    if (typeof description !== "string") {
      throw new HttpError(502, "Shodan returned a malformed protocol description.", {
        code: "shodan_invalid_response",
      });
    }
    return { name, description };
  });
}

function parseHostResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Shodan returned an invalid host response.", {
      code: "shodan_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.ip_str !== "string" || !record.ip_str.trim()) {
    throw new HttpError(502, "Shodan returned a host payload missing ip_str.", {
      code: "shodan_invalid_response",
    });
  }
  return record;
}

export function shodanClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "shodan_credential_missing",
    message: "Shodan API key is missing or invalid.",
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
    baseUrl: SHODAN_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "shodan_credential_missing",
        message: "Shodan API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "shodan_invalid_endpoint",
        message: "Shodan request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "shodan_deadline_exceeded",
        message: "Shodan request exceeded its deadline.",
      },
      inputLimit: {
        code: "shodan_input_limit",
        message: "Shodan request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "shodan_output_limit",
        message: "Shodan response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "shodan_outcome_unknown",
        transportMessage: () => "Shodan request failed with an unknown transport error.",
        serverErrorMessage: "Shodan returned an unexpected server error.",
        interruptedMessage: "Shodan response stream was interrupted.",
        unparseableWriteMessage: "Shodan returned an unparseable response.",
      },
      invalidResponse: {
        code: "shodan_invalid_response",
        message: "Shodan returned invalid JSON.",
      },
      httpError: shodanHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKey(value, apiKey)) as T;
  }

  async function probe() {
    const { body } = await transport.send({ path: "/api-info", method: "GET" });
    const info = parseApiInfoResponse(body);
    return sanitize({
      connected: true,
      plan: info.plan,
      query_credits: info.query_credits,
      scan_credits: info.scan_credits,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as ShodanToolName) {
      case "shodan_get_api_info": {
        assertAllowedKeys(args, []);
        const { body } = await transport.send({ path: "/api-info", method: "GET" });
        return sanitize(parseApiInfoResponse(body));
      }

      case "shodan_dns_resolve": {
        assertAllowedKeys(args, ["hostnames"]);
        if (!Array.isArray(args.hostnames) || args.hostnames.length < 1 || args.hostnames.length > 100) {
          throw new HttpError(422, "hostnames must be an array of 1 to 100 bare hostnames.", {
            code: "shodan_invalid_arguments",
          });
        }
        const hostnames = args.hostnames.map((h, i) => normalizeHostname(h, `hostnames[${i}]`));
        const { body } = await transport.send({
          path: "/dns/resolve",
          method: "GET",
          query: { hostnames: hostnames.join(",") },
        });
        const resolved = parseDnsMapResponse(body, "dns_resolve", msg => sanitize(msg));
        return sanitize({ count: Object.keys(resolved).length, resolved });
      }

      case "shodan_dns_reverse": {
        assertAllowedKeys(args, ["ips"]);
        if (!Array.isArray(args.ips) || args.ips.length < 1 || args.ips.length > 100) {
          throw new HttpError(422, "ips must be an array of 1 to 100 IP addresses.", {
            code: "shodan_invalid_arguments",
          });
        }
        const ips = args.ips.map((ip, i) => normalizeIp(ip, `ips[${i}]`));
        const { body } = await transport.send({
          path: "/dns/reverse",
          method: "GET",
          query: { ips: ips.join(",") },
        });
        const hostnames = parseDnsMapResponse(body, "dns_reverse", msg => sanitize(msg));
        return sanitize({ count: Object.keys(hostnames).length, hostnames });
      }

      case "shodan_list_ports": {
        assertAllowedKeys(args, ["limit", "offset"]);
        const limit = optionalInt(args, "limit", 1, 1000) ?? 100;
        const offset = optionalInt(args, "offset", 0, 10000) ?? 0;
        const { body } = await transport.send({ path: "/shodan/ports", method: "GET" });
        const all = parsePortsResponse(body);
        const page = all.slice(offset, offset + limit);
        const hasMore = offset + page.length < all.length;
        return sanitize({
          totalCount: all.length,
          count: page.length,
          offset,
          hasMore,
          nextOffset: hasMore ? offset + page.length : null,
          ports: page,
        });
      }

      case "shodan_list_protocols": {
        assertAllowedKeys(args, ["query", "limit", "offset"]);
        const filter = optionalQuery(args)?.toLowerCase();
        const limit = optionalInt(args, "limit", 1, 500) ?? 50;
        const offset = optionalInt(args, "offset", 0, 5000) ?? 0;
        const { body } = await transport.send({ path: "/shodan/protocols", method: "GET" });
        const all = parseProtocolsResponse(body);
        const filtered = filter
          ? all.filter(
              item =>
                item.name.toLowerCase().includes(filter) ||
                item.description.toLowerCase().includes(filter),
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
          protocols: page,
        });
      }

      case "shodan_get_host": {
        assertAllowedKeys(args, ["ip", "minify", "history"]);
        const ip = normalizeIp(args.ip, "ip");
        const minify = optionalBool(args, "minify") ?? true;
        const history = optionalBool(args, "history");
        const query: Record<string, unknown> = { minify };
        if (history !== undefined) query.history = history;
        const { body } = await transport.send({
          path: `/shodan/host/${encodeURIComponent(ip)}`,
          method: "GET",
          query,
        });
        return sanitize(parseHostResponse(body));
      }

      default:
        throw new HttpError(404, `Unknown Shodan tool: ${name}`, {
          code: "shodan_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
