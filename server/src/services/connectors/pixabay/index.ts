import { HttpError } from "../../../errors.js";
import {
  createGovernedRestTransport,
  extractBearerAuthorization,
  type GovernedRestRequest,
} from "../rest-transport.js";
import {
  PIXABAY_BASE_URL,
  type PixabayToolName,
} from "./catalog.js";

export {
  PIXABAY_BASE_URL,
  PIXABAY_METHOD,
  PIXABAY_TOOLS,
  isCurrentPixabayCatalogEntry,
  isPixabayConnection,
  pixabayRisk,
  type PixabayToolName,
} from "./catalog.js";

const MAX_BYTES = 4 * 1024 * 1024;
const LANG_PATTERN = /^[a-z]{2}$/;
const IMAGE_TYPES = new Set(["all", "photo", "illustration", "vector"]);
const VIDEO_TYPES = new Set(["all", "film", "animation"]);
const ORIENTATIONS = new Set(["all", "horizontal", "vertical"]);
const ORDERS = new Set(["popular", "latest"]);
const CATEGORIES = new Set([
  "backgrounds",
  "fashion",
  "nature",
  "science",
  "education",
  "feelings",
  "health",
  "people",
  "religion",
  "places",
  "animals",
  "industry",
  "computer",
  "food",
  "sports",
  "transportation",
  "travel",
  "buildings",
  "business",
  "music",
]);

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(422, "Tool arguments must be a JSON object.", {
      code: "pixabay_invalid_arguments",
    });
  }
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlyArray<string>): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw new HttpError(422, `Unknown argument "${key}".`, {
        code: "pixabay_invalid_arguments",
      });
    }
  }
}

function optionalQueryString(obj: Record<string, unknown>, key: string, maxLen: number): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw new HttpError(422, `${key} must be a string.`, {
      code: "pixabay_invalid_arguments",
    });
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\r\n]/.test(trimmed)) {
    throw new HttpError(422, `${key} must be a non-empty string up to ${maxLen} characters.`, {
      code: "pixabay_invalid_arguments",
    });
  }
  return trimmed;
}

function optionalLang(obj: Record<string, unknown>): string | undefined {
  const value = obj.lang;
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !LANG_PATTERN.test(value.trim().toLowerCase())) {
    throw new HttpError(422, "lang must be a 2-letter lowercase ISO language code.", {
      code: "pixabay_invalid_arguments",
    });
  }
  return value.trim().toLowerCase();
}

function optionalBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw new HttpError(422, `${key} must be a boolean.`, {
      code: "pixabay_invalid_arguments",
    });
  }
  return value;
}

function optionalInt(obj: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new HttpError(422, `${key} must be an integer between ${min} and ${max}.`, {
      code: "pixabay_invalid_arguments",
    });
  }
  return value;
}

function requiredId(obj: Record<string, unknown>): number {
  const value = obj.id;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 999_999_999) {
    throw new HttpError(422, "id must be a positive integer between 1 and 999999999.", {
      code: "pixabay_invalid_arguments",
    });
  }
  return value;
}

function optionalEnum(
  obj: Record<string, unknown>,
  key: string,
  allowed: ReadonlySet<string>,
): string | undefined {
  const value = obj[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !allowed.has(value)) {
    throw new HttpError(422, `${key} must be one of: ${Array.from(allowed).join(", ")}.`, {
      code: "pixabay_invalid_arguments",
    });
  }
  return value;
}

function pixabayHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(401, "Pixabay API key was rejected.", {
      code: "pixabay_auth_failed",
    });
  }
  if (status === 400 || status === 422) {
    return new HttpError(422, "Pixabay rejected the query parameters or API key.", {
      code: "pixabay_invalid_request",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Pixabay resource was not found.", {
      code: "pixabay_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Pixabay rate limit was exceeded.", {
      code: "pixabay_rate_limited",
    });
  }
  return new HttpError(502, `Pixabay returned HTTP ${status}.`, {
    code: "pixabay_upstream_error",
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
      out[scrub(k)] = redactKey(v, apiKey);
    }
    return out;
  }
  return value;
}

interface ParsedSearchResponse {
  total: number;
  totalHits: number;
  hits: Array<Record<string, unknown>>;
}

function parseSearchResponse(body: unknown): ParsedSearchResponse {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(502, "Pixabay returned an invalid response payload.", {
      code: "pixabay_invalid_response",
    });
  }
  const record = body as Record<string, unknown>;
  if (
    typeof record.total !== "number" ||
    !Number.isFinite(record.total) ||
    typeof record.totalHits !== "number" ||
    !Number.isFinite(record.totalHits) ||
    !Array.isArray(record.hits)
  ) {
    throw new HttpError(502, "Pixabay returned a malformed search payload.", {
      code: "pixabay_invalid_response",
    });
  }
  const hits: Array<Record<string, unknown>> = record.hits.map(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new HttpError(502, "Pixabay returned a non-object hit entry.", {
        code: "pixabay_invalid_response",
      });
    }
    const hit = item as Record<string, unknown>;
    if (typeof hit.id !== "number" || typeof hit.pageURL !== "string" || !hit.pageURL.trim()) {
      throw new HttpError(502, "Pixabay returned a hit entry missing id or pageURL.", {
        code: "pixabay_invalid_response",
      });
    }
    return hit;
  });

  return {
    total: record.total,
    totalHits: record.totalHits,
    hits,
  };
}

export function pixabayClient(
  headers: Record<string, string>,
  request: GovernedRestRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "pixabay_credential_missing",
    message: "Pixabay API key is missing or invalid.",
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
    baseUrl: PIXABAY_BASE_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "pixabay_credential_missing",
        message: "Pixabay API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "pixabay_invalid_endpoint",
        message: "Pixabay request resolved outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "pixabay_deadline_exceeded",
        message: "Pixabay request exceeded its deadline.",
      },
      inputLimit: {
        code: "pixabay_input_limit",
        message: "Pixabay request body exceeded the 4 MiB limit.",
      },
      outputLimit: {
        code: "pixabay_output_limit",
        message: "Pixabay response exceeded the 4 MiB limit.",
      },
      outcomeUnknown: {
        code: "pixabay_outcome_unknown",
        transportMessage: () => "Pixabay request failed with an unknown transport error.",
        serverErrorMessage: "Pixabay returned an unexpected server error.",
        interruptedMessage: "Pixabay response stream was interrupted.",
        unparseableWriteMessage: "Pixabay returned an unparseable response.",
      },
      invalidResponse: {
        code: "pixabay_invalid_response",
        message: "Pixabay returned invalid JSON.",
      },
      httpError: pixabayHttpError,
    },
  });

  function sanitize<T>(value: T): T {
    return transport.sanitize(redactKey(value, apiKey)) as T;
  }

  async function probe() {
    const { body } = await transport.send({
      path: "/",
      method: "GET",
      query: { q: "nature", per_page: 3, safesearch: true },
    });
    const parsed = parseSearchResponse(body);
    return sanitize({
      connected: true,
      total: parsed.total,
      totalHits: parsed.totalHits,
      sampleCount: parsed.hits.length,
    });
  }

  async function invoke(name: string, rawArgs: unknown): Promise<unknown> {
    const args = asObject(rawArgs ?? {});
    switch (name as PixabayToolName) {
      case "pixabay_search_images": {
        assertAllowedKeys(args, [
          "q",
          "lang",
          "image_type",
          "orientation",
          "category",
          "editors_choice",
          "safesearch",
          "order",
          "page",
          "per_page",
        ]);
        const q = optionalQueryString(args, "q", 100);
        const lang = optionalLang(args);
        const imageType = optionalEnum(args, "image_type", IMAGE_TYPES);
        const orientation = optionalEnum(args, "orientation", ORIENTATIONS);
        const category = optionalEnum(args, "category", CATEGORIES);
        const editorsChoice = optionalBool(args, "editors_choice");
        const safesearch = optionalBool(args, "safesearch") ?? true;
        const order = optionalEnum(args, "order", ORDERS);
        const page = optionalInt(args, "page", 1, 100);
        const perPage = optionalInt(args, "per_page", 3, 200) ?? 10;

        const query: Record<string, unknown> = {
          safesearch,
          per_page: perPage,
        };
        if (q !== undefined) query.q = q;
        if (lang !== undefined) query.lang = lang;
        if (imageType !== undefined) query.image_type = imageType;
        if (orientation !== undefined) query.orientation = orientation;
        if (category !== undefined) query.category = category;
        if (editorsChoice !== undefined) query.editors_choice = editorsChoice;
        if (order !== undefined) query.order = order;
        if (page !== undefined) query.page = page;

        const { body } = await transport.send({ path: "/", method: "GET", query });
        const parsed = parseSearchResponse(body);
        return sanitize({
          total: parsed.total,
          totalHits: parsed.totalHits,
          count: parsed.hits.length,
          hits: parsed.hits,
        });
      }

      case "pixabay_get_image": {
        assertAllowedKeys(args, ["id"]);
        const id = requiredId(args);
        const { body } = await transport.send({ path: "/", method: "GET", query: { id } });
        const parsed = parseSearchResponse(body);
        const hit = parsed.hits[0];
        if (!hit) {
          throw new HttpError(404, `Pixabay image ${id} was not found.`, {
            code: "pixabay_not_found",
          });
        }
        return sanitize(hit);
      }

      case "pixabay_search_videos": {
        assertAllowedKeys(args, [
          "q",
          "lang",
          "video_type",
          "category",
          "editors_choice",
          "safesearch",
          "order",
          "page",
          "per_page",
        ]);
        const q = optionalQueryString(args, "q", 100);
        const lang = optionalLang(args);
        const videoType = optionalEnum(args, "video_type", VIDEO_TYPES);
        const category = optionalEnum(args, "category", CATEGORIES);
        const editorsChoice = optionalBool(args, "editors_choice");
        const safesearch = optionalBool(args, "safesearch") ?? true;
        const order = optionalEnum(args, "order", ORDERS);
        const page = optionalInt(args, "page", 1, 100);
        const perPage = optionalInt(args, "per_page", 3, 200) ?? 10;

        const query: Record<string, unknown> = {
          safesearch,
          per_page: perPage,
        };
        if (q !== undefined) query.q = q;
        if (lang !== undefined) query.lang = lang;
        if (videoType !== undefined) query.video_type = videoType;
        if (category !== undefined) query.category = category;
        if (editorsChoice !== undefined) query.editors_choice = editorsChoice;
        if (order !== undefined) query.order = order;
        if (page !== undefined) query.page = page;

        const { body } = await transport.send({ path: "/videos/", method: "GET", query });
        const parsed = parseSearchResponse(body);
        return sanitize({
          total: parsed.total,
          totalHits: parsed.totalHits,
          count: parsed.hits.length,
          hits: parsed.hits,
        });
      }

      case "pixabay_get_video": {
        assertAllowedKeys(args, ["id"]);
        const id = requiredId(args);
        const { body } = await transport.send({ path: "/videos/", method: "GET", query: { id } });
        const parsed = parseSearchResponse(body);
        const hit = parsed.hits[0];
        if (!hit) {
          throw new HttpError(404, `Pixabay video ${id} was not found.`, {
            code: "pixabay_not_found",
          });
        }
        return sanitize(hit);
      }

      default:
        throw new HttpError(404, `Unknown Pixabay tool: ${name}`, {
          code: "pixabay_unknown_tool",
        });
    }
  }

  return { probe, invoke };
}
