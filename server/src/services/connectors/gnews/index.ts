import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  GNEWS_API_URL,
  GNEWS_METHOD,
  GNEWS_TOOLS,
  gnewsOperations,
  gnewsRisk,
  isCurrentGnewsCatalogEntry,
} from "./catalog.js";

export {
  GNEWS_API_URL,
  GNEWS_METHOD,
  GNEWS_TOOLS,
  gnewsRisk,
  isCurrentGnewsCatalogEntry,
};

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_RATE_LIMIT_RETRIES = 2;
const DEFAULT_RATE_LIMIT_DELAY_MS = 1100;
const MAX_RATE_LIMIT_DELAY_MS = 5000;

const articleFields = [
  "id",
  "title",
  "description",
  "content",
  "url",
  "image",
  "publishedAt",
  "lang",
] as const;

const sourceFields = [
  "id",
  "name",
  "url",
  "country",
] as const;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function pick(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const input = isRecord(value) ? value : {};
  const out: Record<string, unknown> = {};
  for (const field of fields) {
    if (input[field] !== undefined) out[field] = input[field];
  }
  return out;
}

function readHeader(headers: Record<string, string>, name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function extractApiKey(headers: Record<string, string>): string {
  const explicit = readHeader(headers, "x-api-key")?.trim();
  const auth = readHeader(headers, "authorization")?.trim() ?? "";
  const raw = explicit || (/^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, "").trim() : auth);
  if (!raw || /\s/.test(raw) || /[\r\n\0]/.test(raw)) {
    throw failure(401, "gnews_auth_missing", "GNews API key is missing or malformed.");
  }
  return raw;
}

function redactKey(value: unknown, apiKey: string): unknown {
  const encoded = encodeURIComponent(apiKey);
  const scrub = (text: string): string => {
    let out = text.split(apiKey).join("[REDACTED]");
    if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
    return out;
  };
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) return value.map(item => redactKey(item, apiKey));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactKey(v, apiKey);
    }
    return out;
  }
  return value;
}

function parseRetryDelayMs(response: Response, attempt: number): number | null {
  const raw = response.headers.get("retry-after")?.trim();
  if (raw) {
    if (/^\d+$/.test(raw)) {
      return Number(raw) * 1000;
    }
    const parsedDateMs = Date.parse(raw);
    if (!Number.isNaN(parsedDateMs)) {
      return Math.max(0, parsedDateMs - Date.now());
    }
    return null;
  }
  return DEFAULT_RATE_LIMIT_DELAY_MS * (attempt + 1);
}

function waitWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function parseArticlesResponse(body: unknown): {
  totalArticles: number;
  articles: Record<string, unknown>[];
} {
  if (!isRecord(body) || !Array.isArray(body.articles)) {
    throw failure(502, "gnews_invalid_response", "GNews did not return a valid articles payload.");
  }
  const articles: Record<string, unknown>[] = [];
  for (const item of body.articles as unknown[]) {
    if (!isRecord(item) || typeof item.title !== "string" || typeof item.url !== "string") {
      throw failure(502, "gnews_invalid_response", "GNews returned a malformed article entry.");
    }
    const summary = pick(item, articleFields);
    if (isRecord(item.source)) {
      summary.source = pick(item.source, sourceFields);
    }
    articles.push(summary);
  }
  const totalArticles = typeof body.totalArticles === "number" ? body.totalArticles : articles.length;
  return { totalArticles, articles };
}

export function isGnewsConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const rawUrl = typeof connection.config?.url === "string"
    ? connection.config.url.trim()
    : typeof connection.config?.serverUrl === "string"
      ? connection.config.serverUrl.trim()
      : "";
  return (
    connection.config?.sourceTemplateKey === "gnews" ||
    rawUrl === GNEWS_API_URL ||
    rawUrl === `${GNEWS_API_URL}/`
  );
}

export function gnewsClient(
  headers: Record<string, string>,
  request: GovernedRestRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractApiKey(headers);
  const sanitizeOutput = <T>(value: T): T => transport.sanitize(redactKey(value, apiKey)) as T;

  const wireRequest: GovernedRestRequest = async (url, init) => {
    const outgoingHeaders = new Headers(init.headers);
    outgoingHeaders.delete("authorization");
    outgoingHeaders.set("X-Api-Key", apiKey);
    const finalInit = { ...init, headers: outgoingHeaders };

    let response = await request(url, finalInit);
    for (let attempt = 0; attempt < MAX_RATE_LIMIT_RETRIES && response.status === 429; attempt++) {
      const delayMs = parseRetryDelayMs(response, attempt);
      if (delayMs === null || delayMs > MAX_RATE_LIMIT_DELAY_MS || Date.now() + delayMs >= deadlineAt) break;
      await response.body?.cancel().catch(() => {});
      await waitWithSignal(delayMs, init.signal ?? signal);
      response = await request(url, finalInit);
    }
    return response;
  };

  const transport = createGovernedRestTransport({
    baseUrl: GNEWS_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_RESPONSE_BYTES,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "gnews_auth_missing",
        message: "Reconnect GNews to restore its API key.",
      },
      invalidEndpoint: {
        code: "gnews_invalid_endpoint",
        message: "Unexpected GNews endpoint.",
      },
      deadlineExceeded: {
        code: "gnews_deadline_exceeded",
        message: "The GNews request timed out.",
      },
      inputLimit: {
        code: "gnews_input_limit",
        message: "The GNews request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "gnews_output_limit",
        message: "GNews returned a response larger than 4 MiB.",
      },
      outcomeUnknown: {
        code: "gnews_outcome_unknown",
        transportMessage: () => "GNews did not return a result.",
        serverErrorMessage: "GNews reported an unexpected server error.",
        interruptedMessage: "GNews's response was interrupted.",
        unparseableWriteMessage: "GNews returned an unreadable response.",
      },
      invalidResponse: {
        code: "gnews_invalid_response",
        message: "GNews returned an invalid response.",
      },
      httpError: (status) => {
        if (status === 401) {
          return failure(401, "gnews_request_failed", "GNews rejected this API key. Check your GNews API key.");
        }
        if (status === 403) {
          return failure(
            403,
            "gnews_request_failed",
            "GNews denied access or daily quota was exceeded. Check your GNews plan and quota.",
          );
        }
        if (status === 400 || status === 422) {
          return failure(422, "gnews_request_failed", "GNews rejected the search query or filter parameters.");
        }
        if (status === 429) {
          return failure(429, "gnews_request_failed", "GNews rate-limited this request. Retry shortly.");
        }
        return failure(
          status >= 500 ? 502 : status,
          "gnews_request_failed",
          `GNews returned HTTP ${status}.`,
        );
      },
    },
  });

  const probe = async () => {
    const response = await transport.send({
      path: "/top-headlines",
      method: "GET",
      query: { category: "general", lang: "en", max: 1 },
    });
    const parsed = parseArticlesResponse(response.body);
    return sanitizeOutput({
      ok: true,
      totalArticles: parsed.totalArticles,
      sampleCount: parsed.articles.length,
    });
  };

  async function invoke(name: string, parameters: unknown) {
    const operation = gnewsOperations.find(entry => entry.name === name);
    if (!operation) throw failure(404, "gnews_unknown_tool", `Unknown GNews tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "gnews_invalid_arguments",
        parsed.error.issues[0]?.message ?? "Invalid GNews arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    if (name === "gnews_search_articles") {
      const query: Record<string, unknown> = {
        q: args.q,
        lang: args.lang,
        country: args.country,
        max: args.max,
        from: args.from,
        to: args.to,
        sortby: args.sortby,
        page: args.page,
      };
      if (Array.isArray(args.in) && args.in.length > 0) {
        query.in = (args.in as string[]).join(",");
      }
      if (Array.isArray(args.nullable) && args.nullable.length > 0) {
        query.nullable = (args.nullable as string[]).join(",");
      }
      const response = await transport.send({ path: "/search", method: "GET", query });
      const result = parseArticlesResponse(response.body);
      return sanitizeOutput({
        totalArticles: result.totalArticles,
        count: result.articles.length,
        articles: result.articles,
      });
    }

    if (name === "gnews_top_headlines") {
      const query: Record<string, unknown> = {
        category: args.category,
        lang: args.lang,
        country: args.country,
        max: args.max,
        q: args.q,
        from: args.from,
        to: args.to,
        page: args.page,
      };
      if (Array.isArray(args.nullable) && args.nullable.length > 0) {
        query.nullable = (args.nullable as string[]).join(",");
      }
      const response = await transport.send({ path: "/top-headlines", method: "GET", query });
      const result = parseArticlesResponse(response.body);
      return sanitizeOutput({
        totalArticles: result.totalArticles,
        count: result.articles.length,
        articles: result.articles,
      });
    }

    throw failure(404, "gnews_unknown_tool", `Unknown GNews tool: ${name}`);
  }

  return { probe, invoke };
}
