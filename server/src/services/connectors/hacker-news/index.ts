import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  HACKER_NEWS_BASE_URL,
  type HackerNewsToolName,
} from "./catalog.js";

export {
  HACKER_NEWS_BASE_URL,
  HACKER_NEWS_METHOD,
  HACKER_NEWS_TOOLS,
  hackerNewsRisk,
  isCurrentHackerNewsCatalogEntry,
  isHackerNewsConnection,
  type HackerNewsToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const PUBLIC_SENTINEL = "__paperclip_hn_public_unauthenticated_sentinel__";
const TAGS_PATTERN = /^[A-Za-z0-9_,().-]+$/;
const NUMERIC_FILTERS_PATTERN = /^[A-Za-z0-9_<>=.,\s-]+$/;
const USERNAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "hacker_news_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "hacker_news_invalid_arguments",
      });
    }
  }
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "hacker_news_invalid_arguments",
    });
  }
  return value;
}

function requiredPositiveInt(obj: Record<string, unknown>, key: string): number {
  const value = obj[key];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new HttpError(422, `${key} must be a positive integer.`, {
      code: "hacker_news_invalid_arguments",
    });
  }
  return value;
}

function optionalPatternString(
  obj: Record<string, unknown>,
  key: string,
  maxLen: number,
  pattern?: RegExp,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(422, `${key} must be a string.`, {
      code: "hacker_news_invalid_arguments",
    });
  }
  const trimmed = value.trim();
  if (trimmed.length > maxLen || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, `${key} must be at most ${maxLen} characters without line breaks.`, {
      code: "hacker_news_invalid_arguments",
    });
  }
  if (!trimmed) return undefined;
  if (pattern && !pattern.test(trimmed)) {
    throw new HttpError(422, `${key} contains unsupported characters.`, {
      code: "hacker_news_invalid_arguments",
    });
  }
  return trimmed;
}

function requiredUsername(obj: Record<string, unknown>): string {
  const value = obj.username;
  if (typeof value !== "string" || !USERNAME_PATTERN.test(value.trim())) {
    throw new HttpError(422, "username must be 1 to 64 letters, digits, underscores, or hyphens.", {
      code: "hacker_news_invalid_arguments",
    });
  }
  return value.trim();
}

function hackerNewsHttpError(status: number): HttpError {
  if (status === 404) {
    return new HttpError(404, "Hacker News resource was not found.", {
      code: "hacker_news_not_found",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Hacker News rejected the query parameters.", {
      code: "hacker_news_invalid_request",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Hacker News API rate limit was exceeded.", {
      code: "hacker_news_rate_limited",
    });
  }
  return new HttpError(502, `Hacker News returned HTTP ${status}.`, {
    code: "hacker_news_upstream_error",
  });
}

function normalizeHit(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(502, "Hacker News returned a malformed search hit.", {
      code: "hacker_news_invalid_response",
    });
  }
  const hit = raw as Record<string, unknown>;
  return {
    objectID: typeof hit.objectID === "string" ? hit.objectID : null,
    title: typeof hit.title === "string" ? hit.title : typeof hit.story_title === "string" ? hit.story_title : null,
    url: typeof hit.url === "string" ? hit.url : typeof hit.story_url === "string" ? hit.story_url : null,
    author: typeof hit.author === "string" ? hit.author : null,
    points: typeof hit.points === "number" ? hit.points : null,
    numComments: typeof hit.num_comments === "number" ? hit.num_comments : null,
    createdAt: typeof hit.created_at === "string" ? hit.created_at : null,
    storyId: typeof hit.story_id === "number" ? hit.story_id : null,
    commentText: typeof hit.comment_text === "string" ? hit.comment_text : null,
    tags: Array.isArray(hit._tags) ? hit._tags.filter(tag => typeof tag === "string") : [],
  };
}

function parseSearchResponse(body: unknown) {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Hacker News returned an invalid search payload.", {
      code: "hacker_news_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (!Array.isArray(record.hits)) {
    throw new HttpError(502, "Hacker News search response is missing hits array.", {
      code: "hacker_news_invalid_response",
    });
  }
  const hits = record.hits.map(normalizeHit);
  const nbHits = typeof record.nbHits === "number" && Number.isInteger(record.nbHits) ? record.nbHits : null;
  const page = typeof record.page === "number" && Number.isInteger(record.page) ? record.page : null;
  const nbPages = typeof record.nbPages === "number" && Number.isInteger(record.nbPages) ? record.nbPages : null;
  const hitsPerPage =
    typeof record.hitsPerPage === "number" && Number.isInteger(record.hitsPerPage) ? record.hitsPerPage : null;
  const hasMore = page !== null && nbPages !== null ? page + 1 < nbPages : null;
  return {
    count: hits.length,
    nbHits,
    page,
    nbPages,
    hitsPerPage,
    hasMore,
    hits,
  };
}

function trimItemTree(raw: unknown, depth: number, maxDepth: number, maxChildren: number): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HttpError(502, "Hacker News returned an invalid item payload.", {
      code: "hacker_news_invalid_response",
    });
  }
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "number" || !Number.isInteger(item.id)) {
    throw new HttpError(502, "Hacker News item payload is missing numeric id.", {
      code: "hacker_news_invalid_response",
    });
  }
  const rawChildren = Array.isArray(item.children) ? item.children : [];
  const children =
    depth < maxDepth
      ? rawChildren
          .slice(0, maxChildren)
          .map(child => trimItemTree(child, depth + 1, maxDepth, maxChildren))
      : [];
  return {
    id: item.id,
    type: typeof item.type === "string" ? item.type : null,
    author: typeof item.author === "string" ? item.author : null,
    title: typeof item.title === "string" ? item.title : null,
    url: typeof item.url === "string" ? item.url : null,
    text: typeof item.text === "string" ? item.text : null,
    points: typeof item.points === "number" ? item.points : null,
    parentId: typeof item.parent_id === "number" ? item.parent_id : null,
    storyId: typeof item.story_id === "number" ? item.story_id : null,
    createdAt: typeof item.created_at === "string" ? item.created_at : null,
    childCount: rawChildren.length,
    children,
  };
}

function parseUserResponse(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Hacker News returned an invalid user payload.", {
      code: "hacker_news_invalid_response",
    });
  }
  const user = body as Record<string, unknown>;
  if (typeof user.username !== "string" || !user.username.trim()) {
    throw new HttpError(502, "Hacker News user payload is missing username.", {
      code: "hacker_news_invalid_response",
    });
  }
  return {
    username: user.username,
    karma: typeof user.karma === "number" ? user.karma : null,
    about: typeof user.about === "string" ? user.about : null,
  };
}

export function hackerNewsClient(
  _headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const reqHeaders = new Headers(init.headers);
    reqHeaders.delete("authorization");
    return request(url, { ...init, headers: reqHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${PUBLIC_SENTINEL}` },
    request: wireRequest,
    baseUrl: HACKER_NEWS_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "hacker_news_credential_missing",
        message: "Hacker News transport initialization failed.",
      },
      invalidEndpoint: {
        code: "hacker_news_invalid_endpoint",
        message: "Hacker News request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "hacker_news_deadline_exceeded",
        message: "Hacker News request exceeded its deadline.",
      },
      inputLimit: {
        code: "hacker_news_input_limit",
        message: "Hacker News request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "hacker_news_output_limit",
        message: "Hacker News response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "hacker_news_outcome_unknown",
        transportMessage: () => "Hacker News read request failed due to a network or transport error.",
        serverErrorMessage: "Hacker News returned an unexpected server error.",
        interruptedMessage: "Hacker News response stream was interrupted.",
        unparseableWriteMessage: "Hacker News returned an unparseable response.",
      },
      invalidResponse: {
        code: "hacker_news_invalid_response",
        message: "Hacker News returned invalid JSON.",
      },
      httpError: hackerNewsHttpError,
    },
  });

  async function probe() {
    const { body } = await transport.send({
      path: "/search",
      method: "GET",
      query: { tags: "front_page", hitsPerPage: 1 },
    });
    const parsed = parseSearchResponse(body);
    return transport.sanitize({
      connected: true,
      frontPageCount: parsed.nbHits,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as HackerNewsToolName) {
      case "hacker_news_search":
      case "hacker_news_search_by_date": {
        assertAllowedKeys(args, ["query", "tags", "numeric_filters", "page", "hits_per_page"]);
        const query: Record<string, unknown> = {
          page: optionalInt(args, "page", 0, 100) ?? 0,
          hitsPerPage: optionalInt(args, "hits_per_page", 1, 100) ?? 20,
        };
        const q = optionalPatternString(args, "query", 200);
        if (q !== undefined) query.query = q;
        const tags = optionalPatternString(args, "tags", 120, TAGS_PATTERN);
        if (tags !== undefined) query.tags = tags;
        const numericFilters = optionalPatternString(args, "numeric_filters", 120, NUMERIC_FILTERS_PATTERN);
        if (numericFilters !== undefined) query.numericFilters = numericFilters;
        const path = name === "hacker_news_search" ? "/search" : "/search_by_date";
        const { body } = await transport.send({ path, method: "GET", query });
        return transport.sanitize(parseSearchResponse(body));
      }

      case "hacker_news_get_front_page": {
        assertAllowedKeys(args, ["page", "hits_per_page"]);
        const { body } = await transport.send({
          path: "/search",
          method: "GET",
          query: {
            tags: "front_page",
            page: optionalInt(args, "page", 0, 20) ?? 0,
            hitsPerPage: optionalInt(args, "hits_per_page", 1, 50) ?? 20,
          },
        });
        return transport.sanitize(parseSearchResponse(body));
      }

      case "hacker_news_get_item": {
        assertAllowedKeys(args, ["item_id", "max_depth", "max_children"]);
        const itemId = requiredPositiveInt(args, "item_id");
        const maxDepth = optionalInt(args, "max_depth", 0, 5) ?? 2;
        const maxChildren = optionalInt(args, "max_children", 0, 50) ?? 20;
        const { body } = await transport.send({
          path: `/items/${itemId}`,
          method: "GET",
        });
        return transport.sanitize(trimItemTree(body, 0, maxDepth, maxChildren));
      }

      case "hacker_news_get_user": {
        assertAllowedKeys(args, ["username"]);
        const username = requiredUsername(args);
        const { body } = await transport.send({
          path: `/users/${encodeURIComponent(username)}`,
          method: "GET",
        });
        return transport.sanitize(parseUserResponse(body));
      }

      default:
        throw new HttpError(404, `Unknown Hacker News tool: ${name}`, {
          code: "hacker_news_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
