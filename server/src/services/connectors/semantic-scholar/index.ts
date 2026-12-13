import { HttpError } from "../../../errors.js";
import { redactConnectorResponseValue } from "../../../redaction.js";
import type { GovernedRestRequest } from "../rest-transport.js";
import {
  SEMANTIC_SCHOLAR_API_URL,
  SEMANTIC_SCHOLAR_RECOMMENDATIONS_URL,
  semanticScholarOperations,
} from "./catalog.js";

export {
  SEMANTIC_SCHOLAR_API_KEY_METHOD,
  SEMANTIC_SCHOLAR_API_URL,
  SEMANTIC_SCHOLAR_METHODS,
  SEMANTIC_SCHOLAR_PUBLIC_METHOD,
  SEMANTIC_SCHOLAR_RECOMMENDATIONS_URL,
  SEMANTIC_SCHOLAR_TOOLS,
  isCurrentSemanticScholarCatalogEntry,
  isSemanticScholarConnection,
  semanticScholarRisk,
} from "./catalog.js";

export type SemanticScholarRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const MAX_RATE_LIMIT_RETRIES = 4;
const MAX_RETRY_WAIT_MS = 5_000;
const PAPER_SUMMARY_FIELDS = "paperId,title,year,citationCount,influentialCitationCount,venue,url,authors,openAccessPdf,abstract";
const PAPER_DETAIL_FIELDS = "paperId,corpusId,externalIds,title,year,publicationDate,venue,citationCount,referenceCount,influentialCitationCount,isOpenAccess,openAccessPdf,fieldsOfStudy,publicationTypes,url,authors,tldr,abstract";
const EDGE_PAPER_FIELDS = "paperId,title,year,citationCount,venue,url,authors";
const AUTHOR_FIELDS = "authorId,name,affiliations,homepage,paperCount,citationCount,hIndex,url";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function extractOptionalApiKey(headers: Record<string, string>): string | undefined {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === "x-api-key");
  const raw = entry?.[1]?.trim();
  if (!raw) return undefined;
  if (/[\r\n]/.test(raw)) {
    throw failure(422, "semantic_scholar_credential_invalid", "Semantic Scholar API key contains invalid characters.");
  }
  return raw;
}

function parseRetryDelayMs(retryAfter: string | null, attempt: number): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.ceil(seconds * 1000);
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return Math.max(0, parsedDate - Date.now());
    }
  }
  return Math.min(1_500 + attempt * 1_000, MAX_RETRY_WAIT_MS);
}

export function semanticScholarClient(
  headers: Record<string, string>,
  request: SemanticScholarRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const apiKey = extractOptionalApiKey(headers);
  const sanitize = (value: unknown): unknown =>
    apiKey
      ? redactConnectorResponseValue(value, apiKey, { stripSecretFromKeys: true, redactKeys: true })
      : value;

  const deadlineError = failure(504, "semantic_scholar_deadline_exceeded", "The Semantic Scholar request timed out.");
  const outputLimitError = failure(502, "semantic_scholar_output_limit", "Semantic Scholar's response exceeded 4 MiB.");

  async function withinDeadline<T>(work: (controller: AbortController) => Promise<T>): Promise<T> {
    const remaining = deadlineAt - Date.now();
    if (signal.aborted || remaining <= 0) throw deadlineError;
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work(controller),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort(deadlineError);
            reject(deadlineError);
          }, remaining);
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      if (timer) clearTimeout(timer);
    }
  }

  async function sleepWithinDeadline(ms: number): Promise<void> {
    const remaining = deadlineAt - Date.now();
    if (signal.aborted || remaining <= ms) throw deadlineError;
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        clearTimeout(timer);
        reject(deadlineError);
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  async function readBoundedText(response: Response, bodySignal: AbortSignal): Promise<string> {
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw outputLimitError;
    }
    if (!response.body) {
      if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      const text = await response.text();
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw outputLimitError;
      return text;
    }
    const reader = response.body.getReader();
    const onAbort = () => {
      void reader.cancel().catch(() => {});
    };
    if (bodySignal.aborted) {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      throw deadlineError;
    }
    bodySignal.addEventListener("abort", onAbort, { once: true });
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) {
          await reader.cancel().catch(() => {});
          throw deadlineError;
        }
        if (done) break;
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          await reader.cancel().catch(() => {});
          throw outputLimitError;
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error instanceof HttpError) throw error;
      if (bodySignal.aborted || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      throw failure(502, "semantic_scholar_response_interrupted", "Semantic Scholar's response stream was interrupted.");
    } finally {
      bodySignal.removeEventListener("abort", onAbort);
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }

  function buildUrl(baseUrl: string, path: string, query?: Record<string, string | number | boolean | undefined>): string {
    const base = new URL(baseUrl);
    const basePrefix = base.pathname.replace(/\/$/, "");
    const target = new URL(`${basePrefix}${path.startsWith("/") ? path : `/${path}`}`, base.origin);
    if (target.origin !== base.origin || !target.pathname.startsWith(`${basePrefix}/`)) {
      throw failure(422, "semantic_scholar_invalid_endpoint", "Unexpected Semantic Scholar endpoint.");
    }
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) continue;
        if (typeof value === "boolean") {
          if (value) target.searchParams.set(key, "");
        } else {
          target.searchParams.set(key, String(value));
        }
      }
    }
    return target.toString();
  }

  async function getJson(
    baseUrl: string,
    path: string,
    query?: Record<string, string | number | boolean | undefined>,
  ): Promise<unknown> {
    const url = buildUrl(baseUrl, path, query);
    const requestHeaders: Record<string, string> = {
      Accept: "application/json",
      "User-Agent": "Paperclip",
    };
    if (apiKey) requestHeaders["x-api-key"] = apiKey;

    for (let attempt = 0; ; attempt += 1) {
      let response: Response;
      try {
        response = await withinDeadline((controller) =>
          request(url, { method: "GET", headers: requestHeaders, signal: controller.signal }),
        );
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
        throw failure(502, "semantic_scholar_request_failed", "Semantic Scholar could not be reached.");
      }

      if (response.status === 429 && attempt < MAX_RATE_LIMIT_RETRIES) {
        const delayMs = parseRetryDelayMs(response.headers.get("retry-after"), attempt);
        const remaining = deadlineAt - Date.now();
        if (delayMs <= MAX_RETRY_WAIT_MS && !signal.aborted && remaining > delayMs + 250) {
          await response.body?.cancel().catch(() => {});
          await sleepWithinDeadline(delayMs);
          continue;
        }
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        const status = [400, 401, 403, 404, 422, 429].includes(response.status) ? response.status : 502;
        throw failure(
          status,
          "semantic_scholar_request_failed",
          status === 401 || status === 403
            ? "Semantic Scholar rejected the API key. Check your x-api-key or reconnect with the public method."
            : status === 404
              ? "Semantic Scholar could not find the requested paper or author."
              : status === 429
                ? "Semantic Scholar rate limited this request. Wait briefly or configure an API key."
                : "Semantic Scholar could not complete this request.",
        );
      }

      const text = await withinDeadline((controller) => readBoundedText(response, controller.signal));
      try {
        return JSON.parse(text);
      } catch {
        throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar returned invalid JSON.");
      }
    }
  }

  async function probe() {
    const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, "/author/search", {
      query: "Vaswani",
      limit: 1,
      fields: "authorId,name",
    }));
    if (!Array.isArray(body.data)) {
      throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar did not return a valid author search payload.");
    }
    return sanitize({
      status: "ok",
      authenticated: Boolean(apiKey),
      sampleCount: body.data.length,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = semanticScholarOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "semantic_scholar_tool_not_found", "Semantic Scholar action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) {
      throw failure(422, "semantic_scholar_arguments_invalid", "Invalid Semantic Scholar action arguments.");
    }
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "semantic_scholar_search_papers": {
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, "/paper/search", {
          query: args.query as string,
          limit: (args.limit as number | undefined) ?? 10,
          offset: (args.offset as number | undefined) ?? 0,
          fields: PAPER_SUMMARY_FIELDS,
          year: args.year as string | undefined,
          fieldsOfStudy: Array.isArray(args.fieldsOfStudy) ? (args.fieldsOfStudy as string[]).join(",") : undefined,
          publicationTypes: Array.isArray(args.publicationTypes) ? (args.publicationTypes as string[]).join(",") : undefined,
          venue: Array.isArray(args.venue) ? (args.venue as string[]).join(",") : undefined,
          minCitationCount: args.minCitationCount as number | undefined,
          openAccessPdf: args.openAccessPdf === true ? true : undefined,
        }));
        if (!Array.isArray(body.data)) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar paper search did not return a paper list.");
        }
        result = {
          total: typeof body.total === "number" ? body.total : body.data.length,
          offset: typeof body.offset === "number" ? body.offset : (args.offset ?? 0),
          next: typeof body.next === "number" ? body.next : null,
          papers: body.data,
        };
        break;
      }
      case "semantic_scholar_get_paper": {
        const paperId = encodeURIComponent(args.paperId as string);
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, `/paper/${paperId}`, {
          fields: PAPER_DETAIL_FIELDS,
        }));
        if (typeof body.paperId !== "string" || !body.paperId) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar did not return a valid paper record.");
        }
        result = body;
        break;
      }
      case "semantic_scholar_get_paper_citations": {
        const paperId = encodeURIComponent(args.paperId as string);
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, `/paper/${paperId}/citations`, {
          limit: (args.limit as number | undefined) ?? 20,
          offset: (args.offset as number | undefined) ?? 0,
          fields: EDGE_PAPER_FIELDS,
        }));
        if (!Array.isArray(body.data)) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar citations endpoint did not return a list.");
        }
        result = {
          offset: typeof body.offset === "number" ? body.offset : (args.offset ?? 0),
          next: typeof body.next === "number" ? body.next : null,
          citations: body.data,
        };
        break;
      }
      case "semantic_scholar_get_paper_references": {
        const paperId = encodeURIComponent(args.paperId as string);
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, `/paper/${paperId}/references`, {
          limit: (args.limit as number | undefined) ?? 20,
          offset: (args.offset as number | undefined) ?? 0,
          fields: EDGE_PAPER_FIELDS,
        }));
        if (!Array.isArray(body.data)) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar references endpoint did not return a list.");
        }
        result = {
          offset: typeof body.offset === "number" ? body.offset : (args.offset ?? 0),
          next: typeof body.next === "number" ? body.next : null,
          references: body.data,
        };
        break;
      }
      case "semantic_scholar_recommend_papers": {
        const paperId = encodeURIComponent(args.paperId as string);
        const body = record(await getJson(SEMANTIC_SCHOLAR_RECOMMENDATIONS_URL, `/papers/forpaper/${paperId}`, {
          limit: (args.limit as number | undefined) ?? 10,
          from: (args.from as string | undefined) ?? "recent",
          fields: PAPER_SUMMARY_FIELDS,
        }));
        if (!Array.isArray(body.recommendedPapers)) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar recommendations endpoint did not return a paper list.");
        }
        result = {
          recommendedPapers: body.recommendedPapers,
        };
        break;
      }
      case "semantic_scholar_search_authors": {
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, "/author/search", {
          query: args.query as string,
          limit: (args.limit as number | undefined) ?? 10,
          offset: (args.offset as number | undefined) ?? 0,
          fields: AUTHOR_FIELDS,
        }));
        if (!Array.isArray(body.data)) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar author search did not return an author list.");
        }
        result = {
          total: typeof body.total === "number" ? body.total : body.data.length,
          offset: typeof body.offset === "number" ? body.offset : (args.offset ?? 0),
          next: typeof body.next === "number" ? body.next : null,
          authors: body.data,
        };
        break;
      }
      case "semantic_scholar_get_author": {
        const authorId = encodeURIComponent(args.authorId as string);
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, `/author/${authorId}`, {
          fields: AUTHOR_FIELDS,
        }));
        if (typeof body.authorId !== "string" || !body.authorId) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar did not return a valid author profile.");
        }
        result = body;
        break;
      }
      case "semantic_scholar_get_author_papers": {
        const authorId = encodeURIComponent(args.authorId as string);
        const body = record(await getJson(SEMANTIC_SCHOLAR_API_URL, `/author/${authorId}/papers`, {
          limit: (args.limit as number | undefined) ?? 20,
          offset: (args.offset as number | undefined) ?? 0,
          fields: PAPER_SUMMARY_FIELDS,
        }));
        if (!Array.isArray(body.data)) {
          throw failure(502, "semantic_scholar_invalid_response", "Semantic Scholar author papers endpoint did not return a paper list.");
        }
        result = {
          offset: typeof body.offset === "number" ? body.offset : (args.offset ?? 0),
          next: typeof body.next === "number" ? body.next : null,
          papers: body.data,
        };
        break;
      }
      default:
        throw failure(404, "semantic_scholar_tool_not_found", "Semantic Scholar action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
