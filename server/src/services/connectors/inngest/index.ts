import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  INNGEST_API_URL,
  INNGEST_TOOL_BY_NAME,
  inngestSafeId,
  parseInngestUtcTimestamp,
} from "./catalog.js";
export {
  INNGEST_API_URL,
  INNGEST_METHOD,
  INNGEST_TOOLS,
  inngestRisk,
  isCurrentInngestCatalogEntry,
  isInngestConnection,
} from "./catalog.js";

export type InngestRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Inngest ${context} returned an unexpected non-object response.`, {
      code: "inngest_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertDataArray(
  body: unknown,
  context: string,
): { items: unknown[]; metadata: unknown } {
  const obj = assertObject(body, context);
  if (!Array.isArray(obj.data)) {
    throw new HttpError(502, `Inngest ${context} returned a malformed data array.`, {
      code: "inngest_invalid_response",
    });
  }
  return { items: obj.data, metadata: obj.metadata ?? null };
}

function assertDataObject(
  body: unknown,
  context: string,
): { data: Record<string, unknown>; metadata: unknown } {
  const obj = assertObject(body, context);
  const data = assertObject(obj.data, `${context}.data`);
  return { data, metadata: obj.metadata ?? null };
}

function mapInngestError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, `Inngest rejected the Signing Key (HTTP ${status}).`, {
      code: "inngest_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "Inngest resource not found.", {
      code: "inngest_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Inngest rate limit exceeded.", {
      code: "inngest_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Inngest rejected the request (HTTP ${status}).`, {
      code: "inngest_bad_request",
    });
  }
  return new HttpError(502, `Inngest returned an upstream server error (HTTP ${status}).`, {
    code: "inngest_upstream_error",
  });
}

export function inngestClient(
  headers: Record<string, string>,
  request: InngestRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: INNGEST_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "inngest_credential_missing",
        message: "Inngest connection is missing a valid Bearer Signing Key.",
      },
      invalidEndpoint: {
        code: "inngest_invalid_endpoint",
        message: "Inngest request path escaped the pinned api.inngest.com/v1 endpoint.",
      },
      deadlineExceeded: {
        code: "inngest_deadline_exceeded",
        message: "Inngest request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "inngest_input_limit",
        message: "Inngest request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "inngest_output_limit",
        message: "Inngest response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "inngest_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Inngest write outcome is unknown after a transport error. Inspect inngest_get_run or inngest_list_cancellations before retrying."
            : "Inngest request failed due to a network transport error.",
        serverErrorMessage:
          "Inngest returned a 5xx response during a write. Inspect inngest_get_run or inngest_list_cancellations before retrying.",
        interruptedMessage:
          "Inngest write response was interrupted before completion. Inspect inngest_get_run or inngest_list_cancellations before retrying.",
        unparseableWriteMessage:
          "Inngest write returned an unparseable response. Inspect inngest_get_run or inngest_list_cancellations before retrying.",
      },
      invalidResponse: {
        code: "inngest_invalid_response",
        message: "Inngest returned an invalid JSON response.",
      },
      httpError: mapInngestError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({
        path: "/events",
        method: "GET",
        query: { limit: 1 },
      });
      const { items } = assertDataArray(res.body, "probe");
      const first =
        items[0] && typeof items[0] === "object" && !Array.isArray(items[0])
          ? (items[0] as Record<string, unknown>)
          : null;
      return transport.sanitize({
        ok: true,
        sampleCount: items.length,
        environmentId: typeof first?.environment_id === "string" ? first.environment_id : null,
      });
    },

    async invoke(toolName: string, rawArgs: unknown) {
      const op = INNGEST_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Inngest tool: ${toolName}`, {
          code: "inngest_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        throw new HttpError(
          400,
          `Invalid arguments for ${toolName}: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
          { code: "inngest_invalid_arguments" },
        );
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "inngest_list_events": {
          const query: Record<string, unknown> = {};
          if (input.name !== undefined) query.name = input.name;
          if (input.limit !== undefined) query.limit = input.limit;
          if (input.cursor !== undefined) query.cursor = input.cursor;
          if (input.receivedAfter !== undefined) query.received_after = input.receivedAfter;
          if (input.receivedBefore !== undefined) query.received_before = input.receivedBefore;
          if (input.receivedAfter !== undefined && input.receivedBefore !== undefined) {
            const afterMs = parseInngestUtcTimestamp(String(input.receivedAfter));
            const beforeMs = parseInngestUtcTimestamp(String(input.receivedBefore));
            if (afterMs === null || beforeMs === null || beforeMs <= afterMs) {
              throw new HttpError(400, "receivedBefore must be strictly after receivedAfter.", {
                code: "inngest_invalid_arguments",
              });
            }
          }
          const res = await transport.send({ path: "/events", method: "GET", query });
          const { items, metadata } = assertDataArray(res.body, "list_events");
          return transport.sanitize({ events: items, count: items.length, metadata });
        }
        case "inngest_get_event": {
          const res = await transport.send({
            path: `/events/${input.eventId}`,
            method: "GET",
          });
          const { data, metadata } = assertDataObject(res.body, "get_event");
          return transport.sanitize({ event: data, metadata });
        }
        case "inngest_list_event_runs": {
          const res = await transport.send({
            path: `/events/${input.eventId}/runs`,
            method: "GET",
          });
          const { items, metadata } = assertDataArray(res.body, "list_event_runs");
          return transport.sanitize({ runs: items, count: items.length, metadata });
        }
        case "inngest_get_run": {
          const res = await transport.send({
            path: `/runs/${input.runId}`,
            method: "GET",
          });
          const { data, metadata } = assertDataObject(res.body, "get_run");
          return transport.sanitize({ run: data, metadata });
        }
        case "inngest_list_cancellations": {
          const res = await transport.send({
            path: "/cancellations",
            method: "GET",
          });
          const { items, metadata } = assertDataArray(res.body, "list_cancellations");
          return transport.sanitize({ cancellations: items, count: items.length, metadata });
        }
        case "inngest_create_cancellation": {
          const afterMs = parseInngestUtcTimestamp(String(input.startedAfter));
          const beforeMs = parseInngestUtcTimestamp(String(input.startedBefore));
          if (afterMs === null || beforeMs === null || beforeMs <= afterMs) {
            throw new HttpError(400, "startedBefore must be strictly after startedAfter.", {
              code: "inngest_invalid_arguments",
            });
          }
          const jsonBody: Record<string, unknown> = {
            app_id: String(input.appId),
            function_id: String(input.functionId),
            started_after: String(input.startedAfter),
            started_before: String(input.startedBefore),
          };
          if (input.ifExpression !== undefined) jsonBody.if = String(input.ifExpression);
          const res = await transport.send({
            path: "/cancellations",
            method: "POST",
            jsonBody,
          });
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const record =
            obj?.data && typeof obj.data === "object" && !Array.isArray(obj.data)
              ? (obj.data as Record<string, unknown>)
              : obj;
          if (!record || !inngestSafeId.safeParse(record.id).success) {
            throw new HttpError(
              502,
              "Inngest create_cancellation succeeded without returning a valid cancellation id; inspect inngest_list_cancellations before retrying.",
              { code: "inngest_outcome_unknown" },
            );
          }
          return transport.sanitize({ cancellation: record, metadata: obj?.metadata ?? null });
        }
        case "inngest_cancel_run": {
          const res = await transport.send({
            path: `/runs/${input.runId}`,
            method: "DELETE",
          });
          if (res.status === 204) {
            return transport.sanitize({ cancelled: true, runId: input.runId });
          }
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const record =
            obj?.data && typeof obj.data === "object" && !Array.isArray(obj.data)
              ? (obj.data as Record<string, unknown>)
              : obj;
          const confirmed =
            record !== null &&
            (record.status === "Cancelled" ||
              record.cancelled === true ||
              inngestSafeId.safeParse(record.run_id ?? record.id).success);
          if (!confirmed) {
            throw new HttpError(
              502,
              "Inngest cancel_run returned an unconfirmed 2xx response; inspect inngest_get_run before retrying.",
              { code: "inngest_outcome_unknown" },
            );
          }
          return transport.sanitize({ cancelled: true, run: record, metadata: obj?.metadata ?? null });
        }
        case "inngest_delete_cancellation": {
          const res = await transport.send({
            path: `/cancellations/${input.cancellationId}`,
            method: "DELETE",
          });
          if (res.status === 204) {
            return transport.sanitize({ deleted: true, cancellationId: input.cancellationId });
          }
          const obj =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          const record =
            obj?.data && typeof obj.data === "object" && !Array.isArray(obj.data)
              ? (obj.data as Record<string, unknown>)
              : obj;
          const confirmed =
            record !== null &&
            (record.deleted === true || inngestSafeId.safeParse(record.id).success);
          if (!confirmed) {
            throw new HttpError(
              502,
              "Inngest delete_cancellation returned an unconfirmed 2xx response; inspect inngest_list_cancellations before retrying.",
              { code: "inngest_outcome_unknown" },
            );
          }
          return transport.sanitize({
            deleted: true,
            cancellation: record,
            metadata: obj?.metadata ?? null,
          });
        }
        default:
          throw new HttpError(404, `Unknown Inngest tool: ${toolName}`, {
            code: "inngest_unknown_tool",
          });
      }
    },
  };
}
