import { createGovernedRestTransport } from "../rest-transport.js";
import { HttpError } from "../../../errors.js";
import {
  WIKIPEDIA_DEFAULT_URL,
  WIKIPEDIA_METHOD,
  WIKIPEDIA_TOOLS,
  isCurrentWikipediaCatalogEntry,
  wikipediaOperationByName,
  wikipediaRisk,
} from "./catalog.js";

export {
  WIKIPEDIA_DEFAULT_URL,
  WIKIPEDIA_METHOD,
  WIKIPEDIA_TOOLS,
  isCurrentWikipediaCatalogEntry,
  wikipediaRisk,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const WIKIPEDIA_USER_AGENT = "PaperclipConnector/1.0 (https://paperclip.ing)";

function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, details);
}

export function isWikipediaConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config ?? {};
  if (config.sourceTemplateKey !== "wikipedia") return false;
  if (config.connectionMethodKey !== WIKIPEDIA_METHOD) return false;
  const url = typeof config.url === "string" ? config.url.trim() : "";
  return url === WIKIPEDIA_DEFAULT_URL || url === `${WIKIPEDIA_DEFAULT_URL}/`;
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

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, "\"")
    .replace(/&#039;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
}

function padTwo(n: number): string {
  return String(n).padStart(2, "0");
}

function normalizeSummary(raw: unknown) {
  const obj = asPlainObject(raw);
  const title = optStr(obj?.title);
  const pageId = optInt(obj?.pageid);
  if (!obj || !title || pageId === null || pageId <= 0) {
    throw httpError(502, "Wikipedia summary endpoint returned an incomplete response.", {
      code: "wikipedia_invalid_response",
    });
  }
  const titles = asPlainObject(obj.titles);
  const contentUrls = asPlainObject(obj.content_urls);
  const desktop = asPlainObject(contentUrls?.desktop);
  const thumbnail = asPlainObject(obj.thumbnail);
  return {
    pageId,
    title,
    canonicalTitle: optStr(titles?.canonical),
    type: optStr(obj.type),
    description: optStr(obj.description),
    extract: optStr(obj.extract),
    wikibaseItem: optStr(obj.wikibase_item),
    url: optStr(desktop?.page),
    thumbnailUrl: optStr(thumbnail?.source),
  };
}

export function wikipediaClient(
  _headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response>,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const wireRequest = async (url: string, init: RequestInit): Promise<Response> => {
    const cleanedHeaders = new Headers(init.headers);
    cleanedHeaders.delete("authorization");
    cleanedHeaders.set("user-agent", WIKIPEDIA_USER_AGENT);
    cleanedHeaders.set("accept", "application/json");
    return request(url, { ...init, headers: cleanedHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: "Bearer wikipedia-public" },
    request: wireRequest,
    baseUrl: WIKIPEDIA_DEFAULT_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "wikipedia_missing_credentials",
        message: "Missing Wikipedia transport header.",
      },
      invalidEndpoint: {
        code: "wikipedia_invalid_endpoint",
        message: "Wikipedia request URL escapes the configured API base URL.",
      },
      deadlineExceeded: {
        code: "wikipedia_deadline_exceeded",
        message: "Wikipedia request exceeded the configured deadline.",
      },
      inputLimit: {
        code: "wikipedia_input_too_large",
        message: "Wikipedia request payload exceeds the size limit.",
      },
      outputLimit: {
        code: "wikipedia_response_too_large",
        message: "Wikipedia response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "wikipedia_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Wikipedia write request failed before a response was received; outcome is unknown."
            : "Wikipedia read request failed before a response was received.",
        serverErrorMessage: "Wikipedia returned a server error.",
        interruptedMessage: "Wikipedia response stream was interrupted.",
        unparseableWriteMessage: "Wikipedia write response could not be parsed.",
      },
      invalidResponse: {
        code: "wikipedia_invalid_response",
        message: "Wikipedia returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 404) {
          return new HttpError(404, "Wikipedia page or resource not found.", { code: "wikipedia_not_found" });
        }
        if (status === 429) {
          return new HttpError(429, "Wikipedia rate limit exceeded.", { code: "wikipedia_rate_limited" });
        }
        return new HttpError(status >= 500 ? 502 : status, `Wikipedia request failed with HTTP ${status}.`, {
          code: "wikipedia_upstream_error",
          upstreamStatus: status,
        });
      },
    },
  });

  return {
    async probe() {
      const res = await transport.send({
        path: "/api/rest_v1/page/summary/Wikipedia",
        method: "GET",
      });
      const summary = normalizeSummary(res.body);
      return transport.sanitize({
        ok: true,
        title: summary.title,
        pageId: summary.pageId,
      });
    },

    async invoke(name: string, parameters: unknown) {
      const operation = wikipediaOperationByName.get(name);
      if (!operation) {
        throw httpError(404, `Unknown Wikipedia tool: ${name}`, { code: "tool_not_found" });
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        throw httpError(422, parsed.error.issues.map((issue) => issue.message).join("; "), {
          code: "wikipedia_invalid_arguments",
        });
      }

      if (name === "wikipedia_search_pages") {
        const input = parsed.data as { query: string; offset?: number; limit?: number };
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 10;
        const res = await transport.send({
          path: "/w/api.php",
          method: "GET",
          query: {
            action: "query",
            list: "search",
            srsearch: input.query,
            srlimit: limit,
            sroffset: offset,
            format: "json",
            formatversion: 2,
          },
        });
        const root = asPlainObject(res.body);
        const queryObj = asPlainObject(root?.query);
        const rawResults = Array.isArray(queryObj?.search) ? queryObj.search : null;
        if (!root || !queryObj || !rawResults) {
          throw httpError(502, "Wikipedia search endpoint returned an incomplete response.", {
            code: "wikipedia_invalid_response",
          });
        }
        const results = rawResults.map((item) => {
          const obj = asPlainObject(item);
          const pageId = optInt(obj?.pageid);
          const title = optStr(obj?.title);
          if (!obj || pageId === null || pageId <= 0 || !title) {
            throw httpError(502, "Wikipedia search returned an item without a valid pageId and title.", {
              code: "wikipedia_invalid_response",
            });
          }
          return {
            pageId,
            title,
            snippet: typeof obj.snippet === "string" ? stripHtmlTags(obj.snippet) : null,
            wordCount: optInt(obj.wordcount),
            size: optInt(obj.size),
            updatedAt: optStr(obj.timestamp),
          };
        });
        const searchInfo = asPlainObject(queryObj.searchinfo);
        const totalHits = optInt(searchInfo?.totalhits);
        const cont = asPlainObject(root.continue);
        const nextOffset = optInt(cont?.sroffset);
        const hasMore = nextOffset !== null && results.length > 0;
        return transport.sanitize({
          query: input.query,
          totalHits,
          offset,
          limit,
          hasMore,
          nextOffset: hasMore ? nextOffset : null,
          results,
        });
      }

      if (name === "wikipedia_get_page_summary") {
        const input = parsed.data as { title: string };
        const encoded = encodeURIComponent(input.title.replace(/ /g, "_"));
        const res = await transport.send({
          path: `/api/rest_v1/page/summary/${encoded}`,
          method: "GET",
        });
        return transport.sanitize(normalizeSummary(res.body));
      }

      if (name === "wikipedia_get_page_extract") {
        const input = parsed.data as { title: string; introOnly?: boolean; maxChars?: number };
        const maxChars = input.maxChars ?? 4_000;
        const res = await transport.send({
          path: "/w/api.php",
          method: "GET",
          query: {
            action: "query",
            prop: "extracts|info",
            inprop: "url",
            explaintext: 1,
            ...(input.introOnly ? { exintro: 1 } : {}),
            exchars: maxChars,
            titles: input.title,
            redirects: 1,
            format: "json",
            formatversion: 2,
          },
        });
        const root = asPlainObject(res.body);
        const queryObj = asPlainObject(root?.query);
        const pages = Array.isArray(queryObj?.pages) ? queryObj.pages : null;
        const page = pages && pages.length > 0 ? asPlainObject(pages[0]) : null;
        if (!page) {
          throw httpError(502, "Wikipedia extract endpoint returned an incomplete response.", {
            code: "wikipedia_invalid_response",
          });
        }
        if (page.missing === true) {
          throw httpError(404, `Wikipedia article not found: ${input.title}`, { code: "wikipedia_not_found" });
        }
        const pageId = optInt(page.pageid);
        const title = optStr(page.title);
        if (pageId === null || pageId <= 0 || !title) {
          throw httpError(502, "Wikipedia extract endpoint returned a page without a valid pageId and title.", {
            code: "wikipedia_invalid_response",
          });
        }
        const extract = typeof page.extract === "string" ? page.extract : "";
        return transport.sanitize({
          pageId,
          title,
          url: optStr(page.fullurl),
          extract,
          truncated: extract.endsWith("..."),
        });
      }

      if (name === "wikipedia_get_on_this_day") {
        const input = parsed.data as {
          type?: "selected" | "events" | "births" | "deaths" | "holidays";
          month: number;
          day: number;
          offset?: number;
          limit?: number;
        };
        const type = input.type ?? "selected";
        const offset = input.offset ?? 0;
        const limit = input.limit ?? 10;
        const res = await transport.send({
          path: `/api/rest_v1/feed/onthisday/${type}/${padTwo(input.month)}/${padTwo(input.day)}`,
          method: "GET",
        });
        const root = asPlainObject(res.body);
        const list = Array.isArray(root?.[type]) ? (root[type] as unknown[]) : null;
        if (!root || !list) {
          throw httpError(502, "Wikipedia On This Day endpoint returned an incomplete response.", {
            code: "wikipedia_invalid_response",
          });
        }
        const normalized = list
          .map((item) => asPlainObject(item))
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item.text === "string" && item.text.length > 0))
          .map((item) => {
            const rawPages = Array.isArray(item.pages) ? item.pages : [];
            const pages = rawPages
              .slice(0, 5)
              .map((p) => asPlainObject(p))
              .filter((p): p is Record<string, unknown> => Boolean(p && typeof p.title === "string"))
              .map((p) => ({
                title: String(p.title),
                description: optStr(p.description),
                url: optStr(asPlainObject(asPlainObject(p.content_urls)?.desktop)?.page),
              }));
            return {
              text: String(item.text),
              year: optInt(item.year),
              pages,
            };
          });
        const slice = normalized.slice(offset, offset + limit);
        const hasMore = offset + slice.length < normalized.length;
        return transport.sanitize({
          type,
          month: input.month,
          day: input.day,
          totalCount: normalized.length,
          offset,
          limit,
          hasMore,
          nextOffset: hasMore ? offset + slice.length : null,
          items: slice,
        });
      }

      throw httpError(404, `Unknown Wikipedia tool: ${name}`, { code: "tool_not_found" });
    },
  };
}
