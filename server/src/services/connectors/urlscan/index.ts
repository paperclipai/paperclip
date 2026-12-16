import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { URLSCAN_DEFAULT_URL, urlscanOperations } from "./catalog.js";
export {
  URLSCAN_DEFAULT_URL,
  URLSCAN_METHOD,
  URLSCAN_TOOLS,
  isCurrentUrlscanCatalogEntry,
  isSafePublicHttpUrl,
  isUrlscanConnection,
  urlscanRisk,
} from "./catalog.js";

export type UrlscanRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WRITE_TRACK_HEADER = "x-paperclip-write-track-id";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if ((lower === "authorization" || lower === "api-key") && typeof v === "string") {
      const cleaned = v.trim().replace(/^bearer\s+/i, "").trim();
      if (cleaned) return cleaned;
    }
  }
  throw failure(401, "urlscan_auth_missing", "Configure a valid urlscan.io API key before using urlscan tools.");
}

function redactKeyInText(text: string, key: string): string {
  if (!key) return text;
  const encoded = encodeURIComponent(key);
  let out = text.split(key).join("[REDACTED]");
  if (encoded !== key) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function redactKeyInValue(value: unknown, key: string): unknown {
  if (typeof value === "string") return redactKeyInText(value, key);
  if (Array.isArray(value)) return value.map((item) => redactKeyInValue(item, key));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactKeyInValue(v, key)]),
    );
  }
  return value;
}

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(502, "urlscan_invalid_response", `urlscan.io returned a malformed ${label} payload.`);
  }
  return value as Record<string, unknown>;
}

function expectObjectList(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "urlscan_invalid_response", `urlscan.io returned a non-array ${label} list.`);
  }
  return value.map((item) => expectObject(item, `${label} item`));
}

export function urlscanClient(
  headers: Record<string, string>,
  request: UrlscanRequest,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);
  const dispatchedWrites = new Set<string>();

  const wireRequest: UrlscanRequest = async (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("authorization");
    outHeaders.set("API-Key", apiKey);
    const writeTrackId = outHeaders.get(WRITE_TRACK_HEADER);
    if (writeTrackId) {
      outHeaders.delete(WRITE_TRACK_HEADER);
      dispatchedWrites.add(writeTrackId);
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: URLSCAN_DEFAULT_URL,
    headers: { ...headers, Authorization: `Bearer ${apiKey}` },
    request: wireRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_BYTES,
    errors: {
      credentialMissing: {
        code: "urlscan_auth_missing",
        message: "Configure a valid urlscan.io API key before using urlscan tools.",
      },
      invalidEndpoint: {
        code: "urlscan_invalid_endpoint",
        message: "Unexpected urlscan.io endpoint.",
      },
      deadlineExceeded: {
        code: "urlscan_deadline_exceeded",
        message: "The urlscan.io request timed out.",
      },
      inputLimit: {
        code: "urlscan_input_limit",
        message: "The urlscan.io request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "urlscan_output_limit",
        message: "urlscan.io response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "urlscan_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "urlscan.io did not return a scan confirmation. Search recent scans before retrying to avoid duplicate submissions."
            : "urlscan.io could not be reached. Retry the read request once connectivity recovers.",
        serverErrorMessage: "urlscan.io reported an upstream error after this scan submission. Search recent scans before retrying.",
        interruptedMessage: "urlscan.io response was interrupted after dispatch. Search recent scans before retrying.",
        unparseableWriteMessage: "urlscan.io returned an unreadable response after the scan was submitted. Search recent scans before retrying.",
      },
      invalidResponse: {
        code: "urlscan_invalid_response",
        message: "urlscan.io returned an invalid response.",
      },
      httpError: (responseStatus) => {
        if (responseStatus === 401 || responseStatus === 403) {
          return failure(responseStatus, "urlscan_auth_failed", "urlscan.io rejected the API key. Check your API key in urlscan.io settings.");
        }
        if (responseStatus === 404) {
          return failure(404, "urlscan_not_found", "Requested urlscan.io scan result was not found or is still processing.");
        }
        if (responseStatus === 429) {
          return failure(429, "urlscan_rate_limited", "urlscan.io rate limit exceeded. Retry later.");
        }
        const status = [400, 422].includes(responseStatus) ? 422 : 502;
        return failure(status, "urlscan_request_failed", `urlscan.io request failed with HTTP ${responseStatus}.`);
      },
    },
  });

  const clean = (value: unknown) => transport.sanitize(redactKeyInValue(value, apiKey));

  const schemas = new Map(urlscanOperations.map((op) => [op.name, op.schema]));

  function validate<T>(name: string, parameters: unknown): T {
    const schema = schemas.get(name);
    if (!schema) throw failure(404, "urlscan_unknown_tool", `Unknown urlscan.io tool: ${name}`);
    const parsed = schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "urlscan_invalid_arguments",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "),
      );
    }
    return parsed.data as T;
  }

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/search/", query: { q: "domain:example.com", size: 1 } });
      const obj = expectObject(clean(res.body), "search");
      const items = expectObjectList(obj.results, "search results");
      return { ok: true, sampleCount: items.length };
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "urlscan_search": {
          const input = validate<{ q: string; size?: number; searchAfter?: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: "/search/",
            query: compact({
              q: input.q,
              size: input.size ?? 10,
              search_after: input.searchAfter,
            }),
          });
          const obj = expectObject(clean(res.body), "search");
          const rawResults = expectObjectList(obj.results, "search results");
          const results = rawResults.map((item) => {
            const task = record(item.task);
            const page = record(item.page);
            return {
              uuid: typeof task.uuid === "string" ? task.uuid : (typeof item._id === "string" ? item._id : null),
              url: typeof task.url === "string" ? task.url : null,
              domain: typeof task.domain === "string" ? task.domain : null,
              apexDomain: typeof task.apexDomain === "string" ? task.apexDomain : null,
              visibility: typeof task.visibility === "string" ? task.visibility : null,
              time: typeof task.time === "string" ? task.time : null,
              status: typeof page.status === "string" || typeof page.status === "number" ? page.status : null,
              country: typeof page.country === "string" ? page.country : null,
              ip: typeof page.ip === "string" ? page.ip : null,
              server: typeof page.server === "string" ? page.server : null,
              title: typeof page.title === "string" ? page.title : null,
              resultUrl: typeof item.result === "string" ? item.result : null,
            };
          });
          const hasMore = typeof obj.has_more === "boolean" ? obj.has_more : false;
          const lastSort = rawResults[rawResults.length - 1]?.sort;
          const nextSearchAfter = hasMore && Array.isArray(lastSort) && lastSort.length > 0
            ? lastSort.map((part) => String(part)).join(",")
            : null;
          return {
            total: typeof obj.total === "number" ? obj.total : results.length,
            hasMore,
            nextSearchAfter,
            count: results.length,
            results,
          };
        }

        case "urlscan_get_result": {
          const input = validate<{ uuid: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: `/result/${encodeURIComponent(input.uuid)}/`,
          });
          const obj = expectObject(clean(res.body), "scan result");
          const task = record(obj.task);
          const page = record(obj.page);
          if (typeof task.uuid !== "string" && typeof page.url !== "string" && typeof page.domain !== "string") {
            throw failure(502, "urlscan_invalid_response", "urlscan.io result payload is missing task and page metadata.");
          }
          const verdicts = record(obj.verdicts);
          const overall = record(verdicts.overall);
          const stats = record(obj.stats);
          return {
            uuid: typeof task.uuid === "string" ? task.uuid : input.uuid,
            url: typeof task.url === "string" ? task.url : (typeof page.url === "string" ? page.url : null),
            domain: typeof task.domain === "string" ? task.domain : (typeof page.domain === "string" ? page.domain : null),
            apexDomain: typeof task.apexDomain === "string" ? task.apexDomain : null,
            visibility: typeof task.visibility === "string" ? task.visibility : null,
            time: typeof task.time === "string" ? task.time : null,
            screenshotURL: typeof task.screenshotURL === "string" ? task.screenshotURL : null,
            page: {
              url: typeof page.url === "string" ? page.url : null,
              domain: typeof page.domain === "string" ? page.domain : null,
              ip: typeof page.ip === "string" ? page.ip : null,
              country: typeof page.country === "string" ? page.country : null,
              asn: typeof page.asn === "string" ? page.asn : null,
              asnname: typeof page.asnname === "string" ? page.asnname : null,
              server: typeof page.server === "string" ? page.server : null,
              status: typeof page.status === "string" || typeof page.status === "number" ? page.status : null,
              title: typeof page.title === "string" ? page.title : null,
            },
            verdict: {
              score: typeof overall.score === "number" ? overall.score : null,
              malicious: typeof overall.malicious === "boolean" ? overall.malicious : null,
              categories: Array.isArray(overall.categories) ? overall.categories : [],
              tags: Array.isArray(overall.tags) ? overall.tags : [],
            },
            stats: {
              uniqIPs: typeof stats.uniqIPs === "number" ? stats.uniqIPs : null,
              uniqCountries: typeof stats.uniqCountries === "number" ? stats.uniqCountries : null,
              securePercentage: typeof stats.securePercentage === "number" ? stats.securePercentage : null,
            },
          };
        }

        case "urlscan_submit_scan": {
          const input = validate<{ url: string; visibility?: string; tags?: string[] }>(name, parameters);
          const trackId = randomUUID();
          try {
            const res = await transport.send({
              method: "POST",
              path: "/scan/",
              jsonBody: compact({
                url: input.url,
                visibility: input.visibility ?? "unlisted",
                tags: input.tags,
              }),
              headers: { [WRITE_TRACK_HEADER]: trackId },
            });
            const body = record(clean(res.body));
            if (typeof body.uuid !== "string" || !body.uuid.trim()) {
              throw failure(
                504,
                "urlscan_outcome_unknown",
                "urlscan.io accepted the scan submission but returned an unexpected payload without uuid. Search recent scans before retrying.",
              );
            }
            return {
              uuid: body.uuid,
              url: typeof body.url === "string" ? body.url : input.url,
              visibility: typeof body.visibility === "string" ? body.visibility : (input.visibility ?? "unlisted"),
              result: typeof body.result === "string" ? body.result : null,
              api: typeof body.api === "string" ? body.api : null,
              message: typeof body.message === "string" ? body.message : null,
            };
          } catch (err) {
            if (err instanceof HttpError) {
              const code = (err.details as { code?: string } | undefined)?.code;
              if (code === "urlscan_deadline_exceeded" && dispatchedWrites.has(trackId)) {
                throw failure(
                  504,
                  "urlscan_outcome_unknown",
                  "urlscan.io scan submission timed out after dispatch. Search recent scans before retrying.",
                );
              }
            }
            throw err;
          } finally {
            dispatchedWrites.delete(trackId);
          }
        }

        default:
          throw failure(404, "urlscan_unknown_tool", `Unknown urlscan.io tool: ${name}`);
      }
    },
  };
}
