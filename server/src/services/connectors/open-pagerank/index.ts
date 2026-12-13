import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  OPEN_PAGERANK_BASE_URL,
  type OpenPageRankToolName,
} from "./catalog.js";

export {
  OPEN_PAGERANK_BASE_URL,
  OPEN_PAGERANK_METHOD,
  OPEN_PAGERANK_TOOLS,
  isCurrentOpenPageRankCatalogEntry,
  isOpenPageRankConnection,
  openPageRankRisk,
  type OpenPageRankToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_DOMAINS = 100;
const DOMAIN_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "open_pagerank_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "open_pagerank_invalid_arguments",
      });
    }
  }
}

function optionalBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${key} must be a boolean.`, {
      code: "open_pagerank_invalid_arguments",
    });
  }
  return value;
}

function normalizeDomain(raw: unknown, fieldName: string): string {
  if (typeof raw !== "string") {
    throw new HttpError(422, `${fieldName} must be a valid bare domain hostname.`, {
      code: "open_pagerank_invalid_arguments",
    });
  }
  const normalized = raw.trim().toLowerCase();
  if (!normalized || normalized.length > 253 || !DOMAIN_PATTERN.test(normalized)) {
    throw new HttpError(422, `${fieldName} "${raw}" is not a valid bare domain hostname.`, {
      code: "open_pagerank_invalid_arguments",
    });
  }
  return normalized;
}

function parseDomainsArray(obj: Record<string, unknown>): string[] {
  const raw = obj.domains;
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_DOMAINS) {
    throw new HttpError(422, `domains must be an array of 1 to ${MAX_DOMAINS} bare domain hostnames.`, {
      code: "open_pagerank_invalid_arguments",
    });
  }
  return raw.map((item, idx) => normalizeDomain(item, `domains[${idx}]`));
}

function openPageRankHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(401, "Open PageRank API key or server IP allowlist was rejected.", {
      code: "open_pagerank_auth_failed",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Open PageRank rejected the requested domains.", {
      code: "open_pagerank_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Open PageRank endpoint was not found.", {
      code: "open_pagerank_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Open PageRank rate limit or quota was exceeded.", {
      code: "open_pagerank_rate_limited",
    });
  }
  return new HttpError(502, `Open PageRank returned HTTP ${status}.`, {
    code: "open_pagerank_upstream_error",
  });
}

function redactKey(value: unknown, token: string): unknown {
  if (!token) return value;
  const encoded = encodeURIComponent(token);
  const scrub = (text: string): string => {
    let out = text.includes(token) ? text.split(token).join("[REDACTED]") : text;
    if (encoded !== token && out.includes(encoded)) {
      out = out.split(encoded).join("[REDACTED]");
    }
    return out;
  };
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactKey(item, token));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[scrub(k)] = redactKey(v, token);
    }
    return out;
  }
  return value;
}

interface ParsedDomainResult {
  domain: string;
  found: boolean;
  open_page_rank?: number | null;
  rank?: number | null;
  referring_domains?: number | null;
  history?: unknown[];
}

interface ParsedBulkResponse {
  as_of: string;
  count: number;
  results: ParsedDomainResult[];
}

function parseOptionalNullableNumber(value: unknown, field: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  throw new HttpError(502, `Open PageRank returned a mistyped ${field} metric.`, {
    code: "open_pagerank_invalid_response",
  });
}

interface ParsedHistoryEntry {
  date: string;
  open_page_rank: number | null;
  estimated?: boolean;
}

function parseHistory(value: unknown): ParsedHistoryEntry[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, "Open PageRank returned a non-array history field.", {
      code: "open_pagerank_invalid_response",
    });
  }
  return value.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(502, "Open PageRank returned a malformed history entry.", {
        code: "open_pagerank_invalid_response",
      });
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.date !== "string" || !entry.date.trim()) {
      throw new HttpError(502, "Open PageRank returned a history entry missing date.", {
        code: "open_pagerank_invalid_response",
      });
    }
    const score = parseOptionalNullableNumber(entry.open_page_rank, "history.open_page_rank");
    if (score === undefined) {
      throw new HttpError(502, "Open PageRank returned a history entry missing open_page_rank.", {
        code: "open_pagerank_invalid_response",
      });
    }
    const out: ParsedHistoryEntry = {
      date: entry.date,
      open_page_rank: score,
    };
    if (entry.estimated !== undefined) {
      if (typeof entry.estimated !== "boolean") {
        throw new HttpError(502, "Open PageRank returned a mistyped history.estimated flag.", {
          code: "open_pagerank_invalid_response",
        });
      }
      out.estimated = entry.estimated;
    }
    return out;
  });
}

function parseBulkResponse(body: unknown, includeHistory: boolean): ParsedBulkResponse {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Open PageRank returned an invalid response payload.", {
      code: "open_pagerank_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (
    typeof record.as_of !== "string" ||
    !record.as_of.trim() ||
    typeof record.count !== "number" ||
    !Number.isFinite(record.count) ||
    !Array.isArray(record.results)
  ) {
    throw new HttpError(502, "Open PageRank returned a malformed bulk response.", {
      code: "open_pagerank_invalid_response",
    });
  }

  const results: ParsedDomainResult[] = record.results.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(502, "Open PageRank returned a non-object domain entry.", {
        code: "open_pagerank_invalid_response",
      });
    }
    const entry = item as Record<string, unknown>;
    if (typeof entry.domain !== "string" || !entry.domain.trim() || typeof entry.found !== "boolean") {
      throw new HttpError(502, "Open PageRank returned a domain entry missing domain or found.", {
        code: "open_pagerank_invalid_response",
      });
    }
    const out: ParsedDomainResult = {
      domain: entry.domain,
      found: entry.found,
    };
    const openPageRank = parseOptionalNullableNumber(entry.open_page_rank, "open_page_rank");
    if (openPageRank !== undefined) out.open_page_rank = openPageRank;
    const rank = parseOptionalNullableNumber(entry.rank, "rank");
    if (rank !== undefined) out.rank = rank;
    const referringDomains = parseOptionalNullableNumber(entry.referring_domains, "referring_domains");
    if (referringDomains !== undefined) out.referring_domains = referringDomains;
    if (includeHistory && entry.history !== undefined) {
      out.history = parseHistory(entry.history);
    }
    return out;
  });

  return {
    as_of: record.as_of,
    count: record.count,
    results,
  };
}

export function openPageRankClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "open_pagerank_credential_missing",
    message: "Open PageRank API key is missing or invalid.",
  });

  const pendingReadPostBodies: string[] = [];

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const serializedBody = pendingReadPostBodies.shift();
    if (serializedBody !== undefined) {
      const reqHeaders = new Headers(init.headers);
      reqHeaders.set("Content-Type", "application/json");
      return request(url, {
        ...init,
        method: "POST",
        headers: reqHeaders,
        body: serializedBody,
      });
    }
    return request(url, init);
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: OPEN_PAGERANK_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "open_pagerank_credential_missing",
        message: "Open PageRank API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "open_pagerank_invalid_endpoint",
        message: "Open PageRank request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "open_pagerank_deadline_exceeded",
        message: "Open PageRank request exceeded its deadline.",
      },
      inputLimit: {
        code: "open_pagerank_input_limit",
        message: "Open PageRank request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "open_pagerank_output_limit",
        message: "Open PageRank response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "open_pagerank_outcome_unknown",
        transportMessage: () => "Open PageRank request failed with an unknown transport error.",
        serverErrorMessage: "Open PageRank returned an unexpected server error.",
        interruptedMessage: "Open PageRank response stream was interrupted.",
        unparseableWriteMessage: "Open PageRank returned an unparseable response.",
      },
      invalidResponse: {
        code: "open_pagerank_invalid_response",
        message: "Open PageRank returned invalid JSON.",
      },
      httpError: openPageRankHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKey(value, token)) as T;
  }

  async function sendReadPost(path: string, payload: Record<string, unknown>) {
    const serialized = JSON.stringify(payload);
    if (Buffer.byteLength(serialized, "utf8") > MAX_BYTES) {
      throw new HttpError(413, "Open PageRank request body exceeded the 4 MiB limit.", {
        code: "open_pagerank_input_limit",
      });
    }
    pendingReadPostBodies.push(serialized);
    try {
      return await transport.send({ path, method: "GET" });
    } catch (error) {
      const idx = pendingReadPostBodies.indexOf(serialized);
      if (idx !== -1) pendingReadPostBodies.splice(idx, 1);
      throw error;
    }
  }

  async function probe() {
    const { body } = await sendReadPost("/domains/bulk", { domains: ["example.com"] });
    const parsed = parseBulkResponse(body, false);
    const sample = parsed.results[0];
    return sanitize({
      connected: true,
      as_of: parsed.as_of,
      sampleDomain: sample?.domain ?? "example.com",
      sampleFound: sample?.found ?? false,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as OpenPageRankToolName) {
      case "opr_get_domain_rank": {
        assertAllowedKeys(args, ["domain", "include_history"]);
        const domain = normalizeDomain(args.domain, "domain");
        const includeHistory = optionalBool(args, "include_history") ?? false;
        const { body } = await sendReadPost("/domains/bulk", { domains: [domain] });
        const parsed = parseBulkResponse(body, includeHistory);
        const match = parsed.results.find(item => item.domain.toLowerCase() === domain) ?? parsed.results[0];
        if (!match) {
          throw new HttpError(502, "Open PageRank returned no result for the requested domain.", {
            code: "open_pagerank_invalid_response",
          });
        }
        return sanitize({
          as_of: parsed.as_of,
          ...match,
        });
      }

      case "opr_bulk_domain_ranks": {
        assertAllowedKeys(args, ["domains", "include_history"]);
        const domains = parseDomainsArray(args);
        const includeHistory = optionalBool(args, "include_history") ?? false;
        const { body } = await sendReadPost("/domains/bulk", { domains });
        const parsed = parseBulkResponse(body, includeHistory);
        return sanitize(parsed);
      }

      default:
        throw new HttpError(404, `Unknown Open PageRank tool: ${name}`, {
          code: "open_pagerank_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
