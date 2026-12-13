import { HttpError } from "../../../errors.js";
import { redactConnectorResponseValue } from "../../../redaction.js";
import type { GovernedRestRequest } from "../rest-transport.js";
import { ZEP_API_URL, zepOperations } from "./catalog.js";
export {
  ZEP_API_URL,
  ZEP_METHOD,
  ZEP_TOOLS,
  zepRisk,
  isCurrentZepCatalogEntry,
  isZepConnection,
} from "./catalog.js";

export type ZepRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const API_KEY_HEADER_RE = /^Api-Key ([^\r\n\s][^\r\n]*)$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const userFields = [
  "uuid",
  "user_id",
  "email",
  "first_name",
  "last_name",
  "metadata",
  "project_uuid",
  "graph_uuid",
  "created_at",
  "updated_at",
];
const graphFields = ["uuid", "graph_id", "name", "description", "project_uuid", "created_at", "updated_at"];
const threadFields = ["uuid", "thread_id", "user_id", "project_uuid", "created_at", "updated_at"];
const edgeFields = ["uuid", "name", "fact", "source_node_uuid", "target_node_uuid", "score", "valid_at", "invalid_at", "created_at", "episodes"];
const nodeFields = ["uuid", "name", "summary", "labels", "score", "created_at"];
const episodeFields = ["uuid", "content", "source", "source_description", "score", "created_at"];

function extractZepApiKey(headers: Record<string, string>): { authorization: string; rawKey: string } {
  const authorization = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  const match = authorization ? API_KEY_HEADER_RE.exec(authorization) : null;
  if (!authorization || !match || !match[1]?.trim()) {
    throw failure(422, "zep_credential_missing", "Reconnect Zep with a valid Zep Cloud API key.");
  }
  return { authorization, rawKey: match[1].trim() };
}

export function zepClient(
  headers: Record<string, string>,
  request: ZepRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const { authorization, rawKey } = extractZepApiKey(headers);
  const base = new URL(ZEP_API_URL);
  const basePrefix = base.pathname.replace(/\/$/, "");

  const sanitize = (value: unknown): unknown => {
    const pass1 = redactConnectorResponseValue(value, rawKey, { stripSecretFromKeys: true, redactKeys: true });
    return redactConnectorResponseValue(pass1, authorization, { stripSecretFromKeys: true, redactKeys: true });
  };

  const deadlineError = failure(504, "zep_deadline_exceeded", "The Zep request timed out.");
  const outputLimitError = failure(502, "zep_output_limit", "Zep's response exceeded 4 MiB.");

  async function withinDeadline<T>(work: () => Promise<T>): Promise<T> {
    const remaining = deadlineAt - Date.now();
    if (signal.aborted || remaining <= 0) throw deadlineError;
    let abort!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
          return work();
        }),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(deadlineError);
          signal.addEventListener("abort", abort, { once: true });
          timer = setTimeout(abort, remaining);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    }
  }

  async function readBoundedText(response: Response, isWrite: boolean): Promise<string> {
    const contentLength = Number(response.headers.get("content-length") ?? "0");
    if (Number.isFinite(contentLength) && contentLength > MAX_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw isWrite
        ? failure(502, "zep_outcome_unknown", "Zep's write response exceeded 4 MiB. Inspect graph state before retrying.")
        : outputLimitError;
    }
    if (!response.body) {
      let text: string;
      try {
        text = await withinDeadline(() => response.text());
      } catch (err) {
        if (isWrite) {
          throw failure(502, "zep_outcome_unknown", "Zep's write response timed out or was interrupted. Inspect graph state before retrying.");
        }
        throw err;
      }
      if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
        throw isWrite
          ? failure(502, "zep_outcome_unknown", "Zep's write response exceeded 4 MiB. Inspect graph state before retrying.")
          : outputLimitError;
      }
      return text;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let completed = false;
    try {
      while (true) {
        const { done, value } = await withinDeadline(() => reader.read());
        if (done) {
          completed = true;
          break;
        }
        if (!value) continue;
        total += value.byteLength;
        if (total > MAX_BYTES) {
          throw isWrite
            ? failure(502, "zep_outcome_unknown", "Zep's write response exceeded 4 MiB. Inspect graph state before retrying.")
            : outputLimitError;
        }
        chunks.push(value);
      }
    } catch (err) {
      if (isWrite) {
        if (err instanceof HttpError && (err.details as { code?: string } | undefined)?.code === "zep_outcome_unknown") {
          throw err;
        }
        throw failure(502, "zep_outcome_unknown", "Zep's response was interrupted or timed out after the write. Inspect graph state before retrying.");
      }
      if (err instanceof HttpError) throw err;
      throw failure(502, "zep_request_failed", "Zep's response was interrupted.");
    } finally {
      if (!completed) {
        await reader.cancel().catch(() => {});
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  }

  async function send(opts: {
    path: string;
    method: "GET" | "POST";
    isWrite: boolean;
    query?: Record<string, unknown>;
    jsonBody?: unknown;
  }): Promise<unknown> {
    const url = new URL(`${basePrefix}${opts.path}`, base.origin);
    if (url.origin !== base.origin || !url.pathname.startsWith(`${basePrefix}/`)) {
      throw failure(400, "zep_invalid_endpoint", "Unexpected Zep endpoint.");
    }
    if (opts.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined && v !== null) url.searchParams.set(k, String(v));
      }
    }

    let bodyStr: string | undefined;
    const reqHeaders: Record<string, string> = {
      Authorization: authorization,
      Accept: "application/json",
      "User-Agent": "Paperclip",
    };
    if (opts.jsonBody !== undefined) {
      bodyStr = JSON.stringify(opts.jsonBody);
      if (Buffer.byteLength(bodyStr, "utf8") > MAX_BYTES) {
        throw failure(413, "zep_input_limit", "The Zep request exceeds 4 MiB.");
      }
      reqHeaders["Content-Type"] = "application/json";
    }

    // Pre-dispatch deadline check: nothing has been sent yet.
    if (signal.aborted || deadlineAt - Date.now() <= 0) {
      throw deadlineError;
    }

    let response: Response;
    try {
      response = await withinDeadline(() =>
        request(url.toString(), {
          method: opts.method,
          headers: reqHeaders,
          body: bodyStr,
          signal,
        }),
      );
    } catch (err) {
      if (opts.isWrite) {
        throw failure(502, "zep_outcome_unknown", "Zep did not return a result. Inspect graph state before retrying.");
      }
      if (err instanceof HttpError) throw err;
      throw failure(502, "zep_request_failed", "Failed to reach Zep API.");
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      if (opts.isWrite && response.status >= 500) {
        throw failure(502, "zep_outcome_unknown", "Zep reported a server error after this write. Inspect state before retrying.");
      }
      const status = [400, 401, 403, 404, 409, 422, 429].includes(response.status) ? response.status : 502;
      throw failure(
        status,
        "zep_request_failed",
        status === 401 || status === 403
          ? "Zep denied access. Verify your Zep Cloud API key and reconnect."
          : status === 429
            ? "Zep rate limited this request. Wait before retrying."
            : status === 404
              ? "Requested Zep user or graph was not found."
              : "Zep could not complete this operation. Check the arguments and retry.",
      );
    }

    const text = await readBoundedText(response, opts.isWrite);
    if (!text.trim()) return {};
    try {
      return JSON.parse(text);
    } catch {
      throw opts.isWrite
        ? failure(502, "zep_outcome_unknown", "Zep returned an unreadable response after the write was submitted.")
        : failure(502, "zep_invalid_response", "Zep returned invalid JSON.");
    }
  }

  async function probe() {
    const raw = record(await send({ path: "/users-ordered", method: "GET", isWrite: false, query: { pageSize: 1 } }));
    if (!Array.isArray(raw.users)) {
      throw failure(502, "zep_invalid_response", "Zep did not return a valid users list.");
    }
    return sanitize({
      totalUsers: typeof raw.total_count === "number" ? raw.total_count : raw.users.length,
      sampleUsers: raw.users.slice(0, 1).map((u) => pick(u, userFields)),
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = zepOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "zep_tool_not_found", "Zep action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) throw failure(422, "zep_arguments_invalid", "Invalid Zep action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "zep_list_users": {
        const raw = record(
          await send({
            path: "/users-ordered",
            method: "GET",
            isWrite: false,
            query: { pageNumber: args.pageNumber ?? 1, pageSize: args.pageSize ?? 20 },
          }),
        );
        if (!Array.isArray(raw.users)) {
          throw failure(502, "zep_invalid_response", "Zep returned a non-array users payload.");
        }
        result = {
          users: raw.users.map((u) => pick(u, userFields)),
          totalCount: typeof raw.total_count === "number" ? raw.total_count : raw.users.length,
          rowCount: typeof raw.row_count === "number" ? raw.row_count : raw.users.length,
        };
        break;
      }
      case "zep_get_user": {
        const userId = String(args.userId);
        const raw = record(
          await send({
            path: `/users/${encodeURIComponent(userId)}`,
            method: "GET",
            isWrite: false,
          }),
        );
        if (typeof raw.user_id !== "string" && typeof raw.uuid !== "string") {
          throw failure(502, "zep_invalid_response", "Zep did not return a valid user object.");
        }
        result = pick(raw, userFields);
        break;
      }
      case "zep_list_graphs": {
        const raw = record(
          await send({
            path: "/graph/list-all",
            method: "GET",
            isWrite: false,
            query: { pageNumber: args.pageNumber ?? 1, pageSize: args.pageSize ?? 20 },
          }),
        );
        if (!Array.isArray(raw.graphs)) {
          throw failure(502, "zep_invalid_response", "Zep returned a non-array graphs payload.");
        }
        result = {
          graphs: raw.graphs.map((g) => pick(g, graphFields)),
          totalCount: typeof raw.total_count === "number" ? raw.total_count : raw.graphs.length,
          rowCount: typeof raw.row_count === "number" ? raw.row_count : raw.graphs.length,
        };
        break;
      }
      case "zep_list_threads": {
        const raw = record(
          await send({
            path: "/threads",
            method: "GET",
            isWrite: false,
            query: { pageNumber: args.pageNumber ?? 1, pageSize: args.pageSize ?? 20 },
          }),
        );
        if (!Array.isArray(raw.threads)) {
          throw failure(502, "zep_invalid_response", "Zep returned a non-array threads payload.");
        }
        result = {
          threads: raw.threads.map((t) => pick(t, threadFields)),
          totalCount: typeof raw.total_count === "number" ? raw.total_count : raw.threads.length,
          responseCount: typeof raw.response_count === "number" ? raw.response_count : raw.threads.length,
        };
        break;
      }
      case "zep_search_graph": {
        const body: Record<string, unknown> = {
          query: args.query,
          limit: args.limit ?? 10,
        };
        if (typeof args.userId === "string") body.user_id = args.userId;
        if (typeof args.graphId === "string") body.graph_id = args.graphId;
        if (typeof args.scope === "string") body.scope = args.scope;
        // POST /graph/search is strictly read-only in Zep API v2.
        const raw = record(
          await send({
            path: "/graph/search",
            method: "POST",
            isWrite: false,
            jsonBody: body,
          }),
        );
        if (
          (raw.edges !== undefined && !Array.isArray(raw.edges)) ||
          (raw.nodes !== undefined && !Array.isArray(raw.nodes)) ||
          (raw.episodes !== undefined && !Array.isArray(raw.episodes))
        ) {
          throw failure(502, "zep_invalid_response", "Zep returned malformed graph search results.");
        }
        result = {
          edges: Array.isArray(raw.edges) ? raw.edges.map((e) => pick(e, edgeFields)) : [],
          nodes: Array.isArray(raw.nodes) ? raw.nodes.map((n) => pick(n, nodeFields)) : [],
          episodes: Array.isArray(raw.episodes) ? raw.episodes.map((ep) => pick(ep, episodeFields)) : [],
        };
        break;
      }
      case "zep_add_graph_data": {
        const body: Record<string, unknown> = {
          data: args.data,
          type: args.type,
        };
        if (typeof args.userId === "string") body.user_id = args.userId;
        if (typeof args.graphId === "string") body.graph_id = args.graphId;
        const raw = record(
          await send({
            path: "/graph",
            method: "POST",
            isWrite: true,
            jsonBody: body,
          }),
        );
        result = pick(raw, episodeFields);
        break;
      }
      default:
        throw failure(404, "zep_tool_not_found", "Zep action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
