import { randomUUID } from "node:crypto";
import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import {
  COURIER_API_URL,
  COURIER_TOOLS,
  courierOperations,
  courierRisk,
  isCourierConnection,
  isCurrentCourierCatalogEntry,
} from "./catalog.js";

export {
  COURIER_API_URL,
  COURIER_METHOD,
  COURIER_TOOLS,
  courierOperations,
  courierRisk,
  isCourierConnection,
  isCurrentCourierCatalogEntry,
} from "./catalog.js";

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const WRITE_ID_HEADER = "x-paperclip-courier-write-id";

function failure(status: number, code: string, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...details });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function requireIdList(value: unknown, message: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) throw failure(502, "courier_invalid_response", message);
  return value.map((item) => {
    const obj = record(item);
    if (!obj || typeof obj.id !== "string" || !obj.id.trim()) {
      throw failure(502, "courier_invalid_response", message);
    }
    return obj;
  });
}

function summarizePaging(raw: unknown): { more: boolean; cursor: string | null } {
  const obj = record(raw);
  return {
    more: Boolean(obj?.more),
    cursor: typeof obj?.cursor === "string" ? obj.cursor : null,
  };
}

function summarizeNotification(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : null,
    state: typeof raw.state === "string" ? raw.state : null,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === "string") : [],
    created: typeof raw.created === "number" ? raw.created : null,
    updated: typeof raw.updated === "number" ? raw.updated : null,
  };
}

function summarizeMessage(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    id: raw.id,
    status: typeof raw.status === "string" ? raw.status : null,
    recipient: typeof raw.recipient === "string" ? raw.recipient : null,
    notification: typeof raw.notification === "string" ? raw.notification : null,
    event: typeof raw.event === "string" ? raw.event : null,
    enqueued: typeof raw.enqueued === "number" ? raw.enqueued : null,
    sent: typeof raw.sent === "number" ? raw.sent : null,
    delivered: typeof raw.delivered === "number" ? raw.delivered : null,
    opened: typeof raw.opened === "number" ? raw.opened : null,
    clicked: typeof raw.clicked === "number" ? raw.clicked : null,
    error: typeof raw.error === "string" ? raw.error : null,
  };
}

function summarizeList(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    id: raw.id,
    name: typeof raw.name === "string" ? raw.name : null,
    created: typeof raw.created === "number" ? raw.created : null,
    updated: typeof raw.updated === "number" ? raw.updated : null,
  };
}

function redactToken(text: string, token: string): string {
  if (!token) return text;
  let out = text.split(token).join("[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
  return out;
}

export function courierClient(
  headers: Record<string, string>,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token } = extractBearerAuthorization(headers, {
    code: "courier_credential_missing",
    message: "Courier API key is missing or invalid.",
  });
  const dispatchedWrites = new Set<string>();

  const wireRequest = (url: string, init: RequestInit): Promise<Response> => {
    const outHeaders = new Headers(init.headers);
    const writeId = outHeaders.get(WRITE_ID_HEADER);
    if (writeId) {
      outHeaders.delete(WRITE_ID_HEADER);
      dispatchedWrites.add(writeId);
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const transport = createGovernedRestTransport({
    baseUrl: COURIER_API_URL,
    headers: { Authorization: `Bearer ${token}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: wireRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "courier_credential_missing",
        message: "Courier API key is missing or invalid.",
      },
      invalidEndpoint: {
        code: "courier_invalid_endpoint",
        message: "Courier request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "courier_deadline_exceeded",
        message: "Courier request timed out before completing.",
      },
      inputLimit: {
        code: "courier_input_limit",
        message: "Courier request body exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "courier_output_limit",
        message: "Courier response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "courier_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Courier write request failed after dispatch; inspect messages or profiles before retrying."
            : "Courier request failed due to a network error.",
        serverErrorMessage: "Courier returned a server error after dispatch; inspect messages or profiles before retrying.",
        interruptedMessage: "Courier write response was interrupted; inspect messages or profiles before retrying.",
        unparseableWriteMessage: "Courier returned an unparseable response for a write request.",
      },
      invalidResponse: {
        code: "courier_invalid_response",
        message: "Courier returned an invalid JSON response.",
      },
      httpError: (status) => {
        if (status === 401) return failure(401, "courier_unauthorized", "Courier rejected the API key.");
        if (status === 403) return failure(403, "courier_forbidden", "Courier denied access to this resource.");
        if (status === 404) return failure(404, "courier_not_found", "Courier resource not found.");
        if (status === 400 || status === 422) return failure(422, "courier_arguments_invalid", "Courier rejected the request arguments.");
        if (status === 429) return failure(429, "courier_rate_limited", "Courier rate limit exceeded.");
        return failure(502, "courier_request_failed", `Courier request failed (${status}).`);
      },
    },
  });

  async function requestJson(
    method: "GET" | "POST",
    path: string,
    query?: Record<string, unknown>,
    jsonBody?: Record<string, unknown>,
  ): Promise<unknown> {
    const isWrite = method !== "GET";
    const writeId = isWrite ? randomUUID() : undefined;
    try {
      const response = await transport.send({
        path,
        method,
        ...(query ? { query } : {}),
        ...(jsonBody !== undefined ? { jsonBody } : {}),
        ...(writeId ? { headers: { [WRITE_ID_HEADER]: writeId } } : {}),
      });
      return transport.sanitize(response.body);
    } catch (error) {
      if (error instanceof HttpError) {
        const details = record(error.details) ?? {};
        const code = typeof details.code === "string" ? details.code : "courier_request_failed";
        if (writeId && error.status === 504 && code === "courier_deadline_exceeded" && dispatchedWrites.has(writeId)) {
          throw failure(
            504,
            "courier_outcome_unknown",
            "Courier write request timed out after dispatch; inspect messages or profiles before retrying to avoid duplicate sends.",
          );
        }
        const safeMessage = String(transport.sanitize(redactToken(error.message, token)));
        throw failure(error.status, code, safeMessage);
      }
      const rawMessage = error instanceof Error ? error.message : String(error);
      throw failure(502, "courier_request_failed", String(transport.sanitize(redactToken(rawMessage, token))));
    }
  }

  async function probe() {
    const data = record(await requestJson("GET", "/notifications"));
    if (!data || !Array.isArray(data.results)) {
      throw failure(502, "courier_invalid_response", "Courier notifications probe returned an unexpected payload.");
    }
    return { ok: true, notificationCount: data.results.length };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = courierOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "courier_tool_not_found", `Unknown Courier tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "courier_arguments_invalid", "Invalid Courier action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "courier_list_notifications": {
        const query: Record<string, unknown> = {};
        if (args.cursor) query.cursor = args.cursor;
        const data = record(await requestJson("GET", "/notifications", query));
        if (!data || !Array.isArray(data.results)) {
          throw failure(502, "courier_invalid_response", "Courier returned an unexpected notifications payload.");
        }
        return {
          paging: summarizePaging(data.paging),
          results: requireIdList(data.results, "Courier returned an invalid notification entry.").map(summarizeNotification),
        };
      }

      case "courier_list_messages": {
        const query: Record<string, unknown> = {};
        if (args.cursor) query.cursor = args.cursor;
        if (args.recipient) query.recipient = args.recipient;
        if (args.status) query.status = args.status;
        if (args.notification) query.notification = args.notification;
        if (args.list) query.list = args.list;
        const data = record(await requestJson("GET", "/messages", query));
        if (!data || !Array.isArray(data.results)) {
          throw failure(502, "courier_invalid_response", "Courier returned an unexpected messages payload.");
        }
        return {
          paging: summarizePaging(data.paging),
          results: requireIdList(data.results, "Courier returned an invalid message entry.").map(summarizeMessage),
        };
      }

      case "courier_get_message": {
        const messageId = encodeURIComponent(args.messageId as string);
        const data = record(await requestJson("GET", `/messages/${messageId}`));
        if (!data || typeof data.id !== "string" || !data.id.trim()) {
          throw failure(502, "courier_invalid_response", "Courier returned an unexpected message payload.");
        }
        return summarizeMessage(data);
      }

      case "courier_get_profile": {
        const userId = encodeURIComponent(args.userId as string);
        const data = record(await requestJson("GET", `/profiles/${userId}`));
        if (!data || !record(data.profile)) {
          throw failure(502, "courier_invalid_response", "Courier returned an unexpected profile payload.");
        }
        return {
          userId: args.userId,
          profile: data.profile,
          preferences: record(data.preferences) ?? {},
        };
      }

      case "courier_list_lists": {
        const query: Record<string, unknown> = {};
        if (args.cursor) query.cursor = args.cursor;
        if (args.pattern) query.pattern = args.pattern;
        const data = record(await requestJson("GET", "/lists", query));
        if (!data || !Array.isArray(data.items)) {
          throw failure(502, "courier_invalid_response", "Courier returned an unexpected lists payload.");
        }
        return {
          paging: summarizePaging(data.paging),
          items: requireIdList(data.items, "Courier returned an invalid list entry.").map(summarizeList),
        };
      }

      case "courier_upsert_profile": {
        const userId = encodeURIComponent(args.userId as string);
        const profile = record(args.profile) ?? {};
        const data = record(await requestJson("POST", `/profiles/${userId}`, undefined, { profile }));
        if (!data || typeof data.status !== "string") {
          throw failure(
            502,
            "courier_outcome_unknown",
            "Courier profile update returned an unexpected 2xx payload; inspect the recipient profile before retrying.",
          );
        }
        return { userId: args.userId, status: data.status };
      }

      case "courier_send_message": {
        const message: Record<string, unknown> = { to: args.to };
        if (args.template) {
          message.template = args.template;
        } else {
          message.content = { title: args.title, body: args.body };
        }
        if (args.data) message.data = args.data;
        const data = record(await requestJson("POST", "/send", undefined, { message }));
        if (!data || typeof data.requestId !== "string" || !data.requestId.trim()) {
          throw failure(
            502,
            "courier_outcome_unknown",
            "Courier send request returned an unexpected 2xx payload without requestId; inspect message logs before retrying to avoid duplicate sends.",
          );
        }
        return { requestId: data.requestId };
      }

      default:
        throw failure(404, "courier_tool_not_found", `Unknown Courier tool: ${name}`);
    }
  }

  return { probe, invoke };
}
