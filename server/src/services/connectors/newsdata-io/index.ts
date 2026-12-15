import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import {
  NEWSDATA_API_URL,
  NEWSDATA_TOOLS,
  isCurrentNewsdataCatalogEntry,
  isNewsdataConnection,
  newsdataOperations,
  newsdataRisk,
} from "./catalog.js";

export {
  NEWSDATA_API_URL,
  NEWSDATA_METHOD,
  NEWSDATA_TOOLS,
  isCurrentNewsdataCatalogEntry,
  isNewsdataConnection,
  newsdataOperations,
  newsdataRisk,
} from "./catalog.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

function failure(status: number, code: string, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...details });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function summarizeArticle(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    articleId: raw.article_id,
    title: typeof raw.title === "string" ? raw.title : null,
    link: typeof raw.link === "string" ? raw.link : null,
    description: typeof raw.description === "string" ? raw.description : null,
    pubDate: typeof raw.pubDate === "string" ? raw.pubDate : null,
    sourceId: typeof raw.source_id === "string" ? raw.source_id : null,
    sourceName: typeof raw.source_name === "string" ? raw.source_name : null,
    language: typeof raw.language === "string" ? raw.language : null,
    country: stringList(raw.country),
    category: stringList(raw.category),
    keywords: stringList(raw.keywords).slice(0, 12),
  };
}

function summarizeSource(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : null,
    url: typeof raw.url === "string" ? raw.url : null,
    description: typeof raw.description === "string" ? raw.description : null,
    priority: typeof raw.priority === "number" ? raw.priority : null,
    category: stringList(raw.category),
    language: stringList(raw.language),
    country: stringList(raw.country),
    totalArticles: typeof raw.total_article === "number" ? raw.total_article : null,
    lastFetch: typeof raw.last_fetch === "string" ? raw.last_fetch : null,
  };
}

function requireKeyedList(value: unknown, keyField: string, message: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw failure(502, "newsdata_invalid_response", message);
  return value.map((item) => {
    const obj = record(item);
    if (!obj || typeof obj[keyField] !== "string" || !String(obj[keyField]).trim()) {
      throw failure(502, "newsdata_invalid_response", message);
    }
    return obj;
  });
}

function extractNewsdataKey(headers: Record<string, string>): string {
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "x-access-key" && value.trim()) {
      return value.trim();
    }
  }
  return extractBearerAuthorization(headers, {
    code: "newsdata_credential_missing",
    message: "NewsData.io API key is missing or invalid.",
  }).token;
}

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  let out = text.split(apiKey).join("[REDACTED]");
  out = out.replace(/X-ACCESS-KEY:\s*[A-Za-z0-9._-]+/gi, "X-ACCESS-KEY: [REDACTED]");
  out = out.replace(/apikey=[^&\s]+/gi, "apikey=[REDACTED]");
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

export function newsdataClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractNewsdataKey(headers);

  const wireRequest = (url: string, init: RequestInit): Promise<Response> => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("Authorization");
    outHeaders.set("X-ACCESS-KEY", apiKey);
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: NEWSDATA_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: wireRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "newsdata_credential_missing",
        message: "NewsData.io API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "newsdata_invalid_endpoint",
        message: "NewsData.io request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "newsdata_deadline_exceeded",
        message: "NewsData.io request timed out before completing.",
      },
      inputLimit: {
        code: "newsdata_input_limit",
        message: "NewsData.io request exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "newsdata_output_limit",
        message: "NewsData.io response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "newsdata_request_failed",
        transportMessage: () => "NewsData.io request failed due to a network error.",
        serverErrorMessage: "NewsData.io returned a server error.",
        interruptedMessage: "NewsData.io response was interrupted.",
        unparseableWriteMessage: "NewsData.io returned an invalid response.",
      },
      invalidResponse: {
        code: "newsdata_invalid_response",
        message: "NewsData.io returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401) return failure(401, "newsdata_unauthorized", "NewsData.io rejected the API key.");
        if (status === 403) return failure(403, "newsdata_forbidden", "NewsData.io denied access for this plan or endpoint.");
        if (status === 404) return failure(404, "newsdata_not_found", "NewsData.io resource not found.");
        if (status === 400 || status === 422) return failure(422, "newsdata_arguments_invalid", "NewsData.io rejected the query parameters.");
        if (status === 429) return failure(429, "newsdata_rate_limited", "NewsData.io rate limit or daily credit quota exceeded.");
        return failure(502, "newsdata_request_failed", `NewsData.io request failed (${status}).`);
      },
    },
  });

  async function getJson(path: string, query?: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({
        path,
        method: "GET",
        ...(query ? { query } : {}),
      });
      const data = record(response.body);
      if (!data || data.status !== "success") {
        throw failure(502, "newsdata_invalid_response", "NewsData.io returned a non-success response payload.");
      }
      return record(transport.sanitize(redactValue(data, apiKey))) ?? data;
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "newsdata_request_failed";
        const safeMessage = String(transport.sanitize(redactKey(error.message, apiKey)));
        throw failure(error.status, code, safeMessage);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "newsdata_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
    }
  }

  async function probe() {
    const data = await getJson("/api/1/sources", { language: "en" });
    if (!Array.isArray(data.results)) {
      throw failure(502, "newsdata_invalid_response", "NewsData.io sources probe returned an unexpected payload.");
    }
    return { ok: true, sourceCount: data.results.length };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = newsdataOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "newsdata_tool_not_found", `Unknown NewsData.io tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "newsdata_arguments_invalid", "Invalid NewsData.io action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "newsdata_search_latest": {
        const query: Record<string, unknown> = { size: args.size ?? 10 };
        if (args.query) query.q = args.query;
        if (args.queryInTitle) query.qInTitle = args.queryInTitle;
        if (args.country) query.country = args.country;
        if (args.category) query.category = args.category;
        if (args.language) query.language = args.language;
        if (args.domain) query.domain = args.domain;
        if (args.page) query.page = args.page;
        const data = await getJson("/api/1/latest", query);
        return {
          totalResults: typeof data.totalResults === "number" ? data.totalResults : 0,
          nextPage: typeof data.nextPage === "string" ? data.nextPage : null,
          results: requireKeyedList(data.results, "article_id", "NewsData.io returned an invalid latest news entry.").map(summarizeArticle),
        };
      }

      case "newsdata_search_crypto": {
        const query: Record<string, unknown> = { size: args.size ?? 10 };
        if (args.query) query.q = args.query;
        if (args.coin) query.coin = args.coin;
        if (args.language) query.language = args.language;
        if (args.page) query.page = args.page;
        const data = await getJson("/api/1/crypto", query);
        return {
          totalResults: typeof data.totalResults === "number" ? data.totalResults : 0,
          nextPage: typeof data.nextPage === "string" ? data.nextPage : null,
          results: requireKeyedList(data.results, "article_id", "NewsData.io returned an invalid crypto news entry.").map(summarizeArticle),
        };
      }

      case "newsdata_search_market": {
        const query: Record<string, unknown> = { size: args.size ?? 10 };
        if (args.query) query.q = args.query;
        if (args.symbol) query.symbol = args.symbol;
        if (args.organization) query.organization = args.organization;
        if (args.country) query.country = args.country;
        if (args.language) query.language = args.language;
        if (args.page) query.page = args.page;
        const data = await getJson("/api/1/market", query);
        return {
          totalResults: typeof data.totalResults === "number" ? data.totalResults : 0,
          nextPage: typeof data.nextPage === "string" ? data.nextPage : null,
          results: requireKeyedList(data.results, "article_id", "NewsData.io returned an invalid market news entry.").map(summarizeArticle),
        };
      }

      case "newsdata_list_sources": {
        const query: Record<string, unknown> = {};
        if (args.country) query.country = args.country;
        if (args.category) query.category = args.category;
        if (args.language) query.language = args.language;
        if (args.priorityDomain) query.prioritydomain = args.priorityDomain;
        const data = await getJson("/api/1/sources", query);
        return {
          totalResults: typeof data.totalResults === "number" ? data.totalResults : 0,
          results: requireKeyedList(data.results, "id", "NewsData.io returned an invalid source entry.").map(summarizeSource),
        };
      }

      default:
        throw failure(404, "newsdata_tool_not_found", `Unknown NewsData.io tool: ${name}`);
    }
  }

  return { probe, invoke };
}
