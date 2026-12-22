import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport } from "../rest-transport.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";
import {
  MEDIASTACK_CATEGORIES,
  MEDIASTACK_OPERATIONS,
  MEDIASTACK_TOOLS,
  mediastackRisk,
} from "./catalog.js";

export { MEDIASTACK_TOOLS, mediastackRisk };

export const MEDIASTACK_API_BASE_URL = "https://api.mediastack.com/v1";
export const MEDIASTACK_METHOD = "mediastack-api-key";
export const MEDIASTACK_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

type RequestFn = (url: string, init: RequestInit) => Promise<Response>;

const categorySchema = z.enum(MEDIASTACK_CATEGORIES);
const iso2Schema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z]{2}$/, "Must be a 2-letter ISO code")
  .transform((v) => v.toLowerCase());
const sourceCodeSchema = z
  .string()
  .trim()
  .regex(/^-?[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/, "Invalid Mediastack source code");

function isValidCalendarDate(dateStr: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

const dateFilterSchema = z
  .string()
  .trim()
  .refine((value) => {
    const parts = value.split(",");
    if (parts.length === 1) return isValidCalendarDate(parts[0]!);
    if (parts.length === 2) {
      return (
        isValidCalendarDate(parts[0]!) &&
        isValidCalendarDate(parts[1]!) &&
        parts[0]! <= parts[1]!
      );
    }
    return false;
  }, { message: "Date must be YYYY-MM-DD or an ordered range YYYY-MM-DD,YYYY-MM-DD" });

const searchNewsInputSchema = z
  .object({
    keywords: z.string().trim().min(1).max(200).optional(),
    sources: z.array(sourceCodeSchema).min(1).max(20).optional(),
    categories: z.array(categorySchema).min(1).max(7).optional(),
    countries: z.array(iso2Schema).min(1).max(20).optional(),
    languages: z.array(iso2Schema).min(1).max(20).optional(),
    date: dateFilterSchema.optional(),
    sort: z.enum(["published_desc", "published_asc", "popularity"]).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

const listSourcesInputSchema = z
  .object({
    search: z.string().trim().min(1).max(100).optional(),
    categories: z.array(categorySchema).min(1).max(7).optional(),
    countries: z.array(iso2Schema).min(1).max(20).optional(),
    languages: z.array(iso2Schema).min(1).max(20).optional(),
    limit: z.number().int().min(1).max(100).optional(),
    offset: z.number().int().min(0).max(10000).optional(),
  })
  .strict();

const EXPECTED_CATALOG = new Map(
  MEDIASTACK_OPERATIONS.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function isMediastackConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const cfg = connection.config ?? {};
  const url =
    typeof cfg.url === "string"
      ? cfg.url
      : typeof cfg.serverUrl === "string"
        ? cfg.serverUrl
        : "";
  const methodKey =
    typeof cfg.connectionMethodKey === "string"
      ? cfg.connectionMethodKey
      : typeof cfg.methodKey === "string"
        ? cfg.methodKey
        : "";
  const normalizedUrl = url.replace(/\/+$/, "").toLowerCase();
  return (
    cfg.sourceTemplateKey === "mediastack" &&
    methodKey === MEDIASTACK_METHOD &&
    normalizedUrl === MEDIASTACK_API_BASE_URL
  );
}

export function isCurrentMediastackCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = EXPECTED_CATALOG.get(entry.toolName);
  return (
    expected !== undefined &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "authorization" && typeof v === "string") {
      const stripped = v.replace(/^bearer\s+/i, "").trim();
      if (stripped.length > 0 && !/[\r\n]/.test(stripped)) {
        return stripped;
      }
    }
  }
  throw new HttpError(401, "Missing Mediastack API key.", {
    code: "mediastack_auth_failed",
  });
}

function redactSecretStrings(value: unknown, secrets: readonly string[]): unknown {
  const needles = secrets.filter((s) => s.length >= 4);
  if (needles.length === 0) return value;

  const replaceInString = (input: string): string => {
    let out = input;
    for (const needle of needles) {
      if (out.includes(needle)) {
        out = out.split(needle).join("[redacted]");
      }
    }
    return out;
  };

  const walk = (node: unknown): unknown => {
    if (typeof node === "string") return replaceInString(node);
    if (Array.isArray(node)) return node.map(walk);
    if (node !== null && typeof node === "object") {
      const result: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
        result[k] = walk(v);
      }
      return result;
    }
    return node;
  };

  return walk(value);
}

function throwIfMediastackError(raw: unknown): void {
  const obj = asRecord(raw);
  const errObj = asRecord(obj?.error);
  if (!errObj) return;
  const code = asString(errObj.code) ?? "unknown";
  const message = asString(errObj.message) ?? "Mediastack API returned an error.";
  if (code === "invalid_access_key" || code === "missing_access_key" || code === "inactive_user") {
    throw new HttpError(401, message, { code: "mediastack_auth_failed" });
  }
  if (code === "https_access_restricted" || code === "function_access_restricted") {
    throw new HttpError(403, message, { code: "mediastack_permission_denied" });
  }
  if (code === "rate_limit_reached" || code === "usage_limit_reached") {
    throw new HttpError(429, message, { code: "mediastack_rate_limited" });
  }
  if (code === "validation_error" || code === "invalid_date") {
    throw new HttpError(422, message, { code: "mediastack_invalid_arguments" });
  }
  throw new HttpError(502, message, { code: "mediastack_upstream_failed" });
}

function asNonNegativeInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

function parsePagination(
  rawPagination: unknown,
  fallbackLimit: number,
  fallbackOffset: number,
  itemCount: number,
) {
  const p = asRecord(rawPagination);
  if (!p) {
    throw new HttpError(502, "Mediastack response is missing pagination metadata.", {
      code: "mediastack_invalid_response",
    });
  }
  const limit = p.limit === undefined ? fallbackLimit : asNonNegativeInt(p.limit);
  const offset = p.offset === undefined ? fallbackOffset : asNonNegativeInt(p.offset);
  const count = p.count === undefined ? itemCount : asNonNegativeInt(p.count);
  const total = asNonNegativeInt(p.total);
  if (limit === null || offset === null || count === null || total === null || count !== itemCount) {
    throw new HttpError(502, "Mediastack pagination metadata is invalid.", {
      code: "mediastack_invalid_response",
    });
  }
  const hasMore = count > 0 && offset + count < total;
  return {
    limit,
    offset,
    count,
    total,
    hasMore,
    nextOffset: hasMore ? offset + count : null,
  };
}

function summarizeArticle(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const title = asString(obj.title);
  const url = asString(obj.url);
  if (!title || !url) return null;
  return {
    title,
    description: asString(obj.description),
    url,
    source: asString(obj.source),
    author: asString(obj.author),
    category: asString(obj.category),
    language: asString(obj.language),
    country: asString(obj.country),
    image: asString(obj.image),
    publishedAt: asString(obj.published_at),
  };
}

function summarizeSource(raw: unknown): Record<string, unknown> | null {
  const obj = asRecord(raw);
  if (!obj) return null;
  const code = asString(obj.code);
  const name = asString(obj.name);
  if (!code || !name) return null;
  return {
    code,
    name,
    category: asString(obj.category),
    country: asString(obj.country),
    language: asString(obj.language),
    url: asString(obj.url),
  };
}

function parseInput<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    throw new HttpError(422, "Invalid Mediastack tool arguments.", {
      code: "mediastack_invalid_arguments",
      issues: parsed.error.issues.map((i) => ({
        path: i.path.join("."),
        message: i.message,
      })),
    });
  }
  return parsed.data;
}

export function mediastackClient(
  headers: Record<string, string>,
  request: RequestFn,
  signal?: AbortSignal,
  deadlineAt?: number,
  probeRetryDelayMs = 1200,
) {
  const apiKey = extractApiKey(headers);
  const secretNeedles = Array.from(
    new Set([apiKey, encodeURIComponent(apiKey)].filter((s) => s.length >= 4)),
  );

  const redactAndSanitize = (value: unknown) =>
    transport.sanitize(redactSecretStrings(value, secretNeedles));

  const redactError = (err: unknown): never => {
    if (err instanceof HttpError) {
      const redactedMsg = redactSecretStrings(err.message, secretNeedles);
      const redactedDetails = redactSecretStrings(err.details, secretNeedles);
      throw new HttpError(
        err.status,
        typeof redactedMsg === "string" ? redactedMsg : err.message,
        redactedDetails,
      );
    }
    throw err;
  };

  const wrappedRequest: RequestFn = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("Authorization");
    outgoingHeaders.set("Accept", "application/json");
    const parsedUrl = new URL(url);
    parsedUrl.searchParams.set("access_key", apiKey);
    return request(parsedUrl.toString(), { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: MEDIASTACK_API_BASE_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wrappedRequest,
    signal,
    deadlineAt,
    maxBytes: MEDIASTACK_MAX_RESPONSE_BYTES,
    errors: {
      credentialMissing: {
        code: "mediastack_auth_failed",
        message: "Missing Mediastack API key.",
      },
      invalidEndpoint: {
        code: "mediastack_invalid_endpoint",
        message: "Mediastack request targeted an invalid endpoint.",
      },
      deadlineExceeded: {
        code: "mediastack_deadline_exceeded",
        message: "Mediastack API request timed out.",
      },
      inputLimit: {
        code: "mediastack_invalid_arguments",
        message: "Mediastack request exceeded the safety limit.",
      },
      outputLimit: {
        code: "mediastack_response_too_large",
        message: "Mediastack response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "mediastack_upstream_failed",
        transportMessage: () => "Mediastack API request failed due to a network error.",
        serverErrorMessage: "Mediastack API returned a server error.",
        interruptedMessage: "Mediastack API response was interrupted.",
        unparseableWriteMessage: "Mediastack API returned an unparseable response.",
      },
      invalidResponse: {
        code: "mediastack_invalid_response",
        message: "Mediastack returned an unexpected response payload.",
      },
      httpError: (status: number) => {
        if (status === 401) {
          return new HttpError(401, "Mediastack authentication failed. Check your API access key.", {
            code: "mediastack_auth_failed",
          });
        }
        if (status === 403) {
          return new HttpError(403, "Mediastack API key does not permit this request on the current plan.", {
            code: "mediastack_permission_denied",
          });
        }
        if (status === 404) {
          return new HttpError(404, "Requested Mediastack resource was not found.", {
            code: "mediastack_not_found",
          });
        }
        if (status === 429) {
          return new HttpError(429, "Mediastack API rate limit exceeded. Retry shortly.", {
            code: "mediastack_rate_limited",
          });
        }
        return new HttpError(502, `Mediastack API request failed with HTTP ${status}.`, {
          code: "mediastack_upstream_failed",
        });
      },
    },
  });

  const sleepWithSignal = (ms: number) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new HttpError(504, "Mediastack API request timed out.", { code: "mediastack_deadline_exceeded" }));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new HttpError(504, "Mediastack API request timed out.", { code: "mediastack_deadline_exceeded" }));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
    });

  const runProbeOnce = async () => {
    const { body } = await transport.send({
      path: "/news",
      method: "GET",
      query: { limit: 1 },
    });
    throwIfMediastackError(body);
    const obj = asRecord(body);
    if (!obj || !Array.isArray(obj.data)) {
      throw new HttpError(502, "Mediastack probe returned an unexpected payload.", {
        code: "mediastack_invalid_response",
      });
    }
    const pagination = parsePagination(obj.pagination, 1, 0, obj.data.length);
    return redactAndSanitize({
      ok: true,
      workspaceLabel: "Mediastack",
      details: {
        totalAvailableArticles: pagination.total,
      },
    });
  };

  return {
    async probe() {
      try {
        return await runProbeOnce();
      } catch (err) {
        if (
          err instanceof HttpError &&
          err.status === 429 &&
          !signal?.aborted &&
          (deadlineAt === undefined || deadlineAt - Date.now() > probeRetryDelayMs + 500)
        ) {
          try {
            await sleepWithSignal(probeRetryDelayMs);
            return await runProbeOnce();
          } catch (retryErr) {
            return redactError(retryErr);
          }
        }
        return redactError(err);
      }
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "mediastack_search_news": {
          const input = parseInput(searchNewsInputSchema, parameters);
          const limit = input.limit ?? 25;
          const offset = input.offset ?? 0;
          try {
            const { body } = await transport.send({
              path: "/news",
              method: "GET",
              query: {
                keywords: input.keywords,
                sources: input.sources?.join(","),
                categories: input.categories?.join(","),
                countries: input.countries?.join(","),
                languages: input.languages?.join(","),
                date: input.date,
                sort: input.sort,
                limit,
                offset,
              },
            });
            throwIfMediastackError(body);
            const obj = asRecord(body);
            if (!obj || !Array.isArray(obj.data)) {
              throw new HttpError(502, "Mediastack news response is missing data array.", {
                code: "mediastack_invalid_response",
              });
            }
            const articles = obj.data.map((entry) => {
              const summary = summarizeArticle(entry);
              if (!summary) {
                throw new HttpError(502, "Mediastack returned an invalid article entry.", {
                  code: "mediastack_invalid_response",
                });
              }
              return summary;
            });
            const pagination = parsePagination(obj.pagination, limit, offset, articles.length);
            return redactAndSanitize({ pagination, articles });
          } catch (err) {
            return redactError(err);
          }
        }

        case "mediastack_list_sources": {
          const input = parseInput(listSourcesInputSchema, parameters);
          const limit = input.limit ?? 25;
          const offset = input.offset ?? 0;
          try {
            const { body } = await transport.send({
              path: "/sources",
              method: "GET",
              query: {
                search: input.search,
                categories: input.categories?.join(","),
                countries: input.countries?.join(","),
                languages: input.languages?.join(","),
                limit,
                offset,
              },
            });
            throwIfMediastackError(body);
            const obj = asRecord(body);
            if (!obj || !Array.isArray(obj.data)) {
              throw new HttpError(502, "Mediastack sources response is missing data array.", {
                code: "mediastack_invalid_response",
              });
            }
            const sources = obj.data.map((entry) => {
              const summary = summarizeSource(entry);
              if (!summary) {
                throw new HttpError(502, "Mediastack returned an invalid source entry.", {
                  code: "mediastack_invalid_response",
                });
              }
              return summary;
            });
            const pagination = parsePagination(obj.pagination, limit, offset, sources.length);
            return redactAndSanitize({ pagination, sources });
          } catch (err) {
            return redactError(err);
          }
        }

        default:
          throw new HttpError(404, `Unknown Mediastack tool: ${name}`, {
            code: "mediastack_unknown_tool",
          });
      }
    },
  };
}
