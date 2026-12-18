import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import {
  SAVVYCAL_API_URL,
  SAVVYCAL_METHOD,
  SAVVYCAL_TOOLS,
  isCurrentSavvyCalCatalogEntry,
  isSavvyCalConnection,
  savvyCalOperations,
  savvyCalRisk,
} from "./catalog.js";

export {
  SAVVYCAL_API_URL,
  SAVVYCAL_METHOD,
  SAVVYCAL_TOOLS,
  isCurrentSavvyCalCatalogEntry,
  isSavvyCalConnection,
  savvyCalOperations,
  savvyCalRisk,
} from "./catalog.js";

export type SavvyCalRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_LIMIT = 20;

function failure(status: number, code: string, message: string): HttpError {
  return new HttpError(status, message, { code });
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function redactKey(text: string, apiKey: string): string {
  if (!apiKey) return text;
  const encoded = encodeURIComponent(apiKey);
  let out = text.split(apiKey).join("[REDACTED]");
  if (encoded !== apiKey) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function redactValue(value: unknown, apiKey: string): unknown {
  if (typeof value === "string") return redactKey(value, apiKey);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, apiKey));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      Object.defineProperty(out, redactKey(k, apiKey), {
        value: redactValue(v, apiKey),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function summarizeLink(row: Record<string, unknown>) {
  if (typeof row.id !== "string" || row.id.length === 0) {
    throw failure(502, "savvycal_invalid_response", "SavvyCal returned a scheduling link without an ID.");
  }
  const scope = record(row.scope);
  return {
    id: row.id,
    name: typeof row.name === "string" ? row.name : null,
    slug: typeof row.slug === "string" ? row.slug : null,
    state: typeof row.state === "string" ? row.state : null,
    defaultDuration: typeof row.default_duration === "number" ? row.default_duration : null,
    durations: Array.isArray(row.durations) ? row.durations.filter((d): d is number => typeof d === "number") : [],
    increment: typeof row.increment === "number" ? row.increment : null,
    scopeId: typeof scope?.id === "string" ? scope.id : null,
    scopeName: typeof scope?.name === "string" ? scope.name : null,
    scopeSlug: typeof scope?.slug === "string" ? scope.slug : null,
  };
}

function summarizeEvent(row: Record<string, unknown>, isWrite = false) {
  if (typeof row.id !== "string" || row.id.length === 0) {
    throw failure(
      502,
      isWrite ? "savvycal_outcome_unknown" : "savvycal_invalid_response",
      isWrite
        ? "SavvyCal create event returned an unexpected response; list events before retrying."
        : "SavvyCal returned an event without an ID.",
    );
  }
  const attendees = Array.isArray(row.attendees) ? row.attendees : [];
  return {
    id: row.id,
    summary: typeof row.summary === "string" ? row.summary : null,
    state: typeof row.state === "string" ? row.state : null,
    startAt: typeof row.start_at === "string" ? row.start_at : null,
    endAt: typeof row.end_at === "string" ? row.end_at : null,
    timeZone: typeof row.time_zone === "string" ? row.time_zone : null,
    location: typeof row.location === "string" ? row.location : null,
    linkId: typeof row.link_id === "string" ? row.link_id : null,
    attendeeCount: attendees.length,
  };
}

export function savvyCalClient(
  headers: Record<string, string>,
  request: SavvyCalRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const { token: apiKey } = extractBearerAuthorization(headers, {
    code: "savvycal_credential_missing",
    message: "SavvyCal Personal Access Token is missing or invalid.",
  });

  let dispatchedWrites = 0;

  const trackedRequest: SavvyCalRequest = (url, init) => {
    if (init.method && init.method !== "GET") {
      dispatchedWrites += 1;
    }
    return request(url, init);
  };

  const transport = createGovernedRestTransport({
    baseUrl: SAVVYCAL_API_URL,
    headers: { Authorization: `Bearer ${apiKey}` },
    maxBytes: MAX_RESPONSE_BYTES,
    request: trackedRequest,
    signal,
    deadlineAt,
    errors: {
      credentialMissing: {
        code: "savvycal_credential_missing",
        message: "SavvyCal Personal Access Token is missing or invalid.",
      },
      invalidEndpoint: {
        code: "savvycal_invalid_endpoint",
        message: "SavvyCal request URL is outside the allowed API origin.",
      },
      deadlineExceeded: {
        code: "savvycal_deadline_exceeded",
        message: "SavvyCal request timed out before completing.",
      },
      inputLimit: {
        code: "savvycal_input_limit",
        message: "SavvyCal request exceeds the maximum allowed size.",
      },
      outputLimit: {
        code: "savvycal_output_limit",
        message: "SavvyCal response exceeds the 4 MiB output limit.",
      },
      outcomeUnknown: {
        code: "savvycal_outcome_unknown",
        transportMessage: (isWrite: boolean) =>
          isWrite
            ? "SavvyCal event creation failed with an unknown outcome; list events before retrying."
            : "SavvyCal request failed due to a network error.",
        serverErrorMessage: "SavvyCal returned a server error with an unknown event creation outcome.",
        interruptedMessage: "SavvyCal response was interrupted before completion.",
        unparseableWriteMessage: "SavvyCal create event returned an unparseable response; list events before retrying.",
      },
      invalidResponse: {
        code: "savvycal_invalid_response",
        message: "SavvyCal returned an invalid JSON response.",
      },
      httpError: (status: number) => {
        if (status === 401) return failure(401, "savvycal_unauthorized", "SavvyCal rejected the Personal Access Token.");
        if (status === 403) return failure(403, "savvycal_forbidden", "SavvyCal denied access to this resource.");
        if (status === 404) return failure(404, "savvycal_not_found", "SavvyCal resource was not found.");
        if (status === 400 || status === 422) return failure(422, "savvycal_arguments_invalid", "SavvyCal rejected the request parameters.");
        if (status === 429) return failure(429, "savvycal_rate_limited", "SavvyCal rate limit exceeded.");
        return failure(502, "savvycal_request_failed", `SavvyCal request failed (${status}).`);
      },
    },
  });

  function sanitizeError(error: unknown): HttpError {
    if (error instanceof HttpError) {
      const details = record(error.details) ?? {};
      const code = typeof details.code === "string" ? details.code : "savvycal_request_failed";
      return failure(error.status, code, String(transport.sanitize(redactKey(error.message, apiKey))));
    }
    const rawMessage = error instanceof Error ? error.message : String(error);
    return failure(502, "savvycal_request_failed", String(transport.sanitize(redactKey(rawMessage, apiKey))));
  }

  async function getObject(path: string, query: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({ path, method: "GET", query });
      const cleaned = transport.sanitize(redactValue(response.body, apiKey));
      const obj = record(cleaned);
      if (!obj) throw failure(502, "savvycal_invalid_response", "SavvyCal returned a non-object JSON payload.");
      return obj;
    } catch (error) {
      throw sanitizeError(error);
    }
  }

  async function probe() {
    const data = await getObject("/v1/me");
    if (typeof data.id !== "string" || data.id.length === 0) {
      throw failure(502, "savvycal_invalid_response", "SavvyCal /v1/me probe returned an unexpected payload.");
    }
    return {
      ok: true,
      id: data.id,
      plan: typeof data.plan === "string" ? data.plan : null,
      timeZone: typeof data.time_zone === "string" ? data.time_zone : null,
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = savvyCalOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "savvycal_tool_not_found", `Unknown SavvyCal tool: ${name}`);
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "savvycal_arguments_invalid", "Invalid SavvyCal action arguments.");
    const args = record(parsed.data) ?? {};

    switch (name) {
      case "savvycal_get_me": {
        const data = await getObject("/v1/me");
        if (typeof data.id !== "string" || data.id.length === 0) {
          throw failure(502, "savvycal_invalid_response", "SavvyCal /v1/me returned an unexpected payload.");
        }
        return {
          id: data.id,
          displayName: typeof data.display_name === "string" ? data.display_name : null,
          firstName: typeof data.first_name === "string" ? data.first_name : null,
          lastName: typeof data.last_name === "string" ? data.last_name : null,
          timeZone: typeof data.time_zone === "string" ? data.time_zone : null,
          plan: typeof data.plan === "string" ? data.plan : null,
          timeFormat: typeof data.time_format === "string" ? data.time_format : null,
          firstDayOfWeek: typeof data.first_day_of_week === "string" ? data.first_day_of_week : null,
        };
      }

      case "savvycal_list_links": {
        const limit = typeof args.limit === "number" ? args.limit : DEFAULT_LIMIT;
        const query: Record<string, unknown> = { limit };
        if (typeof args.after === "string") query.after = args.after;
        if (typeof args.before === "string") query.before = args.before;
        const data = await getObject("/v1/links", query);
        if (!Array.isArray(data.entries)) {
          throw failure(502, "savvycal_invalid_response", "SavvyCal links response omitted entries array.");
        }
        const meta = record(data.metadata);
        const links = data.entries.map((entry) => {
          const obj = record(entry);
          if (!obj) throw failure(502, "savvycal_invalid_response", "SavvyCal links response contained a malformed entry.");
          return summarizeLink(obj);
        });
        return {
          count: links.length,
          nextAfter: typeof meta?.after === "string" ? meta.after : null,
          prevBefore: typeof meta?.before === "string" ? meta.before : null,
          links,
        };
      }

      case "savvycal_get_link": {
        const linkId = args.linkId as string;
        const data = await getObject(`/v1/links/${encodeURIComponent(linkId)}`);
        return summarizeLink(data);
      }

      case "savvycal_list_events": {
        const limit = typeof args.limit === "number" ? args.limit : DEFAULT_LIMIT;
        const query: Record<string, unknown> = { limit };
        if (typeof args.after === "string") query.after = args.after;
        if (typeof args.before === "string") query.before = args.before;
        if (typeof args.status === "string") query.status = args.status;
        if (typeof args.scopeId === "string") query.scope_id = args.scopeId;
        const data = await getObject("/v1/events", query);
        if (!Array.isArray(data.entries)) {
          throw failure(502, "savvycal_invalid_response", "SavvyCal events response omitted entries array.");
        }
        const meta = record(data.metadata);
        const events = data.entries.map((entry) => {
          const obj = record(entry);
          if (!obj) throw failure(502, "savvycal_invalid_response", "SavvyCal events response contained a malformed entry.");
          return summarizeEvent(obj);
        });
        return {
          count: events.length,
          nextAfter: typeof meta?.after === "string" ? meta.after : null,
          prevBefore: typeof meta?.before === "string" ? meta.before : null,
          events,
        };
      }

      case "savvycal_create_event": {
        const writesBefore = dispatchedWrites;
        const body: Record<string, unknown> = {
          link_id: args.linkId,
          start_at: args.startAt,
          duration: args.duration,
          time_zone: args.timeZone,
          display_name: args.displayName,
          email: args.email,
        };
        if (typeof args.summary === "string") body.summary = args.summary;
        if (typeof args.description === "string") body.description = args.description;

        let response;
        try {
          response = await transport.send({
            path: "/v1/events",
            method: "POST",
            jsonBody: body,
          });
        } catch (error) {
          if (error instanceof HttpError && error.status === 504 && dispatchedWrites > writesBefore) {
            throw failure(
              504,
              "savvycal_outcome_unknown",
              "SavvyCal event creation timed out after dispatch; list events before retrying.",
            );
          }
          throw sanitizeError(error);
        }
        const cleaned = transport.sanitize(redactValue(response.body, apiKey));
        const data = record(cleaned);
        if (!data) {
          throw failure(
            502,
            "savvycal_outcome_unknown",
            "SavvyCal create event returned an unexpected response; list events before retrying.",
          );
        }
        return summarizeEvent(data, true);
      }

      default:
        throw failure(404, "savvycal_tool_not_found", `Unknown SavvyCal tool: ${name}`);
    }
  }

  return { probe, invoke };
}
