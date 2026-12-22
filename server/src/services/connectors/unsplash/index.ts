import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { UNSPLASH_API_URL, unsplashOperations } from "./catalog.js";

export {
  UNSPLASH_API_URL,
  UNSPLASH_METHOD,
  UNSPLASH_TOOLS,
  isCurrentUnsplashCatalogEntry,
  isUnsplashConnection,
  unsplashRisk,
} from "./catalog.js";

export type UnsplashRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function redactToken(value: unknown, token: string): unknown {
  if (!token) return value;
  if (typeof value === "string") return value.split(token).join("[REDACTED]");
  if (Array.isArray(value)) return value.map((item) => redactToken(item, token));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactToken(v, token)]),
    );
  }
  return value;
}

function requireIdRecordList(items: unknown[], message: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const item of items) {
    const obj = record(item);
    if (!obj || typeof obj.id !== "string" || !obj.id) {
      throw failure(502, "unsplash_invalid_response", message);
    }
    out.push(obj);
  }
  return out;
}

function summarizePhoto(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const urls = record(row.urls);
  const links = record(row.links);
  const user = record(row.user);
  const userLinks = record(user?.links);
  return {
    id: typeof row.id === "string" ? row.id : null,
    slug: typeof row.slug === "string" ? row.slug : null,
    description: typeof row.description === "string" ? row.description : null,
    altDescription: typeof row.alt_description === "string" ? row.alt_description : null,
    width: typeof row.width === "number" ? row.width : null,
    height: typeof row.height === "number" ? row.height : null,
    color: typeof row.color === "string" ? row.color : null,
    likes: typeof row.likes === "number" ? row.likes : null,
    createdAt: typeof row.created_at === "string" ? row.created_at : null,
    urls: urls
      ? {
        raw: typeof urls.raw === "string" ? urls.raw : null,
        full: typeof urls.full === "string" ? urls.full : null,
        regular: typeof urls.regular === "string" ? urls.regular : null,
        small: typeof urls.small === "string" ? urls.small : null,
        thumb: typeof urls.thumb === "string" ? urls.thumb : null,
      }
      : null,
    htmlUrl: typeof links?.html === "string" ? links.html : null,
    photographer: user
      ? {
        name: typeof user.name === "string" ? user.name : null,
        username: typeof user.username === "string" ? user.username : null,
        profileUrl: typeof userLinks?.html === "string" ? userLinks.html : null,
      }
      : null,
  };
}

function summarizeCollection(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const links = record(row.links);
  const user = record(row.user);
  return {
    id: typeof row.id === "string" ? row.id : null,
    title: typeof row.title === "string" ? row.title : null,
    description: typeof row.description === "string" ? row.description : null,
    totalPhotos: typeof row.total_photos === "number" ? row.total_photos : null,
    publishedAt: typeof row.published_at === "string" ? row.published_at : null,
    htmlUrl: typeof links?.html === "string" ? links.html : null,
    curatorUsername: typeof user?.username === "string" ? user.username : null,
  };
}

function summarizeTopic(raw: unknown): Record<string, unknown> {
  const row = record(raw) ?? {};
  const links = record(row.links);
  return {
    id: typeof row.id === "string" ? row.id : null,
    slug: typeof row.slug === "string" ? row.slug : null,
    title: typeof row.title === "string" ? row.title : null,
    description: typeof row.description === "string" ? row.description : null,
    featured: typeof row.featured === "boolean" ? row.featured : null,
    totalPhotos: typeof row.total_photos === "number" ? row.total_photos : null,
    htmlUrl: typeof links?.html === "string" ? links.html : null,
  };
}

export function unsplashClient(
  headers: Record<string, string>,
  request: UnsplashRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "unsplash_credential_missing",
    message: "Reconnect Unsplash to restore its access key.",
  });

  const wireRequest: UnsplashRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.set("Authorization", `Client-ID ${token}`);
    nextHeaders.set("Accept-Version", "v1");
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: UNSPLASH_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "unsplash_credential_missing",
        message: "Reconnect Unsplash to restore its access key.",
      },
      invalidEndpoint: {
        code: "unsplash_invalid_endpoint",
        message: "Unexpected Unsplash endpoint.",
      },
      deadlineExceeded: {
        code: "unsplash_deadline_exceeded",
        message: "The Unsplash request timed out.",
      },
      inputLimit: {
        code: "unsplash_input_limit",
        message: "The Unsplash request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "unsplash_output_limit",
        message: "Unsplash returned more than 4 MiB.",
      },
      outcomeUnknown: {
        code: "unsplash_outcome_unknown",
        transportMessage: () => "Unsplash did not return a result. Retry later.",
        serverErrorMessage: "Unsplash reported an error. Retry later.",
        interruptedMessage: "Unsplash's response was interrupted.",
        unparseableWriteMessage: "Unsplash returned an unreadable response.",
      },
      invalidResponse: {
        code: "unsplash_invalid_response",
        message: "Unsplash returned an unexpected response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        if (status === 401 || status === 403) {
          return failure(status, "unsplash_unauthorized", "Unsplash rejected the access key. Check your key and reconnect.");
        }
        if (status === 404) {
          return failure(404, "unsplash_not_found", "Requested Unsplash resource was not found.");
        }
        if (status === 429) {
          return failure(429, "unsplash_rate_limited", "Unsplash rate limit exceeded. Wait before retrying.");
        }
        return failure(status, "unsplash_request_failed", "Unsplash could not complete this request. Check the arguments and retry.");
      },
    },
  });

  function sanitizeAll<T>(value: T): T {
    return transport.sanitize(redactToken(value, token)) as T;
  }

  async function getJson(path: string): Promise<unknown> {
    const response = await transport.send({ path, method: "GET" });
    return response.body;
  }

  function queryString(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const encoded = search.toString();
    return encoded ? `?${encoded}` : "";
  }

  async function probe() {
    const data = await getJson("/photos?per_page=1");
    if (!Array.isArray(data)) {
      throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected photo feed payload.");
    }
    const first = record(data[0]);
    return sanitizeAll({
      ok: true,
      samplePhotoId: typeof first?.id === "string" ? first.id : null,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = unsplashOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "unsplash_tool_not_found", `Unknown Unsplash tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "unsplash_arguments_invalid", "Invalid Unsplash action arguments.");
    const args = record(parsed.data) ?? {};

    let result: unknown;
    switch (name) {
      case "unsplash_search_photos": {
        const qs = queryString({
          query: args.query as string,
          page: args.page as number | undefined,
          per_page: args.perPage as number | undefined,
          order_by: args.orderBy as string | undefined,
          orientation: args.orientation as string | undefined,
          color: args.color as string | undefined,
          content_filter: args.contentFilter as string | undefined,
        });
        const data = record(await getJson(`/search/photos${qs}`));
        if (!data || !Array.isArray(data.results) || typeof data.total !== "number") {
          throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected photo search payload.");
        }
        result = {
          total: data.total,
          totalPages: typeof data.total_pages === "number" ? data.total_pages : null,
          results: requireIdRecordList(data.results, "Unsplash returned an invalid photo search item.").map(summarizePhoto),
        };
        break;
      }

      case "unsplash_get_photo": {
        const id = encodeURIComponent(args.id as string);
        const data = record(await getJson(`/photos/${id}`));
        if (!data || typeof data.id !== "string" || !data.id) {
          throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected photo payload.");
        }
        result = summarizePhoto(data);
        break;
      }

      case "unsplash_get_random_photo": {
        const qs = queryString({
          query: args.query as string | undefined,
          topics: args.topics as string | undefined,
          collections: args.collections as string | undefined,
          orientation: args.orientation as string | undefined,
          count: args.count as number | undefined,
        });
        const data = await getJson(`/photos/random${qs}`);
        if (Array.isArray(data)) {
          result = {
            photos: requireIdRecordList(data, "Unsplash returned an invalid random photo item.").map(summarizePhoto),
          };
        } else {
          const obj = record(data);
          if (!obj || typeof obj.id !== "string" || !obj.id) {
            throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected random photo payload.");
          }
          result = { photos: [summarizePhoto(obj)] };
        }
        break;
      }

      case "unsplash_list_photos": {
        const qs = queryString({
          page: args.page as number | undefined,
          per_page: args.perPage as number | undefined,
          order_by: args.orderBy as string | undefined,
        });
        const data = await getJson(`/photos${qs}`);
        if (!Array.isArray(data)) {
          throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected photo list payload.");
        }
        result = {
          photos: requireIdRecordList(data, "Unsplash returned an invalid photo list item.").map(summarizePhoto),
        };
        break;
      }

      case "unsplash_search_collections": {
        const qs = queryString({
          query: args.query as string,
          page: args.page as number | undefined,
          per_page: args.perPage as number | undefined,
        });
        const data = record(await getJson(`/search/collections${qs}`));
        if (!data || !Array.isArray(data.results) || typeof data.total !== "number") {
          throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected collection search payload.");
        }
        result = {
          total: data.total,
          totalPages: typeof data.total_pages === "number" ? data.total_pages : null,
          results: requireIdRecordList(data.results, "Unsplash returned an invalid collection item.").map(summarizeCollection),
        };
        break;
      }

      case "unsplash_list_topics": {
        const qs = queryString({
          page: args.page as number | undefined,
          per_page: args.perPage as number | undefined,
          order_by: args.orderBy as string | undefined,
        });
        const data = await getJson(`/topics${qs}`);
        if (!Array.isArray(data)) {
          throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected topics payload.");
        }
        result = {
          topics: requireIdRecordList(data, "Unsplash returned an invalid topic item.").map(summarizeTopic),
        };
        break;
      }

      case "unsplash_get_user_photos": {
        const username = encodeURIComponent(args.username as string);
        const qs = queryString({
          page: args.page as number | undefined,
          per_page: args.perPage as number | undefined,
          order_by: args.orderBy as string | undefined,
          orientation: args.orientation as string | undefined,
        });
        const data = await getJson(`/users/${username}/photos${qs}`);
        if (!Array.isArray(data)) {
          throw failure(502, "unsplash_invalid_response", "Unsplash returned an unexpected user photos payload.");
        }
        result = {
          photos: requireIdRecordList(data, "Unsplash returned an invalid user photo item.").map(summarizePhoto),
        };
        break;
      }

      default:
        throw failure(404, "unsplash_tool_not_found", `Unknown Unsplash tool: ${name}`);
    }

    return sanitizeAll(result);
  }

  return { probe, invoke };
}
