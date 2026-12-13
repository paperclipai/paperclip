import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  EVENTBRITE_API_URL,
  EVENTBRITE_TOOL_BY_NAME,
  eventbriteNumericId,
  parseEventbriteUtcTimestamp,
} from "./catalog.js";
export {
  EVENTBRITE_API_URL,
  EVENTBRITE_METHOD,
  EVENTBRITE_TOOLS,
  eventbriteRisk,
  isCurrentEventbriteCatalogEntry,
  isEventbriteConnection,
} from "./catalog.js";

export type EventbriteRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

function eventbriteHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return new HttpError(status, "Eventbrite rejected the connected Private Token.", {
      code: "eventbrite_auth_failed",
    });
  }
  if (status === 404) {
    return new HttpError(404, "The requested Eventbrite resource was not found.", {
      code: "eventbrite_not_found",
    });
  }
  if (status === 429) {
    return new HttpError(429, "Eventbrite rate limit exceeded. Retry after backing off.", {
      code: "eventbrite_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `Eventbrite rejected the request (HTTP ${status}).`, {
      code: "eventbrite_bad_request",
    });
  }
  return new HttpError(502, `Eventbrite returned an upstream server error (HTTP ${status}).`, {
    code: "eventbrite_upstream_error",
  });
}

function assertObject(value: unknown, context: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `Eventbrite returned an unexpected non-object payload for ${context}.`, {
      code: "eventbrite_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function assertCollection(
  value: unknown,
  key: string,
  context: string,
): { items: unknown[]; pagination: unknown } {
  const obj = assertObject(value, context);
  if (!Array.isArray(obj[key])) {
    throw new HttpError(502, `Eventbrite response for ${context} is missing array field '${key}'.`, {
      code: "eventbrite_invalid_response",
    });
  }
  return { items: obj[key] as unknown[], pagination: obj.pagination ?? null };
}

export function eventbriteClient(
  headers: Record<string, string>,
  request: EventbriteRequest,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: EVENTBRITE_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "eventbrite_credential_missing",
        message: "Eventbrite connection is missing a valid Bearer Private Token.",
      },
      invalidEndpoint: {
        code: "eventbrite_invalid_endpoint",
        message: "Eventbrite request path escaped the pinned www.eventbriteapi.com/v3 endpoint.",
      },
      deadlineExceeded: {
        code: "eventbrite_deadline_exceeded",
        message: "Eventbrite request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "eventbrite_input_limit",
        message: "Eventbrite request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "eventbrite_output_limit",
        message: "Eventbrite response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "eventbrite_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Eventbrite write outcome is unknown after a transport error. Inspect eventbrite_list_events before retrying."
            : "Eventbrite request failed due to a network transport error.",
        serverErrorMessage:
          "Eventbrite returned a 5xx response during a write. Inspect eventbrite_list_events before retrying.",
        interruptedMessage:
          "Eventbrite write was interrupted before completion. Inspect eventbrite_list_events before retrying.",
        unparseableWriteMessage:
          "Eventbrite write returned an unparseable response. Inspect eventbrite_list_events before retrying.",
      },
      invalidResponse: {
        code: "eventbrite_invalid_response",
        message: "Eventbrite returned an invalid JSON response.",
      },
      httpError: eventbriteHttpError,
    },
  });

  return {
    async probe() {
      const res = await transport.send({ path: "/users/me/", method: "GET" });
      const user = assertObject(res.body, "users/me");
      return transport.sanitize({
        ok: true,
        userId: user.id ?? null,
        name: user.name ?? null,
      });
    },
    async invoke(toolName: string, args: unknown) {
      const op = EVENTBRITE_TOOL_BY_NAME.get(toolName);
      if (!op) {
        throw new HttpError(404, `Unknown Eventbrite tool: ${toolName}`, {
          code: "eventbrite_unknown_tool",
        });
      }
      const parsed = op.schema.safeParse(args ?? {});
      if (!parsed.success) {
        throw new HttpError(400, `Invalid arguments for ${toolName}: ${parsed.error.message}`, {
          code: "eventbrite_invalid_arguments",
        });
      }
      const input = parsed.data as Record<string, unknown>;

      switch (toolName) {
        case "eventbrite_get_current_user": {
          const res = await transport.send({ path: "/users/me/", method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_current_user"));
        }
        case "eventbrite_list_organizations": {
          const res = await transport.send({ path: "/users/me/organizations/", method: "GET" });
          const { items, pagination } = assertCollection(res.body, "organizations", "list_organizations");
          return transport.sanitize({ organizations: items, count: items.length, pagination });
        }
        case "eventbrite_list_events": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.pageSize !== undefined) query.page_size = input.pageSize;
          if (input.continuation !== undefined) query.continuation = input.continuation;
          const res = await transport.send({
            path: `/organizations/${input.organizationId}/events/`,
            method: "GET",
            query,
          });
          const { items, pagination } = assertCollection(res.body, "events", "list_events");
          return transport.sanitize({ events: items, count: items.length, pagination });
        }
        case "eventbrite_get_event": {
          const res = await transport.send({ path: `/events/${input.eventId}/`, method: "GET" });
          return transport.sanitize(assertObject(res.body, "get_event"));
        }
        case "eventbrite_list_event_orders": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.continuation !== undefined) query.continuation = input.continuation;
          const res = await transport.send({
            path: `/events/${input.eventId}/orders/`,
            method: "GET",
            query,
          });
          const { items, pagination } = assertCollection(res.body, "orders", "list_event_orders");
          return transport.sanitize({ orders: items, count: items.length, pagination });
        }
        case "eventbrite_list_event_attendees": {
          const query: Record<string, unknown> = {};
          if (input.status !== undefined) query.status = input.status;
          if (input.continuation !== undefined) query.continuation = input.continuation;
          const res = await transport.send({
            path: `/events/${input.eventId}/attendees/`,
            method: "GET",
            query,
          });
          const { items, pagination } = assertCollection(res.body, "attendees", "list_event_attendees");
          return transport.sanitize({ attendees: items, count: items.length, pagination });
        }
        case "eventbrite_list_venues": {
          const query: Record<string, unknown> = {};
          if (input.continuation !== undefined) query.continuation = input.continuation;
          const res = await transport.send({
            path: `/organizations/${input.organizationId}/venues/`,
            method: "GET",
            query,
          });
          const { items, pagination } = assertCollection(res.body, "venues", "list_venues");
          return transport.sanitize({ venues: items, count: items.length, pagination });
        }
        case "eventbrite_create_event": {
          const startMs = parseEventbriteUtcTimestamp(String(input.startUtc));
          const endMs = parseEventbriteUtcTimestamp(String(input.endUtc));
          if (startMs === null || endMs === null || endMs <= startMs) {
            throw new HttpError(400, "endUtc must be strictly after startUtc.", {
              code: "eventbrite_invalid_arguments",
            });
          }
          const eventPayload: Record<string, unknown> = {
            name: { html: String(input.name) },
            start: { timezone: String(input.timezone), utc: String(input.startUtc) },
            end: { timezone: String(input.timezone), utc: String(input.endUtc) },
            currency: String(input.currency),
            online_event: input.onlineEvent ?? false,
            listed: input.listed ?? false,
          };
          if (input.summary !== undefined) eventPayload.summary = String(input.summary);
          const res = await transport.send({
            path: `/organizations/${input.organizationId}/events/`,
            method: "POST",
            jsonBody: { event: eventPayload },
          });
          const created =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!created || !eventbriteNumericId.safeParse(created.id).success) {
            throw new HttpError(
              502,
              "Eventbrite create_event succeeded without returning a valid event id; inspect eventbrite_list_events before retrying.",
              { code: "eventbrite_outcome_unknown" },
            );
          }
          return transport.sanitize(created);
        }
        case "eventbrite_publish_event": {
          const res = await transport.send({
            path: `/events/${input.eventId}/publish/`,
            method: "POST",
          });
          const published =
            res.body && typeof res.body === "object" && !Array.isArray(res.body)
              ? (res.body as Record<string, unknown>)
              : null;
          if (!published || published.published !== true) {
            throw new HttpError(
              502,
              "Eventbrite publish_event did not confirm published=true; inspect eventbrite_get_event before retrying.",
              { code: "eventbrite_outcome_unknown" },
            );
          }
          return transport.sanitize(published);
        }
        default:
          throw new HttpError(404, `Unknown Eventbrite tool: ${toolName}`, {
            code: "eventbrite_unknown_tool",
          });
      }
    },
  };
}
