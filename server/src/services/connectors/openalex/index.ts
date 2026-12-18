import { createGovernedRestTransport } from "../rest-transport.js";
import { HttpError } from "../../../errors.js";
import {
  OPENALEX_DEFAULT_URL,
  OPENALEX_METHOD,
  OPENALEX_TOOLS,
  isCurrentOpenAlexCatalogEntry,
  openalexOperationByName,
  openalexRisk,
} from "./catalog.js";

export {
  OPENALEX_DEFAULT_URL,
  OPENALEX_METHOD,
  OPENALEX_TOOLS,
  isCurrentOpenAlexCatalogEntry,
  openalexRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_BASIC_PAGING_RESULTS = 10_000;
const MAX_PAGE = 200;
const OPENALEX_USER_AGENT = "PaperclipConnector/1.0 (https://paperclip.ing; mailto:support@paperclip.ing)";

function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, details);
}

export function isOpenAlexConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config ?? {};
  if (config.sourceTemplateKey !== "openalex") return false;
  if (config.connectionMethodKey !== OPENALEX_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.trim() : "";
  return url === OPENALEX_DEFAULT_URL || url === `${OPENALEX_DEFAULT_URL}/`;
}

function asPlainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function optStr(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function optInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

function optBool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function parseListEnvelope(raw: unknown, page: number, perPage: number): {
  totalCount: number;
  results: unknown[];
  hasMore: boolean;
  nextPage: number | null;
} {
  const root = asPlainObject(raw);
  const meta = asPlainObject(root?.meta);
  const totalCount = optInt(meta?.count);
  const results = Array.isArray(root?.results) ? root.results : null;
  if (!root || !meta || totalCount === null || totalCount < 0 || !results) {
    throw httpError(502, "OpenAlex returned an incomplete list response.", {
      code: "openalex_invalid_response",
    });
  }
  const effectiveCap = Math.min(totalCount, MAX_BASIC_PAGING_RESULTS);
  const canAdvance = results.length > 0 && page < MAX_PAGE && page * perPage < effectiveCap;
  return {
    totalCount,
    results,
    hasMore: canAdvance,
    nextPage: canAdvance ? page + 1 : null,
  };
}

function summarizeWork(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = optStr(obj?.id);
  const title = optStr(obj?.title) ?? optStr(obj?.display_name);
  if (!obj || !id || !title) {
    throw httpError(502, "OpenAlex work entry missing required id or title.", {
      code: "openalex_invalid_response",
    });
  }
  const oa = asPlainObject(obj.open_access);
  const primaryLoc = asPlainObject(obj.primary_location);
  const source = asPlainObject(primaryLoc?.source);
  const authorships = Array.isArray(obj.authorships) ? obj.authorships : [];
  const authors = authorships
    .slice(0, 10)
    .map((a) => optStr(asPlainObject(asPlainObject(a)?.author)?.display_name))
    .filter((n): n is string => Boolean(n));
  return {
    id,
    doi: optStr(obj.doi),
    title,
    publicationYear: optInt(obj.publication_year),
    publicationDate: optStr(obj.publication_date),
    type: optStr(obj.type),
    citedByCount: optInt(obj.cited_by_count),
    isOpenAccess: optBool(oa?.is_oa),
    oaStatus: optStr(oa?.oa_status),
    oaUrl: optStr(oa?.oa_url),
    venue: optStr(source?.display_name),
    authors,
  };
}

function summarizeAuthor(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = optStr(obj?.id);
  const displayName = optStr(obj?.display_name);
  if (!obj || !id || !displayName) {
    throw httpError(502, "OpenAlex author entry missing required id or display_name.", {
      code: "openalex_invalid_response",
    });
  }
  const summaryStats = asPlainObject(obj.summary_stats);
  const institutions = Array.isArray(obj.last_known_institutions) ? obj.last_known_institutions : [];
  const primaryInst = institutions.length > 0 ? asPlainObject(institutions[0]) : null;
  return {
    id,
    orcid: optStr(obj.orcid),
    displayName,
    worksCount: optInt(obj.works_count),
    citedByCount: optInt(obj.cited_by_count),
    hIndex: optInt(summaryStats?.h_index),
    lastKnownInstitution: optStr(primaryInst?.display_name),
  };
}

function summarizeInstitution(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = optStr(obj?.id);
  const displayName = optStr(obj?.display_name);
  if (!obj || !id || !displayName) {
    throw httpError(502, "OpenAlex institution entry missing required id or display_name.", {
      code: "openalex_invalid_response",
    });
  }
  return {
    id,
    ror: optStr(obj.ror),
    displayName,
    countryCode: optStr(obj.country_code),
    type: optStr(obj.type),
    homepageUrl: optStr(obj.homepage_url),
    worksCount: optInt(obj.works_count),
    citedByCount: optInt(obj.cited_by_count),
  };
}

function summarizeTopic(raw: unknown) {
  const obj = asPlainObject(raw);
  const id = optStr(obj?.id);
  const displayName = optStr(obj?.display_name);
  if (!obj || !id || !displayName) {
    throw httpError(502, "OpenAlex topic entry missing required id or display_name.", {
      code: "openalex_invalid_response",
    });
  }
  return {
    id,
    displayName,
    description: optStr(obj.description),
    domain: optStr(asPlainObject(obj.domain)?.display_name),
    field: optStr(asPlainObject(obj.field)?.display_name),
    subfield: optStr(asPlainObject(obj.subfield)?.display_name),
    worksCount: optInt(obj.works_count),
    citedByCount: optInt(obj.cited_by_count),
  };
}

export function openalexClient(
  _headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const wireRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const cleanedHeaders = new Headers(init.headers);
    cleanedHeaders.delete("authorization");
    cleanedHeaders.set("user-agent", OPENALEX_USER_AGENT);
    cleanedHeaders.set("accept", "application/json");
    return request(url, { ...init, headers: cleanedHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: "Bearer openalex-public" },
    request: wireRequest,
    baseUrl: OPENALEX_DEFAULT_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "openalex_missing_credentials",
        message: "Missing OpenAlex transport header.",
      },
      invalidEndpoint: {
        code: "openalex_invalid_endpoint",
        message: "OpenAlex request URL escapes the configured API base URL.",
      },
      deadlineExceeded: {
        code: "openalex_deadline_exceeded",
        message: "OpenAlex request exceeded the configured deadline.",
      },
      inputLimit: {
        code: "openalex_input_too_large",
        message: "OpenAlex request payload exceeds the size limit.",
      },
      outputLimit: {
        code: "openalex_response_too_large",
        message: "OpenAlex response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "openalex_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "OpenAlex write request failed before a response was received; outcome is unknown."
            : "OpenAlex read request failed before a response was received.",
        serverErrorMessage: "OpenAlex returned a server error.",
        interruptedMessage: "OpenAlex response stream was interrupted.",
        unparseableWriteMessage: "OpenAlex write response could not be parsed.",
      },
      invalidResponse: {
        code: "openalex_invalid_response",
        message: "OpenAlex returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 404) {
          return new HttpError(404, "OpenAlex entity not found.", { code: "openalex_not_found" });
        }
        if (status === 429) {
          return new HttpError(429, "OpenAlex rate limit exceeded.", { code: "openalex_rate_limited" });
        }
        return new HttpError(status >= 500 ? 502 : status, `OpenAlex request failed with HTTP ${status}.`, {
          code: "openalex_upstream_error",
          upstreamStatus: status,
        });
      },
    },
  });

  return {
    async probe() {
      const res = await transport.send({
        path: "/works",
        method: "GET",
        query: { "per-page": 1 },
      });
      const env = parseListEnvelope(res.body, 1, 1);
      return transport.sanitize({
        ok: true,
        worksCount: env.totalCount,
      });
    },

    async invoke(name: string, parameters: unknown) {
      const operation = openalexOperationByName.get(name);
      if (!operation) {
        throw httpError(404, `Unknown OpenAlex tool: ${name}`, { code: "tool_not_found" });
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw httpError(422, parsed.error.issues.map((issue) => issue.message).join("; "), {
          code: "openalex_invalid_arguments",
        });
      }

      if (name === "openalex_search_works") {
        const input = parsed.data as {
          search: string;
          publicationYear?: number;
          openAccessOnly?: boolean;
          sort?: string;
          page?: number;
          perPage?: number;
        };
        const page = input.page ?? 1;
        const perPage = input.perPage ?? 10;
        const filters: string[] = [];
        if (input.publicationYear !== undefined) filters.push(`publication_year:${input.publicationYear}`);
        if (input.openAccessOnly) filters.push("is_oa:true");
        const res = await transport.send({
          path: "/works",
          method: "GET",
          query: {
            search: input.search,
            ...(filters.length > 0 ? { filter: filters.join(",") } : {}),
            ...(input.sort ? { sort: input.sort } : {}),
            page,
            "per-page": perPage,
          },
        });
        const env = parseListEnvelope(res.body, page, perPage);
        return transport.sanitize({
          totalCount: env.totalCount,
          page,
          perPage,
          hasMore: env.hasMore,
          nextPage: env.nextPage,
          works: env.results.map(summarizeWork),
        });
      }

      if (name === "openalex_get_work") {
        const input = parsed.data as { workId: string };
        const res = await transport.send({ path: `/works/${input.workId}`, method: "GET" });
        return transport.sanitize(summarizeWork(res.body));
      }

      if (name === "openalex_search_authors") {
        const input = parsed.data as { search: string; page?: number; perPage?: number };
        const page = input.page ?? 1;
        const perPage = input.perPage ?? 10;
        const res = await transport.send({
          path: "/authors",
          method: "GET",
          query: { search: input.search, page, "per-page": perPage },
        });
        const env = parseListEnvelope(res.body, page, perPage);
        return transport.sanitize({
          totalCount: env.totalCount,
          page,
          perPage,
          hasMore: env.hasMore,
          nextPage: env.nextPage,
          authors: env.results.map(summarizeAuthor),
        });
      }

      if (name === "openalex_search_institutions") {
        const input = parsed.data as { search: string; countryCode?: string; page?: number; perPage?: number };
        const page = input.page ?? 1;
        const perPage = input.perPage ?? 10;
        const res = await transport.send({
          path: "/institutions",
          method: "GET",
          query: {
            search: input.search,
            ...(input.countryCode ? { filter: `country_code:${input.countryCode}` } : {}),
            page,
            "per-page": perPage,
          },
        });
        const env = parseListEnvelope(res.body, page, perPage);
        return transport.sanitize({
          totalCount: env.totalCount,
          page,
          perPage,
          hasMore: env.hasMore,
          nextPage: env.nextPage,
          institutions: env.results.map(summarizeInstitution),
        });
      }

      if (name === "openalex_search_topics") {
        const input = parsed.data as { search: string; page?: number; perPage?: number };
        const page = input.page ?? 1;
        const perPage = input.perPage ?? 10;
        const res = await transport.send({
          path: "/topics",
          method: "GET",
          query: { search: input.search, page, "per-page": perPage },
        });
        const env = parseListEnvelope(res.body, page, perPage);
        return transport.sanitize({
          totalCount: env.totalCount,
          page,
          perPage,
          hasMore: env.hasMore,
          nextPage: env.nextPage,
          topics: env.results.map(summarizeTopic),
        });
      }

      throw httpError(404, `Unknown OpenAlex tool: ${name}`, { code: "tool_not_found" });
    },
  };
}
