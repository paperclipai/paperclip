import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { FIGSHARE_API_URL, ORDER_DIRECTIONS, ORDER_FIELDS } from "./catalog.js";

export {
  FIGSHARE_API_URL,
  FIGSHARE_METHOD,
  FIGSHARE_TOOLS,
  figshareRisk,
  isCurrentFigshareCatalogEntry,
  isFigshareConnection,
} from "./catalog.js";

export type FigshareRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const PUBLIC_SENTINEL = "paperclip-public-figshare-no-auth-sentinel";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ORDER_SET = new Set<string>(ORDER_FIELDS);
const DIRECTION_SET = new Set<string>(ORDER_DIRECTIONS);

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "figshare_invalid_input", "Tool parameters must be an object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "figshare_invalid_input", `Unexpected parameter: ${key}`);
    }
  }
  return obj;
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw failure(422, "figshare_invalid_input", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "figshare_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw failure(422, "figshare_invalid_input", `${field} must be a positive integer.`);
  }
  return value;
}

function optionalEnum(value: unknown, field: string, allowed: Set<string>): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.has(value)) {
    throw failure(422, "figshare_invalid_input", `Invalid ${field}: ${String(value)}`);
  }
  return value;
}

function summarizeArticle(item: unknown) {
  const a = record(item);
  return {
    id: typeof a.id === "number" ? a.id : null,
    title: typeof a.title === "string" ? a.title : null,
    doi: typeof a.doi === "string" ? a.doi : null,
    url: typeof a.url_public_html === "string" ? a.url_public_html : null,
    definedTypeName: typeof a.defined_type_name === "string" ? a.defined_type_name : null,
    publishedDate: typeof a.published_date === "string" ? a.published_date : null,
    handle: typeof a.handle === "string" ? a.handle : null,
  };
}

function summarizeCollection(item: unknown) {
  const c = record(item);
  return {
    id: typeof c.id === "number" ? c.id : null,
    title: typeof c.title === "string" ? c.title : null,
    doi: typeof c.doi === "string" ? c.doi : null,
    url: typeof c.url_public_html === "string" ? c.url_public_html : null,
    publishedDate: typeof c.published_date === "string" ? c.published_date : null,
    articlesCount: typeof c.articles_count === "number" ? c.articles_count : null,
  };
}

export function figshareClient(
  _headers: Record<string, string>,
  request: FigshareRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const publicRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoingHeaders[k] = v;
      }
    }
    const wireMethod =
      init.body !== undefined && (init.method ?? "GET").toUpperCase() === "GET"
        ? "POST"
        : init.method;
    return request(url, { ...init, method: wireMethod, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${PUBLIC_SENTINEL}` },
    request: publicRequest,
    baseUrl: FIGSHARE_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "figshare_credential_error",
        message: "Figshare transport initialization failed.",
      },
      invalidEndpoint: {
        code: "figshare_invalid_endpoint",
        message: "Unexpected Figshare endpoint.",
      },
      deadlineExceeded: {
        code: "figshare_deadline_exceeded",
        message: "The Figshare request timed out.",
      },
      inputLimit: {
        code: "figshare_input_limit",
        message: "The Figshare request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "figshare_output_limit",
        message: "Figshare response exceeded 4 MiB. Pass a smaller pageSize.",
      },
      outcomeUnknown: {
        code: "figshare_outcome_unknown",
        transportMessage: () => "Figshare did not return a result.",
        serverErrorMessage: "Figshare reported a server error.",
        interruptedMessage: "Figshare response was interrupted.",
        unparseableWriteMessage: "Figshare returned an unreadable response.",
      },
      invalidResponse: {
        code: "figshare_invalid_response",
        message: "Figshare returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 404) return failure(404, "figshare_not_found", "Figshare resource was not found.");
        if (status === 429) return failure(429, "figshare_rate_limited", "Figshare rate limit exceeded.");
        if (status === 400) return failure(400, "figshare_bad_request", "Figshare rejected the query parameters.");
        return failure(status >= 500 ? 502 : status, "figshare_http_error", `Figshare returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const body = (await transport.send({ path: "/articles", method: "GET", query: { page_size: 1 } })).body;
    if (!Array.isArray(body)) {
      throw failure(502, "figshare_invalid_response", "Invalid Figshare articles probe response.");
    }
    return transport.sanitize({
      connected: true,
      sampleCount: body.length,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "figshare_search_articles": {
        const args = assertPlainObject(parameters, [
          "searchFor",
          "doi",
          "itemType",
          "order",
          "orderDirection",
          "page",
          "pageSize",
        ]);
        const searchFor = optionalNonEmptyString(args.searchFor, "searchFor");
        const doi = optionalNonEmptyString(args.doi, "doi");
        const itemType = optionalInt(args.itemType, "itemType", 1, 50);
        const order = optionalEnum(args.order, "order", ORDER_SET);
        const orderDirection = optionalEnum(args.orderDirection, "orderDirection", DIRECTION_SET);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 50) ?? 10;

        if (!searchFor && !doi && itemType === undefined) {
          throw failure(422, "figshare_invalid_input", "Provide at least one of searchFor, doi, or itemType.");
        }

        const payload: Record<string, unknown> = { page, page_size: pageSize };
        if (searchFor) payload.search_for = searchFor;
        if (doi) payload.doi = doi;
        if (itemType !== undefined) payload.item_type = itemType;
        if (order) payload.order = order;
        if (orderDirection) payload.order_direction = orderDirection;

        // Figshare's read-only search endpoint requires HTTP POST with a JSON body.
        // Pass method: "GET" to the governed transport so read-only error semantics
        // (504 figshare_deadline_exceeded and 502 figshare_output_limit) are preserved;
        // publicRequest upgrades GET-with-body to POST on the wire.
        const body = (await transport.send({ path: "/articles/search", method: "GET", jsonBody: payload })).body;
        if (!Array.isArray(body)) {
          throw failure(502, "figshare_invalid_response", "Invalid Figshare search results list.");
        }
        result = {
          page,
          pageSize,
          count: body.length,
          articles: body.map(summarizeArticle),
        };
        break;
      }

      case "figshare_list_articles": {
        const args = assertPlainObject(parameters, ["page", "pageSize", "order", "orderDirection", "publishedSince"]);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 50) ?? 10;
        const order = optionalEnum(args.order, "order", ORDER_SET);
        const orderDirection = optionalEnum(args.orderDirection, "orderDirection", DIRECTION_SET);
        const publishedSince = optionalNonEmptyString(args.publishedSince, "publishedSince");
        if (publishedSince && !DATE_RE.test(publishedSince)) {
          throw failure(422, "figshare_invalid_input", "publishedSince must use YYYY-MM-DD format.");
        }

        const body = (
          await transport.send({
            path: "/articles",
            method: "GET",
            query: {
              page,
              page_size: pageSize,
              order,
              order_direction: orderDirection,
              published_since: publishedSince,
            },
          })
        ).body;
        if (!Array.isArray(body)) {
          throw failure(502, "figshare_invalid_response", "Invalid Figshare articles list.");
        }
        result = {
          page,
          pageSize,
          count: body.length,
          articles: body.map(summarizeArticle),
        };
        break;
      }

      case "figshare_get_article": {
        const args = assertPlainObject(parameters, ["articleId"]);
        const articleId = requirePositiveInt(args.articleId, "articleId");
        const data = record((await transport.send({ path: `/articles/${articleId}`, method: "GET" })).body);
        if (typeof data.id !== "number") {
          throw failure(502, "figshare_invalid_response", "Invalid Figshare article payload.");
        }
        const license = data.license ? record(data.license) : null;
        result = {
          id: data.id,
          title: data.title ?? null,
          doi: data.doi ?? null,
          url: data.url_public_html ?? null,
          citation: data.citation ?? null,
          definedTypeName: data.defined_type_name ?? null,
          description: data.description ?? null,
          publishedDate: data.published_date ?? null,
          modifiedDate: data.modified_date ?? null,
          license: license ? { name: license.name ?? null, url: license.url ?? null } : null,
          authors: Array.isArray(data.authors)
            ? data.authors.map((a) => {
                const author = record(a);
                return { fullName: author.full_name ?? null, orcidId: author.orcid_id ?? null };
              })
            : [],
          categories: Array.isArray(data.categories)
            ? data.categories.map((c) => {
                const cat = record(c);
                return { id: cat.id ?? null, title: cat.title ?? null };
              })
            : [],
          tags: Array.isArray(data.tags) ? data.tags : [],
          files: Array.isArray(data.files)
            ? data.files.map((f) => {
                const file = record(f);
                return {
                  id: file.id ?? null,
                  name: file.name ?? null,
                  size: typeof file.size === "number" ? file.size : null,
                  downloadUrl: file.download_url ?? null,
                };
              })
            : [],
        };
        break;
      }

      case "figshare_list_collections": {
        const args = assertPlainObject(parameters, ["page", "pageSize", "order", "orderDirection"]);
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 50) ?? 10;
        const order = optionalEnum(args.order, "order", ORDER_SET);
        const orderDirection = optionalEnum(args.orderDirection, "orderDirection", DIRECTION_SET);

        const body = (
          await transport.send({
            path: "/collections",
            method: "GET",
            query: { page, page_size: pageSize, order, order_direction: orderDirection },
          })
        ).body;
        if (!Array.isArray(body)) {
          throw failure(502, "figshare_invalid_response", "Invalid Figshare collections list.");
        }
        result = {
          page,
          pageSize,
          count: body.length,
          collections: body.map(summarizeCollection),
        };
        break;
      }

      case "figshare_get_collection": {
        const args = assertPlainObject(parameters, ["collectionId"]);
        const collectionId = requirePositiveInt(args.collectionId, "collectionId");
        const data = record((await transport.send({ path: `/collections/${collectionId}`, method: "GET" })).body);
        if (typeof data.id !== "number") {
          throw failure(502, "figshare_invalid_response", "Invalid Figshare collection payload.");
        }
        result = {
          id: data.id,
          title: data.title ?? null,
          doi: data.doi ?? null,
          url: data.url_public_html ?? null,
          description: data.description ?? null,
          publishedDate: data.published_date ?? null,
          articlesCount: typeof data.articles_count === "number" ? data.articles_count : null,
          authors: Array.isArray(data.authors)
            ? data.authors.map((a) => record(a).full_name ?? null)
            : [],
          categories: Array.isArray(data.categories)
            ? data.categories.map((c) => {
                const cat = record(c);
                return { id: cat.id ?? null, title: cat.title ?? null };
              })
            : [],
        };
        break;
      }

      case "figshare_list_categories": {
        const args = assertPlainObject(parameters, ["search"]);
        const search = optionalNonEmptyString(args.search, "search")?.toLowerCase();
        const body = (await transport.send({ path: "/categories", method: "GET" })).body;
        if (!Array.isArray(body)) {
          throw failure(502, "figshare_invalid_response", "Invalid Figshare categories list.");
        }
        const mapped = body.map((entry) => {
          const c = record(entry);
          return {
            id: typeof c.id === "number" ? c.id : null,
            title: typeof c.title === "string" ? c.title : null,
            parentId: typeof c.parent_id === "number" ? c.parent_id : null,
            path: typeof c.path === "string" ? c.path : null,
          };
        });
        const filtered = search
          ? mapped.filter((c) => (c.title ?? "").toLowerCase().includes(search))
          : mapped;
        result = {
          totalCount: mapped.length,
          matchedCount: filtered.length,
          categories: filtered,
        };
        break;
      }

      default:
        throw failure(404, "figshare_unknown_tool", `Unknown Figshare tool: ${name}`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
