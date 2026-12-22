import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  NTFY_API_URL,
  NTFY_METHOD,
  NTFY_TOOLS,
  isCurrentNtfyCatalogEntry,
  isNtfyConnection,
  ntfyOperations,
  ntfyRisk,
} from "./catalog.js";

export {
  NTFY_API_URL,
  NTFY_METHOD,
  NTFY_TOOLS,
  isCurrentNtfyCatalogEntry,
  isNtfyConnection,
  ntfyOperations,
  ntfyRisk,
} from "./catalog.js";

export type NtfyRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_POLL_LIMIT = 20;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function summarizeMessage(row: Record<string, unknown>) {
  return {
    id: typeof row.id === "string" ? row.id : null,
    time: typeof row.time === "number" ? row.time : null,
    expires: typeof row.expires === "number" ? row.expires : null,
    event: typeof row.event === "string" ? row.event : null,
    topic: typeof row.topic === "string" ? row.topic : null,
    title: typeof row.title === "string" ? row.title : null,
    message: typeof row.message === "string" ? row.message : null,
    priority: typeof row.priority === "number" ? row.priority : null,
    tags: Array.isArray(row.tags) ? row.tags.filter((tag): tag is string => typeof tag === "string") : [],
    click: typeof row.click === "string" ? row.click : null,
  };
}

export function ntfyClient(
  _headers: Record<string, string>,
  request: NtfyRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  let dispatchedWrites = 0;

  const stripAuthRequest: NtfyRequest = (url, init) => {
    const outHeaders = new Headers(init.headers);
    outHeaders.delete("Authorization");
    if (init.method && init.method !== "GET") {
      dispatchedWrites += 1;
    }
    return request(url, { ...init, headers: outHeaders });
  };

  const ndjsonRequest: NtfyRequest = async (url, init) => {
    const response = await stripAuthRequest(url, init);
    if (!response.ok || response.status === 204 || !response.body) {
      return response;
    }
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let length = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        length += part.value.byteLength;
        if (length > MAX_RESPONSE_BYTES) {
          void reader.cancel().catch(() => {});
          return new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(MAX_RESPONSE_BYTES + 64));
                controller.close();
              },
            }),
            { status: response.status, headers: response.headers },
          );
        }
        chunks.push(part.value);
      }
    } finally {
      void reader.cancel().catch(() => {});
    }

    const raw = Buffer.concat(chunks).toString("utf8").trim();
    if (!raw) {
      return new Response(JSON.stringify({ messages: [] }), {
        status: response.status,
        headers: { "content-type": "application/json" },
      });
    }
    const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
    const messages: unknown[] = [];
    for (const line of lines) {
      try {
        messages.push(JSON.parse(line));
      } catch {
        return new Response("not-json", {
          status: response.status,
          headers: { "content-type": "application/json" },
        });
      }
    }
    return new Response(JSON.stringify({ messages }), {
      status: response.status,
      headers: { "content-type": "application/json" },
    });
  };

  const sharedErrors = {
    credentialMissing: {
      code: "ntfy_credential_missing",
      message: "ntfy client configuration is invalid.",
    },
    invalidEndpoint: {
      code: "ntfy_invalid_endpoint",
      message: "ntfy request URL is outside the allowed API origin.",
    },
    deadlineExceeded: {
      code: "ntfy_deadline_exceeded",
      message: "ntfy request timed out before completing.",
    },
    inputLimit: {
      code: "ntfy_input_limit",
      message: "ntfy request exceeds the maximum allowed size.",
    },
    outputLimit: {
      code: "ntfy_output_limit",
      message: "ntfy response exceeds the 4 MiB output limit.",
    },
    outcomeUnknown: {
      code: "ntfy_outcome_unknown",
      transportMessage: (isWrite: boolean) =>
        isWrite
          ? "ntfy publish request failed with an unknown outcome; poll the topic before retrying."
          : "ntfy request failed due to a network error.",
      serverErrorMessage: "ntfy returned a server error with an unknown publish outcome.",
      interruptedMessage: "ntfy response was interrupted before completion.",
      unparseableWriteMessage: "ntfy publish returned an unparseable response; poll the topic before retrying.",
    },
    invalidResponse: {
      code: "ntfy_invalid_response",
      message: "ntfy returned an invalid JSON response.",
    },
    httpError: (status: number) => {
      if (status === 401) return failure(401, "ntfy_unauthorized", "ntfy rejected authorization for this topic.");
      if (status === 403) return failure(403, "ntfy_forbidden", "ntfy denied access to this topic.");
      if (status === 404) return failure(404, "ntfy_not_found", "ntfy resource was not found.");
      if (status === 400 || status === 422) return failure(422, "ntfy_arguments_invalid", "ntfy rejected the request parameters.");
      if (status === 429) return failure(429, "ntfy_rate_limited", "ntfy rate limit exceeded.");
      return failure(502, "ntfy_request_failed", `ntfy request failed (${status}).`);
    },
  };

  const transport = createGovernedRestTransport({
    baseUrl: NTFY_API_URL,
    headers: { Authorization: "Bearer ntfy-public" },
    maxBytes: MAX_RESPONSE_BYTES,
    request: stripAuthRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  const pollTransport = createGovernedRestTransport({
    baseUrl: NTFY_API_URL,
    headers: { Authorization: "Bearer ntfy-public" },
    maxBytes: MAX_RESPONSE_BYTES,
    request: ndjsonRequest,
    signal,
    deadlineAt,
    errors: sharedErrors,
  });

  async function probe() {
    const response = await transport.send({ path: "/v1/health", method: "GET" });
    const data = record(response.body);
    if (!data || data.healthy !== true) {
      throw failure(502, "ntfy_invalid_response", "ntfy health probe returned an unexpected payload.");
    }
    return {
      ok: true,
      healthy: true,
      role: typeof data.role === "string" ? data.role : null,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = ntfyOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "ntfy_tool_not_found", `Unknown ntfy tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "ntfy_arguments_invalid", "Invalid ntfy action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "ntfy_check_health": {
        const response = await transport.send({ path: "/v1/health", method: "GET" });
        const data = record(response.body);
        if (!data || typeof data.healthy !== "boolean") {
          throw failure(502, "ntfy_invalid_response", "ntfy health check returned an unexpected payload.");
        }
        return {
          healthy: data.healthy,
          role: typeof data.role === "string" ? data.role : null,
        };
      }

      case "ntfy_poll_messages": {
        const topic = args.topic as string;
        const since = typeof args.since === "string" ? args.since : "all";
        const limit = typeof args.limit === "number" ? args.limit : DEFAULT_POLL_LIMIT;
        const offset = typeof args.offset === "number" ? args.offset : 0;
        const query: Record<string, unknown> = { poll: "1", since };
        if (typeof args.title === "string") query.title = args.title;
        if (typeof args.tags === "string") query.tags = args.tags;
        if (typeof args.priority === "string") query.priority = args.priority;

        const response = await pollTransport.send({
          path: `/${encodeURIComponent(topic)}/json`,
          method: "GET",
          query,
        });
        const data = record(response.body);
        if (!data || !Array.isArray(data.messages)) {
          throw failure(502, "ntfy_invalid_response", "ntfy poll returned an unexpected payload.");
        }
        const validated: Record<string, unknown>[] = [];
        for (const item of data.messages) {
          const obj = record(item);
          if (!obj || typeof obj.id !== "string" || typeof obj.event !== "string") {
            throw failure(502, "ntfy_invalid_response", "ntfy poll returned a malformed message entry.");
          }
          if (obj.event === "message") {
            validated.push(obj);
          }
        }
        const sliced = validated.slice(offset, offset + limit);
        const hasMore = offset + sliced.length < validated.length;
        return {
          topic,
          since,
          totalCount: validated.length,
          hasMore,
          nextOffset: hasMore ? offset + sliced.length : null,
          messages: sliced.map(summarizeMessage),
        };
      }

      case "ntfy_publish_message": {
        const writesBefore = dispatchedWrites;
        const body: Record<string, unknown> = {
          topic: args.topic,
          message: args.message,
        };
        if (typeof args.title === "string") body.title = args.title;
        if (typeof args.priority === "number") body.priority = args.priority;
        if (Array.isArray(args.tags) && args.tags.length > 0) body.tags = args.tags;
        if (typeof args.click === "string") body.click = args.click;
        if (typeof args.delay === "string") body.delay = args.delay;
        if (typeof args.markdown === "boolean") body.markdown = args.markdown;

        let response;
        try {
          response = await transport.send({
            path: "/",
            method: "POST",
            jsonBody: body,
          });
        } catch (error) {
          if (
            error instanceof HttpError &&
            error.status === 504 &&
            dispatchedWrites > writesBefore
          ) {
            throw failure(
              504,
              "ntfy_outcome_unknown",
              "ntfy publish timed out after dispatch; poll the topic before retrying.",
            );
          }
          throw error;
        }
        const data = record(response.body);
        if (!data || typeof data.id !== "string" || typeof data.topic !== "string") {
          throw failure(
            502,
            "ntfy_outcome_unknown",
            "ntfy publish returned an unexpected response; poll the topic before retrying.",
          );
        }
        return summarizeMessage(data);
      }

      default:
        throw failure(404, "ntfy_tool_not_found", `Unknown ntfy tool: ${name}`);
    }
  }

  return { probe, invoke };
}
