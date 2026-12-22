import type { ToolRiskLevel } from "@paperclipai/shared";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  CROSSREF_BASE_URL,
  CROSSREF_MAX_OFFSET,
  CROSSREF_OPERATIONS_BY_NAME,
  CROSSREF_TOOLS,
  isCurrentCrossrefCatalogEntry,
} from "./catalog.js";
export { CROSSREF_TOOLS, isCurrentCrossrefCatalogEntry };

const CROSSREF_USER_AGENT = "Paperclip/1.0 (https://paperclip.ing; mailto:support@paperclip.ing)";
const CROSSREF_MAX_BODY_BYTES = 4 * 1024 * 1024;
const CROSSREF_MAX_ABSTRACT_CHARS = 1200;
const CROSSREF_MAX_429_RETRIES = 2;
const CROSSREF_MAX_RETRY_DELAY_MS = 2_000;
const DOI_PREFIX_REGEX = /^https?:\/\/(?:dx\.)?doi\.org\//i;
const DOI_PATTERN = /^10\.\d{4,9}\/\S+$/;

function connectorError(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function retryDelayMs(response: Response, attempt: number): number | null {
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      const waitMs = Math.round(seconds * 1000);
      return waitMs <= CROSSREF_MAX_RETRY_DELAY_MS ? waitMs : null;
    }
  }
  return Math.min(500 * attempt, CROSSREF_MAX_RETRY_DELAY_MS);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0 || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

type ConnectionLike = {
  transport: string;
  config?: Record<string, unknown>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function firstStringFromArray(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  for (const item of value) {
    const str = asNonEmptyString(item);
    if (str) return str;
  }
  return null;
}

function stringList(value: unknown, maxItems = 10): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    const str = asNonEmptyString(item);
    if (str) {
      out.push(str);
      if (out.length >= maxItems) break;
    }
  }
  return out;
}

function extractDateParts(value: unknown): string | null {
  const rec = asRecord(value);
  const parts = rec?.["date-parts"];
  if (!Array.isArray(parts) || !Array.isArray(parts[0])) return null;
  const nums = (parts[0] as unknown[]).filter(
    (entry): entry is number => typeof entry === "number" && Number.isInteger(entry),
  );
  if (nums.length === 0) return null;
  return nums.map((n, idx) => (idx === 0 ? String(n) : String(n).padStart(2, "0"))).join("-");
}

function extractAuthors(
  value: unknown,
  maxAuthors = 10,
): { authors: string[]; authorCount: number; authorsTruncated: boolean } {
  if (!Array.isArray(value)) {
    return { authors: [], authorCount: 0, authorsTruncated: false };
  }
  const authors: string[] = [];
  let authorCount = 0;
  for (const entry of value) {
    const rec = asRecord(entry);
    if (!rec) continue;
    const org = asNonEmptyString(rec.name);
    let label: string | null = null;
    if (org) {
      label = org;
    } else {
      const given = asNonEmptyString(rec.given);
      const family = asNonEmptyString(rec.family);
      const full = [given, family].filter(Boolean).join(" ").trim();
      if (full) label = full;
    }
    if (label) {
      authorCount += 1;
      if (authors.length < maxAuthors) {
        authors.push(label);
      }
    }
  }
  return {
    authors,
    authorCount,
    authorsTruncated: authorCount > authors.length,
  };
}

function stripAbstractXml(value: unknown): string | null {
  const raw = asNonEmptyString(value);
  if (!raw) return null;
  const cleaned = raw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  if (cleaned.length <= CROSSREF_MAX_ABSTRACT_CHARS) return cleaned;
  return `${cleaned.slice(0, CROSSREF_MAX_ABSTRACT_CHARS).trimEnd()}...`;
}

function normalizeDoi(raw: string): string {
  const stripped = raw.trim().replace(DOI_PREFIX_REGEX, "");
  if (
    !DOI_PATTERN.test(stripped) ||
    /[\u0000-\u001f\u007f\s?#]/.test(stripped) ||
    stripped.split("/").some((segment) => segment === "." || segment === ".." || segment.length === 0)
  ) {
    throw connectorError(400, "invalid_input", "DOI must be a valid Crossref DOI (e.g. 10.1038/nature14539).");
  }
  return stripped;
}

function computeNextOffset(offset: number, returned: number, totalResults: number | null): number | null {
  if (returned <= 0) return null;
  const candidate = offset + returned;
  if (candidate > CROSSREF_MAX_OFFSET) return null;
  if (totalResults !== null && candidate >= totalResults) return null;
  return candidate;
}

function normalizeWorkSummary(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  const { authors, authorCount, authorsTruncated } = extractAuthors(rec.author);
  return {
    doi: asNonEmptyString(rec.DOI),
    title: firstStringFromArray(rec.title),
    type: asNonEmptyString(rec.type),
    publisher: asNonEmptyString(rec.publisher),
    containerTitle: firstStringFromArray(rec["container-title"]),
    publishedDate:
      extractDateParts(rec.published) ??
      extractDateParts(rec["published-print"]) ??
      extractDateParts(rec["published-online"]) ??
      extractDateParts(rec.issued),
    authors,
    authorCount,
    authorsTruncated,
    citedByCount: asFiniteNumber(rec["is-referenced-by-count"]),
    url: asNonEmptyString(rec.URL),
  };
}

function normalizeWorkDetail(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  return {
    ...normalizeWorkSummary(rec),
    subtitle: firstStringFromArray(rec.subtitle),
    issn: stringList(rec.ISSN),
    isbn: stringList(rec.ISBN),
    volume: asNonEmptyString(rec.volume),
    issue: asNonEmptyString(rec.issue),
    page: asNonEmptyString(rec.page),
    referencesCount: asFiniteNumber(rec["references-count"]),
    abstract: stripAbstractXml(rec.abstract),
  };
}

function normalizeJournal(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  const counts = asRecord(rec.counts);
  return {
    title: asNonEmptyString(rec.title),
    publisher: asNonEmptyString(rec.publisher),
    issn: stringList(rec.ISSN),
    totalDois: asFiniteNumber(counts?.["total-dois"]),
    currentDois: asFiniteNumber(counts?.["current-dois"]),
    backfileDois: asFiniteNumber(counts?.["backfile-dois"]),
  };
}

function normalizeFunder(raw: unknown): Record<string, unknown> {
  const rec = asRecord(raw) ?? {};
  return {
    id: asNonEmptyString(rec.id),
    name: asNonEmptyString(rec.name),
    location: asNonEmptyString(rec.location),
    altNames: stringList(rec["alt-names"]),
    uri: asNonEmptyString(rec.uri),
  };
}

export function isCrossrefConnection(connection: ConnectionLike): boolean {
  if (connection.transport !== "rest_api") return false;
  const templateKey = asNonEmptyString(connection.config?.sourceTemplateKey);
  if (templateKey === "crossref") return true;
  const serverUrl = asNonEmptyString(connection.config?.serverUrl);
  if (!serverUrl) return false;
  try {
    return new URL(serverUrl).origin === CROSSREF_BASE_URL;
  } catch {
    return false;
  }
}

export function crossrefRisk(_name: string): ToolRiskLevel {
  return "read";
}

export function crossrefClient(
  _headers: Record<string, string>,
  request: GovernedRestRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const wireRequest: GovernedRestRequest = async (url, init) => {
    const outgoing = new Headers(init.headers);
    outgoing.delete("authorization");
    outgoing.delete("Authorization");
    outgoing.set("Accept", "application/json");
    outgoing.set("User-Agent", CROSSREF_USER_AGENT);
    let response = await request(url, { ...init, headers: outgoing });
    for (let attempt = 1; response.status === 429 && attempt <= CROSSREF_MAX_429_RETRIES; attempt += 1) {
      const delay = retryDelayMs(response, attempt);
      const remaining = deadlineAt - Date.now();
      if (delay === null || signal.aborted || remaining <= delay + 100) {
        break;
      }
      await response.body?.cancel?.().catch(() => {});
      await abortableSleep(delay, signal);
      if (signal.aborted) {
        break;
      }
      response = await request(url, { ...init, headers: outgoing });
    }
    return response;
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: "Bearer public-crossref" },
    request: wireRequest,
    baseUrl: CROSSREF_BASE_URL,
    maxBytes: CROSSREF_MAX_BODY_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": CROSSREF_USER_AGENT },
    errors: {
      credentialMissing: {
        code: "crossref_credential_missing",
        message: "Crossref connection is unavailable.",
      },
      invalidEndpoint: { code: "crossref_invalid_endpoint", message: "Unexpected Crossref endpoint." },
      deadlineExceeded: { code: "crossref_deadline_exceeded", message: "The Crossref request timed out." },
      inputLimit: { code: "crossref_input_limit", message: "The Crossref request exceeds 4 MiB." },
      outputLimit: { code: "crossref_output_limit", message: "Crossref's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "crossref_outcome_unknown",
        transportMessage: () => "Crossref did not return a result. Retry the read request if needed.",
        serverErrorMessage: "Crossref returned an unexpected server error.",
        interruptedMessage: "Crossref's response was interrupted.",
        unparseableWriteMessage: "Crossref returned an unreadable response.",
      },
      invalidResponse: { code: "crossref_invalid_response", message: "Crossref returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return connectorError(
          status,
          "crossref_request_failed",
          status === 404
            ? "Crossref could not find the requested DOI or resource."
            : status === 429
              ? "Crossref rate limited this request. Wait briefly before retrying."
              : "Crossref could not complete this request. Check the query parameters and retry.",
        );
      },
    },
  });

  async function getJson(path: string, query?: Record<string, string | number | undefined>): Promise<Record<string, unknown>> {
    const params = new URLSearchParams();
    if (query) {
      for (const [key, val] of Object.entries(query)) {
        if (val !== undefined) params.set(key, String(val));
      }
    }
    const qs = params.toString();
    const fullPath = qs ? `${path}?${qs}` : path;
    const response = await transport.send({
      method: "GET",
      path: fullPath,
    });
    const rec = asRecord(response.body);
    if (!rec) {
      throw connectorError(502, "crossref_bad_response", "Crossref returned a non-object JSON payload.");
    }
    return rec;
  }

  return {
    async probe() {
      const data = await getJson("/works", { rows: 0 });
      const message = asRecord(data.message);
      return transport.sanitize({
        ok: data.status === "ok",
        totalWorks: asFiniteNumber(message?.["total-results"]),
      });
    },

    async invoke(name: string, parameters: unknown) {
      const operation = CROSSREF_OPERATIONS_BY_NAME.get(name);
      if (!operation) {
        throw connectorError(404, "unknown_tool", `Unknown Crossref tool: ${name}`);
      }
      const parsed = operation.schema.safeParse(parameters ?? {});
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        throw connectorError(
          400,
          "invalid_input",
          issue ? `${issue.path.join(".") || "input"}: ${issue.message}` : "Invalid input parameters.",
        );
      }

      if (name === "crossref_search_works") {
        const input = parsed.data as {
          query: string;
          rows?: number;
          offset?: number;
          filter?: string;
          sort?: string;
          order?: string;
        };
        const rows = input.rows ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/works", {
          query: input.query,
          rows,
          offset: offset > 0 ? offset : undefined,
          filter: input.filter,
          sort: input.sort,
          order: input.order,
        });
        const message = asRecord(data.message);
        if (!message || !Array.isArray(message.items)) {
          throw connectorError(502, "crossref_bad_response", "Crossref works search returned no items array.");
        }
        const rawItems = message.items;
        const totalResults = asFiniteNumber(message["total-results"]);
        return transport.sanitize({
          totalResults,
          itemsReturned: rawItems.length,
          nextOffset: computeNextOffset(offset, rawItems.length, totalResults),
          works: rawItems.map(normalizeWorkSummary),
        });
      }

      if (name === "crossref_get_work") {
        const input = parsed.data as { doi: string };
        const doi = normalizeDoi(input.doi);
        const data = await getJson(`/works/${encodeURIComponent(doi)}`);
        const message = asRecord(data.message);
        if (!message) {
          throw connectorError(502, "crossref_bad_response", "Crossref work lookup returned no message payload.");
        }
        return transport.sanitize(normalizeWorkDetail(message));
      }

      if (name === "crossref_search_journals") {
        const input = parsed.data as { query?: string; rows?: number; offset?: number };
        const rows = input.rows ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/journals", {
          query: input.query,
          rows,
          offset: offset > 0 ? offset : undefined,
        });
        const message = asRecord(data.message);
        if (!message || !Array.isArray(message.items)) {
          throw connectorError(502, "crossref_bad_response", "Crossref works search returned no items array.");
        }
        const rawItems = message.items;
        const totalResults = asFiniteNumber(message["total-results"]);
        return transport.sanitize({
          totalResults,
          itemsReturned: rawItems.length,
          nextOffset: computeNextOffset(offset, rawItems.length, totalResults),
          journals: rawItems.map(normalizeJournal),
        });
      }

      if (name === "crossref_search_funders") {
        const input = parsed.data as { query?: string; rows?: number; offset?: number };
        const rows = input.rows ?? 10;
        const offset = input.offset ?? 0;
        const data = await getJson("/funders", {
          query: input.query,
          rows,
          offset: offset > 0 ? offset : undefined,
        });
        const message = asRecord(data.message);
        if (!message || !Array.isArray(message.items)) {
          throw connectorError(502, "crossref_bad_response", "Crossref works search returned no items array.");
        }
        const rawItems = message.items;
        const totalResults = asFiniteNumber(message["total-results"]);
        return transport.sanitize({
          totalResults,
          itemsReturned: rawItems.length,
          nextOffset: computeNextOffset(offset, rawItems.length, totalResults),
          funders: rawItems.map(normalizeFunder),
        });
      }

      throw connectorError(404, "unknown_tool", `Unknown Crossref tool: ${name}`);
    },
  };
}
