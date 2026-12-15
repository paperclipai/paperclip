import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { LIVEBLOCKS_DEFAULT_URL, liveblocksOperations } from "./catalog.js";
export {
  LIVEBLOCKS_DEFAULT_URL,
  LIVEBLOCKS_METHOD,
  LIVEBLOCKS_TOOLS,
  isCurrentLiveblocksCatalogEntry,
  isLiveblocksConnection,
  liveblocksRisk,
} from "./catalog.js";

export type LiveblocksRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const WRITE_TRACK_HEADER = "x-paperclip-write-track-id";

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

function expectObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw failure(502, "liveblocks_invalid_response", `Liveblocks returned a malformed ${label} payload.`);
  }
  return value as Record<string, unknown>;
}

function expectObjectList(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw failure(502, "liveblocks_invalid_response", `Liveblocks returned a non-array ${label} list.`);
  }
  return value.map((item) => expectObject(item, `${label} item`));
}

function extractCommentBodyText(body: unknown): string | null {
  if (typeof body === "string") return body.slice(0, 2000);
  if (!body || typeof body !== "object") return null;
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (parts.join(" ").length >= 2000) return;
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    if (node && typeof node === "object") {
      const obj = node as Record<string, unknown>;
      if (typeof obj.text === "string") parts.push(obj.text);
      if (Array.isArray(obj.children)) walk(obj.children);
      if (Array.isArray(obj.content)) walk(obj.content);
    }
  };
  walk(body);
  const text = parts.join("").trim();
  return text ? text.slice(0, 2000) : null;
}

function projectComment(raw: unknown) {
  const c = expectObject(raw, "comment");
  return {
    id: typeof c.id === "string" ? c.id : null,
    userId: typeof c.userId === "string" ? c.userId : null,
    createdAt: typeof c.createdAt === "string" ? c.createdAt : null,
    editedAt: typeof c.editedAt === "string" ? c.editedAt : null,
    deletedAt: typeof c.deletedAt === "string" ? c.deletedAt : null,
    body: extractCommentBodyText(c.body),
  };
}

function projectRoom(raw: Record<string, unknown>) {
  if (typeof raw.id !== "string" || !raw.id.trim()) {
    throw failure(502, "liveblocks_invalid_response", "Liveblocks room payload is missing id.");
  }
  return {
    id: raw.id,
    type: typeof raw.type === "string" ? raw.type : "room",
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : null,
    lastConnectionAt: typeof raw.lastConnectionAt === "string" ? raw.lastConnectionAt : null,
    defaultAccesses: Array.isArray(raw.defaultAccesses) ? raw.defaultAccesses : [],
    metadata: record(raw.metadata),
  };
}

export function liveblocksClient(
  headers: Record<string, string>,
  request: LiveblocksRequest,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const dispatchedWrites = new Set<string>();

  const trackedRequest: LiveblocksRequest = async (url, init) => {
    const outHeaders = new Headers(init.headers);
    const writeTrackId = outHeaders.get(WRITE_TRACK_HEADER);
    if (writeTrackId) {
      outHeaders.delete(WRITE_TRACK_HEADER);
      dispatchedWrites.add(writeTrackId);
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: LIVEBLOCKS_DEFAULT_URL,
    headers,
    request: trackedRequest,
    signal,
    deadlineAt,
    maxBytes: MAX_BYTES,
    errors: {
      credentialMissing: {
        code: "liveblocks_auth_missing",
        message: "Configure a valid Liveblocks secret key before using Liveblocks tools.",
      },
      invalidEndpoint: {
        code: "liveblocks_invalid_endpoint",
        message: "Unexpected Liveblocks endpoint.",
      },
      deadlineExceeded: {
        code: "liveblocks_deadline_exceeded",
        message: "The Liveblocks request timed out.",
      },
      inputLimit: {
        code: "liveblocks_input_limit",
        message: "The Liveblocks request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "liveblocks_output_limit",
        message: "Liveblocks response exceeded 4 MiB.",
      },
      outcomeUnknown: {
        code: "liveblocks_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Liveblocks did not return a result. Inspect existing rooms before retrying to avoid duplicate writes."
            : "Liveblocks could not be reached. Retry the read request once connectivity recovers.",
        serverErrorMessage: "Liveblocks reported an upstream error after this write. Inspect existing rooms before retrying.",
        interruptedMessage: "Liveblocks response was interrupted after dispatch. Inspect existing rooms before retrying.",
        unparseableWriteMessage: "Liveblocks returned an unreadable response after the write was submitted. Inspect existing rooms before retrying.",
      },
      invalidResponse: {
        code: "liveblocks_invalid_response",
        message: "Liveblocks returned an invalid response.",
      },
      httpError: (responseStatus) => {
        if (responseStatus === 401 || responseStatus === 403) {
          return failure(responseStatus, "liveblocks_auth_failed", "Liveblocks rejected the secret key. Check your project secret key in Liveblocks settings.");
        }
        if (responseStatus === 404) {
          return failure(404, "liveblocks_not_found", "Requested Liveblocks room or resource was not found.");
        }
        if (responseStatus === 409) {
          return failure(409, "liveblocks_conflict", "Liveblocks room already exists or conflicted with current state.");
        }
        if (responseStatus === 429) {
          return failure(429, "liveblocks_rate_limited", "Liveblocks rate limit exceeded. Retry later.");
        }
        const status = [400, 422].includes(responseStatus) ? 422 : 502;
        return failure(status, "liveblocks_request_failed", `Liveblocks request failed with HTTP ${responseStatus}.`);
      },
    },
  });

  async function sendWrite(path: string, jsonBody: Record<string, unknown>): Promise<Record<string, unknown>> {
    const trackId = randomUUID();
    try {
      const res = await transport.send({
        method: "POST",
        path,
        jsonBody,
        headers: { [WRITE_TRACK_HEADER]: trackId },
      });
      const obj = record(transport.sanitize(res.body));
      if (typeof obj.id !== "string" || !obj.id.trim()) {
        throw failure(
          504,
          "liveblocks_outcome_unknown",
          "Liveblocks accepted the write but returned an unexpected payload without room id. Inspect existing rooms before retrying.",
        );
      }
      return obj;
    } catch (err) {
      if (err instanceof HttpError) {
        const code = (err.details as { code?: string } | undefined)?.code;
        if (code === "liveblocks_deadline_exceeded" && dispatchedWrites.has(trackId)) {
          throw failure(
            504,
            "liveblocks_outcome_unknown",
            "Liveblocks write timed out after dispatch. Inspect existing rooms before retrying.",
          );
        }
      }
      throw err;
    } finally {
      dispatchedWrites.delete(trackId);
    }
  }

  const schemas = new Map(liveblocksOperations.map((op) => [op.name, op.schema]));

  function validate<T>(name: string, parameters: unknown): T {
    const schema = schemas.get(name);
    if (!schema) throw failure(404, "liveblocks_unknown_tool", `Unknown Liveblocks tool: ${name}`);
    const parsed = schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(
        422,
        "liveblocks_invalid_arguments",
        parsed.error.issues.map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; "),
      );
    }
    return parsed.data as T;
  }

  return {
    async probe() {
      const res = await transport.send({ method: "GET", path: "/rooms", query: { limit: 1 } });
      const obj = expectObject(transport.sanitize(res.body), "rooms");
      const rooms = expectObjectList(obj.data, "rooms");
      return { ok: true, roomCount: rooms.length };
    },

    async invoke(name: string, parameters: unknown) {
      switch (name) {
        case "liveblocks_list_rooms": {
          const input = validate<{ limit?: number; startingAfter?: string; query?: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: "/rooms",
            query: compact({
              limit: input.limit ?? 20,
              startingAfter: input.startingAfter,
              query: input.query,
            }),
          });
          const obj = expectObject(transport.sanitize(res.body), "rooms");
          const rooms = expectObjectList(obj.data, "rooms").map(projectRoom);
          return {
            rooms,
            count: rooms.length,
            nextCursor: typeof obj.nextCursor === "string" ? obj.nextCursor : null,
          };
        }

        case "liveblocks_get_room": {
          const input = validate<{ roomId: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: `/rooms/${encodeURIComponent(input.roomId)}`,
          });
          return projectRoom(expectObject(transport.sanitize(res.body), "room"));
        }

        case "liveblocks_list_threads": {
          const input = validate<{ roomId: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: `/rooms/${encodeURIComponent(input.roomId)}/threads`,
          });
          const obj = expectObject(transport.sanitize(res.body), "threads");
          const threads = expectObjectList(obj.data, "threads").map((t) => {
            const rawComments = Array.isArray(t.comments) ? t.comments : [];
            const comments = rawComments.slice(0, 50).map(projectComment);
            return {
              id: typeof t.id === "string" ? t.id : null,
              roomId: typeof t.roomId === "string" ? t.roomId : input.roomId,
              createdAt: typeof t.createdAt === "string" ? t.createdAt : null,
              resolved: Boolean(t.resolved),
              commentsCount: rawComments.length,
              comments,
              metadata: record(t.metadata),
            };
          });
          return { roomId: input.roomId, threads, count: threads.length };
        }

        case "liveblocks_list_active_users": {
          const input = validate<{ roomId: string }>(name, parameters);
          const res = await transport.send({
            method: "GET",
            path: `/rooms/${encodeURIComponent(input.roomId)}/active_users`,
          });
          const obj = expectObject(transport.sanitize(res.body), "active users");
          const users = expectObjectList(obj.data, "active users").map((u) => ({
            id: typeof u.id === "string" ? u.id : null,
            connectionId: typeof u.connectionId === "number" ? u.connectionId : null,
            type: typeof u.type === "string" ? u.type : "user",
          }));
          return { roomId: input.roomId, users, count: users.length };
        }

        case "liveblocks_create_room": {
          const input = validate<{
            id: string;
            defaultAccesses: string[];
            metadata?: Record<string, string | string[]>;
          }>(name, parameters);
          const created = await sendWrite("/rooms", compact({
            id: input.id,
            defaultAccesses: input.defaultAccesses,
            metadata: input.metadata,
          }));
          return projectRoom(created);
        }

        case "liveblocks_update_room": {
          const input = validate<{
            roomId: string;
            defaultAccesses?: string[];
            metadata?: Record<string, string | string[]>;
          }>(name, parameters);
          const updated = await sendWrite(`/rooms/${encodeURIComponent(input.roomId)}`, compact({
            defaultAccesses: input.defaultAccesses,
            metadata: input.metadata,
          }));
          return projectRoom(updated);
        }

        default:
          throw failure(404, "liveblocks_unknown_tool", `Unknown Liveblocks tool: ${name}`);
      }
    },
  };
}
