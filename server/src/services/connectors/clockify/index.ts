import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { CLOCKIFY_API_URL } from "./catalog.js";

export {
  CLOCKIFY_API_URL,
  CLOCKIFY_METHOD,
  CLOCKIFY_TOOLS,
  clockifyRisk,
  isClockifyConnection,
  isCurrentClockifyCatalogEntry,
} from "./catalog.js";

export type ClockifyRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const OBJECT_ID_RE = /^[a-fA-F0-9]{24}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const ISO_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "clockify_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "clockify_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requireObjectId(value: unknown, field: string): string {
  if (typeof value !== "string" || !OBJECT_ID_RE.test(value.trim())) {
    throw failure(422, "clockify_invalid_input", `${field} must be a 24-character hex Clockify ID.`);
  }
  return value.trim();
}

function optionalObjectId(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireObjectId(value, field);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw failure(422, "clockify_invalid_input", `${field} must be a non-empty string.`);
  }
  return value.trim();
}

function optionalNonEmptyString(value: unknown, field: string): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value, field);
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "clockify_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "clockify_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function parseIsoUtcTimestamp(value: unknown, field: string): { iso: string; ms: number } {
  if (typeof value !== "string") {
    throw failure(422, "clockify_invalid_input", `${field} must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ).`);
  }
  const trimmed = value.trim();
  const match = ISO_UTC_RE.exec(trimmed);
  if (!match) {
    throw failure(422, "clockify_invalid_input", `${field} must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ).`);
  }
  const [, yearStr, monthStr, dayStr, hourStr, minStr, secStr, fracStr] = match;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  const hour = Number(hourStr);
  const min = Number(minStr);
  const sec = Number(secStr);
  const ms = fracStr ? Number(fracStr.padEnd(3, "0")) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || min > 59 || sec > 59) {
    throw failure(422, "clockify_invalid_input", `${field} contains an invalid calendar date or time.`);
  }
  const date = new Date(Date.UTC(year, month - 1, day, hour, min, sec, ms));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw failure(422, "clockify_invalid_input", `${field} is not a valid calendar date.`);
  }
  return { iso: trimmed, ms: date.getTime() };
}

function optionalTagIds(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw failure(422, "clockify_invalid_input", "tagIds must be an array of Clockify tag IDs.");
  }
  return value.map((item, idx) => requireObjectId(item, `tagIds[${idx}]`));
}

function extractApiKey(headers: Record<string, string>): string {
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (lower === "x-api-key" && v.trim()) return v.trim();
    if (lower === "authorization" && v.trim()) {
      return v.trim().replace(/^Bearer\s+/i, "").trim();
    }
  }
  return "";
}

function summarizeWorkspace(raw: unknown) {
  const w = record(raw);
  return {
    id: typeof w.id === "string" ? w.id : null,
    name: typeof w.name === "string" ? w.name : null,
    hourlyRate: w.hourlyRate && typeof w.hourlyRate === "object" ? w.hourlyRate : null,
    membershipCount: Array.isArray(w.memberships) ? w.memberships.length : 0,
  };
}

function summarizeProject(raw: unknown) {
  const p = record(raw);
  return {
    id: typeof p.id === "string" ? p.id : null,
    name: typeof p.name === "string" ? p.name : null,
    workspaceId: typeof p.workspaceId === "string" ? p.workspaceId : null,
    clientId: typeof p.clientId === "string" && p.clientId ? p.clientId : null,
    clientName: typeof p.clientName === "string" && p.clientName ? p.clientName : null,
    billable: typeof p.billable === "boolean" ? p.billable : null,
    archived: typeof p.archived === "boolean" ? p.archived : null,
    color: typeof p.color === "string" ? p.color : null,
    duration: typeof p.duration === "string" ? p.duration : null,
    note: typeof p.note === "string" && p.note ? p.note : null,
  };
}

function summarizeTag(raw: unknown) {
  const t = record(raw);
  return {
    id: typeof t.id === "string" ? t.id : null,
    name: typeof t.name === "string" ? t.name : null,
    workspaceId: typeof t.workspaceId === "string" ? t.workspaceId : null,
    archived: typeof t.archived === "boolean" ? t.archived : null,
  };
}

function summarizeTimeEntry(raw: unknown) {
  const e = record(raw);
  const interval = record(e.timeInterval);
  return {
    id: typeof e.id === "string" ? e.id : null,
    description: typeof e.description === "string" ? e.description : "",
    workspaceId: typeof e.workspaceId === "string" ? e.workspaceId : null,
    userId: typeof e.userId === "string" ? e.userId : null,
    projectId: typeof e.projectId === "string" ? e.projectId : null,
    tagIds: Array.isArray(e.tagIds) ? e.tagIds.filter((id): id is string => typeof id === "string") : [],
    billable: typeof e.billable === "boolean" ? e.billable : null,
    start: typeof interval.start === "string" ? interval.start : null,
    end: typeof interval.end === "string" ? interval.end : null,
    duration: typeof interval.duration === "string" ? interval.duration : null,
  };
}

export function clockifyClient(
  headers: Record<string, string>,
  request: ClockifyRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const apiKey = extractApiKey(headers);

  const clockifyRequest: ClockifyRequest = (url, init) => {
    const outgoing: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoing[k] = v;
      }
    }
    outgoing["X-Api-Key"] = apiKey;
    return request(url, { ...init, headers: outgoing });
  };

  const transport = createGovernedRestTransport({
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    request: clockifyRequest,
    baseUrl: CLOCKIFY_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "clockify_credential_missing",
        message: "Clockify API key is missing. Reconnect Clockify with a valid API key.",
      },
      invalidEndpoint: {
        code: "clockify_invalid_endpoint",
        message: "Unexpected Clockify API endpoint.",
      },
      deadlineExceeded: {
        code: "clockify_deadline_exceeded",
        message: "The Clockify request timed out.",
      },
      inputLimit: {
        code: "clockify_input_limit",
        message: "The Clockify request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "clockify_output_limit",
        message: "Clockify response exceeded 4 MiB. Pass a smaller pageSize.",
      },
      outcomeUnknown: {
        code: "clockify_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Clockify did not confirm the write. Call clockify_list_time_entries or clockify_list_projects before retrying."
            : "Clockify did not return a result.",
        serverErrorMessage:
          "Clockify reported a server error during a write. Inspect existing entries or projects before retrying.",
        interruptedMessage:
          "Clockify response was interrupted. Inspect existing entries or projects before retrying writes.",
        unparseableWriteMessage:
          "Clockify returned an unreadable write response. Inspect existing entries or projects before retrying.",
      },
      invalidResponse: {
        code: "clockify_invalid_response",
        message: "Clockify returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "clockify_unauthorized", "Clockify rejected the API key. Verify your Clockify API key.");
        }
        if (status === 404) return failure(404, "clockify_not_found", "Clockify resource was not found.");
        if (status === 429) return failure(429, "clockify_rate_limited", "Clockify rate limit exceeded.");
        if (status === 400) return failure(400, "clockify_bad_request", "Clockify rejected the request parameters.");
        return failure(status >= 500 ? 502 : status, "clockify_http_error", `Clockify returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/user", method: "GET" });
    const u = record(res.body);
    if (typeof u.id !== "string") {
      throw failure(502, "clockify_invalid_response", "Invalid Clockify user probe response.");
    }
    return transport.sanitize({
      connected: true,
      userId: u.id,
      name: typeof u.name === "string" ? u.name : null,
      activeWorkspace: typeof u.activeWorkspace === "string" ? u.activeWorkspace : null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "clockify_get_user": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/user", method: "GET" });
        const u = record(res.body);
        if (typeof u.id !== "string") {
          throw failure(502, "clockify_invalid_response", "Invalid Clockify user payload.");
        }
        result = {
          id: u.id,
          name: typeof u.name === "string" ? u.name : null,
          activeWorkspace: typeof u.activeWorkspace === "string" ? u.activeWorkspace : null,
          defaultWorkspace: typeof u.defaultWorkspace === "string" ? u.defaultWorkspace : null,
          status: typeof u.status === "string" ? u.status : null,
        };
        break;
      }

      case "clockify_list_workspaces": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/workspaces", method: "GET" });
        if (!Array.isArray(res.body)) {
          throw failure(502, "clockify_invalid_response", "Invalid Clockify workspaces list.");
        }
        result = {
          count: res.body.length,
          workspaces: res.body.map(summarizeWorkspace),
        };
        break;
      }

      case "clockify_list_projects": {
        const args = assertPlainObject(parameters, ["workspaceId", "name", "archived", "page", "pageSize"]);
        const workspaceId = requireObjectId(args.workspaceId, "workspaceId");
        const projectName = optionalNonEmptyString(args.name, "name");
        const archived = optionalBoolean(args.archived, "archived");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 200) ?? 50;

        const res = await transport.send({
          path: `/workspaces/${encodeURIComponent(workspaceId)}/projects`,
          method: "GET",
          query: {
            name: projectName,
            archived,
            page,
            "page-size": pageSize,
          },
        });
        if (!Array.isArray(res.body)) {
          throw failure(502, "clockify_invalid_response", "Invalid Clockify projects list.");
        }
        result = {
          page,
          pageSize,
          count: res.body.length,
          projects: res.body.map(summarizeProject),
        };
        break;
      }

      case "clockify_list_tags": {
        const args = assertPlainObject(parameters, ["workspaceId", "name", "archived", "page", "pageSize"]);
        const workspaceId = requireObjectId(args.workspaceId, "workspaceId");
        const tagName = optionalNonEmptyString(args.name, "name");
        const archived = optionalBoolean(args.archived, "archived");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 200) ?? 50;

        const res = await transport.send({
          path: `/workspaces/${encodeURIComponent(workspaceId)}/tags`,
          method: "GET",
          query: {
            name: tagName,
            archived,
            page,
            "page-size": pageSize,
          },
        });
        if (!Array.isArray(res.body)) {
          throw failure(502, "clockify_invalid_response", "Invalid Clockify tags list.");
        }
        result = {
          page,
          pageSize,
          count: res.body.length,
          tags: res.body.map(summarizeTag),
        };
        break;
      }

      case "clockify_list_time_entries": {
        const args = assertPlainObject(parameters, [
          "workspaceId",
          "userId",
          "description",
          "project",
          "start",
          "end",
          "page",
          "pageSize",
        ]);
        const workspaceId = requireObjectId(args.workspaceId, "workspaceId");
        const userId = requireObjectId(args.userId, "userId");
        const description = optionalNonEmptyString(args.description, "description");
        const project = optionalObjectId(args.project, "project");
        const startParsed = args.start !== undefined ? parseIsoUtcTimestamp(args.start, "start") : undefined;
        const endParsed = args.end !== undefined ? parseIsoUtcTimestamp(args.end, "end") : undefined;
        if (startParsed && endParsed && endParsed.ms < startParsed.ms) {
          throw failure(422, "clockify_invalid_input", "end must be greater than or equal to start.");
        }
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const pageSize = optionalInt(args.pageSize, "pageSize", 1, 200) ?? 50;

        const res = await transport.send({
          path: `/workspaces/${encodeURIComponent(workspaceId)}/user/${encodeURIComponent(userId)}/time-entries`,
          method: "GET",
          query: {
            description,
            project,
            start: startParsed?.iso,
            end: endParsed?.iso,
            page,
            "page-size": pageSize,
          },
        });
        if (!Array.isArray(res.body)) {
          throw failure(502, "clockify_invalid_response", "Invalid Clockify time entries list.");
        }
        result = {
          page,
          pageSize,
          count: res.body.length,
          timeEntries: res.body.map(summarizeTimeEntry),
        };
        break;
      }

      case "clockify_create_time_entry": {
        const args = assertPlainObject(parameters, [
          "workspaceId",
          "start",
          "end",
          "description",
          "projectId",
          "tagIds",
          "billable",
        ]);
        const workspaceId = requireObjectId(args.workspaceId, "workspaceId");
        const startParsed = parseIsoUtcTimestamp(args.start, "start");
        const endParsed = args.end !== undefined ? parseIsoUtcTimestamp(args.end, "end") : undefined;
        if (endParsed && endParsed.ms <= startParsed.ms) {
          throw failure(422, "clockify_invalid_input", "end must be strictly after start.");
        }
        const description = optionalNonEmptyString(args.description, "description");
        const projectId = optionalObjectId(args.projectId, "projectId");
        const tagIds = optionalTagIds(args.tagIds);
        const billable = optionalBoolean(args.billable, "billable");

        const payload: Record<string, unknown> = { start: startParsed.iso };
        if (endParsed) payload.end = endParsed.iso;
        if (description !== undefined) payload.description = description;
        if (projectId !== undefined) payload.projectId = projectId;
        if (tagIds !== undefined) payload.tagIds = tagIds;
        if (billable !== undefined) payload.billable = billable;

        const res = await transport.send({
          path: `/workspaces/${encodeURIComponent(workspaceId)}/time-entries`,
          method: "POST",
          jsonBody: payload,
        });
        const created = record(res.body);
        if (typeof created.id !== "string" || created.id.trim().length === 0) {
          throw failure(
            502,
            "clockify_outcome_unknown",
            "Clockify returned an incomplete create_time_entry response without id. Call clockify_list_time_entries before retrying.",
          );
        }
        result = summarizeTimeEntry(created);
        break;
      }

      case "clockify_create_project": {
        const args = assertPlainObject(parameters, [
          "workspaceId",
          "name",
          "clientId",
          "billable",
          "color",
          "note",
          "isPublic",
        ]);
        const workspaceId = requireObjectId(args.workspaceId, "workspaceId");
        const projectName = requireNonEmptyString(args.name, "name");
        const clientId = optionalObjectId(args.clientId, "clientId");
        const billable = optionalBoolean(args.billable, "billable");
        const color = optionalNonEmptyString(args.color, "color");
        if (color !== undefined && !HEX_COLOR_RE.test(color)) {
          throw failure(422, "clockify_invalid_input", "color must be a 6-digit hex color like #03A9F4.");
        }
        const note = optionalNonEmptyString(args.note, "note");
        const isPublic = optionalBoolean(args.isPublic, "isPublic");

        const payload: Record<string, unknown> = { name: projectName };
        if (clientId !== undefined) payload.clientId = clientId;
        if (billable !== undefined) payload.billable = billable;
        if (color !== undefined) payload.color = color;
        if (note !== undefined) payload.note = note;
        if (isPublic !== undefined) payload.isPublic = isPublic;

        const res = await transport.send({
          path: `/workspaces/${encodeURIComponent(workspaceId)}/projects`,
          method: "POST",
          jsonBody: payload,
        });
        const created = record(res.body);
        if (typeof created.id !== "string" || created.id.trim().length === 0) {
          throw failure(
            502,
            "clockify_outcome_unknown",
            "Clockify returned an incomplete create_project response without id. Call clockify_list_projects before retrying.",
          );
        }
        result = summarizeProject(created);
        break;
      }

      default:
        throw failure(404, "clockify_unknown_tool", `Unknown Clockify tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
