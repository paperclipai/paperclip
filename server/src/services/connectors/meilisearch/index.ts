import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { meilisearchOperations } from "./catalog.js";
export {
  MEILISEARCH_DEFAULT_URL,
  MEILISEARCH_METHOD,
  MEILISEARCH_TOOLS,
  isCurrentMeilisearchCatalogEntry,
  isMeilisearchConnection,
  meilisearchRisk,
} from "./catalog.js";

export type MeilisearchRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WIRE_POST_ID_HEADER = "x-paperclip-wire-post-id";
const WRITE_TRACK_HEADER = "x-paperclip-write-track-id";
const CLOUD_HOST_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.meilisearch\.io$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

export function resolveMeilisearchBaseUrl(rawHost: unknown): string {
  if (typeof rawHost !== "string" || !rawHost.trim()) {
    throw failure(422, "meilisearch_host_invalid", "Configure a valid Meilisearch Cloud host (*.meilisearch.io).");
  }
  const normalized = rawHost.trim().startsWith("https://") || rawHost.trim().startsWith("http://")
    ? rawHost.trim()
    : `https://${rawHost.trim()}`;
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw failure(422, "meilisearch_host_invalid", "Configure a valid Meilisearch Cloud host (*.meilisearch.io).");
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    parsed.protocol !== "https:"
    || parsed.username
    || parsed.password
    || parsed.port
    || (parsed.pathname !== "/" && parsed.pathname !== "")
    || parsed.search
    || parsed.hash
    || !CLOUD_HOST_RE.test(hostname)
  ) {
    throw failure(422, "meilisearch_host_invalid", "Meilisearch host must be an HTTPS *.meilisearch.io hostname without path or port.");
  }
  return `https://${hostname}`;
}

export function meilisearchClient(
  headers: Record<string, string>,
  request: MeilisearchRequest,
  projectHost: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const baseUrl = resolveMeilisearchBaseUrl(projectHost);
  const pendingPostBodies = new Map<string, string>();
  const dispatchedWrites = new Set<string>();

  const wireRequest: MeilisearchRequest = (url, init) => {
    const nextHeaders = new Headers(init.headers);
    const trackId = nextHeaders.get(WRITE_TRACK_HEADER);
    if (trackId) {
      nextHeaders.delete(WRITE_TRACK_HEADER);
      dispatchedWrites.add(trackId);
    }
    const postId = nextHeaders.get(WIRE_POST_ID_HEADER);
    if (postId) {
      nextHeaders.delete(WIRE_POST_ID_HEADER);
      const rawBody = pendingPostBodies.get(postId);
      if (rawBody !== undefined) {
        nextHeaders.set("Content-Type", "application/json");
        return request(url, { ...init, method: "POST", headers: nextHeaders, body: rawBody });
      }
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "meilisearch_credential_missing",
        message: "Reconnect Meilisearch to restore its API key.",
      },
      invalidEndpoint: { code: "meilisearch_invalid_endpoint", message: "Unexpected Meilisearch endpoint." },
      deadlineExceeded: { code: "meilisearch_deadline_exceeded", message: "The Meilisearch request timed out." },
      inputLimit: { code: "meilisearch_input_limit", message: "The Meilisearch request exceeds 4 MiB." },
      outputLimit: { code: "meilisearch_output_limit", message: "Meilisearch's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "meilisearch_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Meilisearch did not return a result. Inspect /tasks before retrying to avoid duplicate writes."
            : "Meilisearch could not be reached. Retry the read request once connectivity recovers.",
        serverErrorMessage: "Meilisearch reported an upstream error after this write. Inspect /tasks before retrying.",
        interruptedMessage: "Meilisearch's response was interrupted. Inspect /tasks before retrying.",
        unparseableWriteMessage: "Meilisearch returned an unreadable response after the write was submitted. Inspect /tasks before retrying.",
      },
      invalidResponse: { code: "meilisearch_invalid_response", message: "Meilisearch returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "meilisearch_request_failed",
          status === 401 || status === 403
            ? "Meilisearch denied access. Check your API key permissions and project host, then reconnect."
            : status === 404
              ? "The requested Meilisearch index or resource was not found."
              : status === 429
                ? "Meilisearch rate limited this request. Wait before retrying."
                : "Meilisearch could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function readPost(path: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rawBody = JSON.stringify(payload);
    if (Buffer.byteLength(rawBody, "utf8") > MAX_BYTES) {
      throw failure(413, "meilisearch_input_limit", "The Meilisearch request exceeds 4 MiB.");
    }
    const postId = randomUUID();
    pendingPostBodies.set(postId, rawBody);
    try {
      const response = await transport.send({
        path,
        method: "GET",
        headers: { [WIRE_POST_ID_HEADER]: postId },
      });
      const body = record(response.body);
      if (!Array.isArray(body.hits)) {
        throw failure(502, "meilisearch_invalid_response", "Meilisearch did not return a valid search hits array.");
      }
      return body;
    } finally {
      pendingPostBodies.delete(postId);
    }
  }

  async function sendWrite(path: string, jsonBody: unknown, query?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const trackId = randomUUID();
    try {
      const response = await transport.send({
        path,
        method: "POST",
        query,
        jsonBody,
        headers: { [WRITE_TRACK_HEADER]: trackId },
      });
      const body = record(response.body);
      if (typeof body.taskUid !== "number") {
        throw failure(
          502,
          "meilisearch_outcome_unknown",
          "Meilisearch did not confirm a taskUid for this write. Inspect /tasks before retrying.",
        );
      }
      return body;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504 && dispatchedWrites.has(trackId)) {
        throw failure(
          504,
          "meilisearch_outcome_unknown",
          "The Meilisearch write timed out after dispatch. Inspect /tasks before retrying to avoid duplicate writes.",
        );
      }
      throw err;
    } finally {
      dispatchedWrites.delete(trackId);
    }
  }

  async function probe() {
    const response = await transport.send({ path: "/version", method: "GET" });
    const version = record(response.body);
    if (typeof version.pkgVersion !== "string" || !version.pkgVersion) {
      throw failure(502, "meilisearch_invalid_response", "Meilisearch did not return valid version metadata.");
    }
    return sanitize(pick(version, ["pkgVersion", "commitSha", "commitDate"]));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = meilisearchOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "meilisearch_tool_not_found", "Meilisearch action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "meilisearch_arguments_invalid", "Invalid Meilisearch action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "meilisearch_get_version":
        return probe();
      case "meilisearch_list_indexes": {
        const query = compact({ offset: args.offset, limit: args.limit });
        const response = await transport.send({ path: "/indexes", method: "GET", query });
        const body = record(response.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "meilisearch_invalid_response", "Meilisearch did not return a valid indexes list.");
        }
        const results = body.results.map((item) => {
          const obj = record(item);
          if (typeof obj.uid !== "string" || !obj.uid) {
            throw failure(502, "meilisearch_invalid_response", "Meilisearch returned an index entry without a uid.");
          }
          return pick(obj, ["uid", "primaryKey", "createdAt", "updatedAt"]);
        });
        result = { offset: body.offset, limit: body.limit, total: body.total, results };
        break;
      }
      case "meilisearch_get_index_stats": {
        const response = await transport.send({
          path: `/indexes/${encodeURIComponent(String(args.indexUid))}/stats`,
          method: "GET",
        });
        const body = record(response.body);
        if (typeof body.numberOfDocuments !== "number") {
          throw failure(502, "meilisearch_invalid_response", "Meilisearch did not return valid index statistics.");
        }
        result = pick(body, ["numberOfDocuments", "isIndexing", "fieldDistribution", "indexSize", "usedIndexSize"]);
        break;
      }
      case "meilisearch_list_documents": {
        const query = compact({
          offset: args.offset,
          limit: args.limit,
          fields: Array.isArray(args.fields) ? args.fields.join(",") : undefined,
        });
        const response = await transport.send({
          path: `/indexes/${encodeURIComponent(String(args.indexUid))}/documents`,
          method: "GET",
          query,
        });
        const body = record(response.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "meilisearch_invalid_response", "Meilisearch did not return a valid documents list.");
        }
        result = { offset: body.offset, limit: body.limit, total: body.total, results: body.results };
        break;
      }
      case "meilisearch_search": {
        const payload = compact({
          q: args.q,
          limit: args.limit,
          offset: args.offset,
          filter: args.filter,
          sort: args.sort,
          attributesToRetrieve: args.attributesToRetrieve,
        });
        const body = await readPost(`/indexes/${encodeURIComponent(String(args.indexUid))}/search`, payload);
        result = pick(body, ["hits", "query", "processingTimeMs", "limit", "offset", "estimatedTotalHits"]);
        break;
      }
      case "meilisearch_list_tasks": {
        const query = compact({
          limit: args.limit,
          from: args.from,
          indexUids: Array.isArray(args.indexUids) ? args.indexUids.join(",") : undefined,
          statuses: Array.isArray(args.statuses) ? args.statuses.join(",") : undefined,
        });
        const response = await transport.send({ path: "/tasks", method: "GET", query });
        const body = record(response.body);
        if (!Array.isArray(body.results)) {
          throw failure(502, "meilisearch_invalid_response", "Meilisearch did not return a valid tasks list.");
        }
        const results = body.results.map((item) => {
          const obj = record(item);
          if (typeof obj.uid !== "number") {
            throw failure(502, "meilisearch_invalid_response", "Meilisearch returned a task entry without a numeric uid.");
          }
          return pick(obj, ["uid", "indexUid", "status", "type", "duration", "enqueuedAt", "startedAt", "finishedAt", "error"]);
        });
        result = { total: body.total, limit: body.limit, from: body.from, next: body.next, results };
        break;
      }
      case "meilisearch_create_index": {
        const payload = compact({ uid: args.uid, primaryKey: args.primaryKey });
        const task = await sendWrite("/indexes", payload);
        result = pick(task, ["taskUid", "indexUid", "status", "type", "enqueuedAt"]);
        break;
      }
      case "meilisearch_add_documents": {
        const query = compact({ primaryKey: args.primaryKey });
        const task = await sendWrite(
          `/indexes/${encodeURIComponent(String(args.indexUid))}/documents`,
          args.documents,
          query,
        );
        result = pick(task, ["taskUid", "indexUid", "status", "type", "enqueuedAt"]);
        break;
      }
      default:
        throw failure(404, "meilisearch_tool_not_found", "Meilisearch action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
