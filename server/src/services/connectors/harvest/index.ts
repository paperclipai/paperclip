import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { HARVEST_API_URL } from "./catalog.js";

export {
  HARVEST_API_URL,
  HARVEST_METHOD,
  HARVEST_TOOLS,
  HARVEST_CATALOG_TOOLS,
  harvestRisk,
  isHarvestConnection,
  isCurrentHarvestCatalogEntry,
} from "./catalog.js";

export type HarvestRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const ACCOUNT_ID_RE = /^[0-9]{1,20}$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function assertPlainObject(value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
  if (value === undefined || value === null) return {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw failure(422, "harvest_invalid_input", "Tool parameters must be a JSON object.");
  }
  const obj = value as Record<string, unknown>;
  const allowed = new Set(allowedKeys);
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw failure(422, "harvest_invalid_input", `Unknown parameter '${key}'.`);
    }
  }
  return obj;
}

function requirePositiveInt(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw failure(422, "harvest_invalid_input", `${field} must be a positive integer.`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  return requirePositiveInt(value, field);
}

function optionalInt(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw failure(422, "harvest_invalid_input", `${field} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw failure(422, "harvest_invalid_input", `${field} must be a boolean.`);
  }
  return value;
}

function optionalString(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.length > maxLen) {
    throw failure(422, "harvest_invalid_input", `${field} must be a string (max ${maxLen} chars).`);
  }
  return value;
}

function optionalNumber(value: unknown, field: string, min: number, max: number): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw failure(422, "harvest_invalid_input", `${field} must be a number between ${min} and ${max}.`);
  }
  return value;
}

function parseCalendarDate(value: unknown, field: string): { iso: string; ms: number } {
  if (typeof value !== "string") {
    throw failure(422, "harvest_invalid_input", `${field} must be a YYYY-MM-DD date.`);
  }
  const trimmed = value.trim();
  const match = DATE_RE.exec(trimmed);
  if (!match) {
    throw failure(422, "harvest_invalid_input", `${field} must be a YYYY-MM-DD date.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) {
    throw failure(422, "harvest_invalid_input", `${field} is not a valid calendar date.`);
  }
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    throw failure(422, "harvest_invalid_input", `${field} is not a valid calendar date.`);
  }
  return { iso: trimmed, ms: d.getTime() };
}

function summarizeClient(raw: unknown) {
  const c = record(raw);
  return {
    id: typeof c.id === "number" ? c.id : null,
    name: typeof c.name === "string" ? c.name : null,
    isActive: typeof c.is_active === "boolean" ? c.is_active : null,
    currency: typeof c.currency === "string" ? c.currency : null,
    createdAt: typeof c.created_at === "string" ? c.created_at : null,
  };
}

function summarizeProject(raw: unknown) {
  const p = record(raw);
  const client = record(p.client);
  return {
    id: typeof p.id === "number" ? p.id : null,
    name: typeof p.name === "string" ? p.name : null,
    code: typeof p.code === "string" ? p.code : null,
    clientId: typeof client.id === "number" ? client.id : null,
    clientName: typeof client.name === "string" ? client.name : null,
    isActive: typeof p.is_active === "boolean" ? p.is_active : null,
    isBillable: typeof p.is_billable === "boolean" ? p.is_billable : null,
    budget: typeof p.budget === "number" ? p.budget : null,
    budgetBy: typeof p.budget_by === "string" ? p.budget_by : null,
    currency: typeof p.currency === "string" ? p.currency : null,
  };
}

function summarizeTask(raw: unknown) {
  const t = record(raw);
  return {
    id: typeof t.id === "number" ? t.id : null,
    name: typeof t.name === "string" ? t.name : null,
    billableByDefault: typeof t.billable_by_default === "boolean" ? t.billable_by_default : null,
    isDefault: typeof t.is_default === "boolean" ? t.is_default : null,
    isActive: typeof t.is_active === "boolean" ? t.is_active : null,
    defaultHourlyRate: typeof t.default_hourly_rate === "number" ? t.default_hourly_rate : null,
  };
}

function summarizeTimeEntry(raw: unknown) {
  const e = record(raw);
  const project = record(e.project);
  const task = record(e.task);
  const user = record(e.user);
  return {
    id: typeof e.id === "number" ? e.id : null,
    spentDate: typeof e.spent_date === "string" ? e.spent_date : null,
    hours: typeof e.hours === "number" ? e.hours : null,
    isRunning: typeof e.is_running === "boolean" ? e.is_running : null,
    billable: typeof e.billable === "boolean" ? e.billable : null,
    notes: typeof e.notes === "string" ? e.notes : null,
    projectId: typeof project.id === "number" ? project.id : null,
    projectName: typeof project.name === "string" ? project.name : null,
    taskId: typeof task.id === "number" ? task.id : null,
    taskName: typeof task.name === "string" ? task.name : null,
    userId: typeof user.id === "number" ? user.id : null,
    userName: typeof user.name === "string" ? user.name : null,
  };
}

export function harvestClient(
  headers: Record<string, string>,
  request: HarvestRequest = fetch,
  rawAccountId?: unknown,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const accountId = typeof rawAccountId === "string" ? rawAccountId.trim() : typeof rawAccountId === "number" ? String(rawAccountId) : "";
  if (!accountId || !ACCOUNT_ID_RE.test(accountId)) {
    throw failure(401, "harvest_credential_missing", "Harvest Account ID is missing or invalid. Reconnect Harvest with a valid Account ID and Personal Access Token.");
  }

  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: HARVEST_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: {
      Accept: "application/json",
      "Harvest-Account-Id": accountId,
      "User-Agent": "Paperclip (support@paperclip.ing)",
    },
    errors: {
      credentialMissing: {
        code: "harvest_credential_missing",
        message: "Harvest Personal Access Token is missing. Reconnect Harvest with a valid PAT.",
      },
      invalidEndpoint: {
        code: "harvest_invalid_endpoint",
        message: "Unexpected Harvest API endpoint.",
      },
      deadlineExceeded: {
        code: "harvest_deadline_exceeded",
        message: "The Harvest request timed out.",
      },
      inputLimit: {
        code: "harvest_input_limit",
        message: "The Harvest request exceeds 4 MiB.",
      },
      outputLimit: {
        code: "harvest_output_limit",
        message: "Harvest response exceeded 4 MiB. Pass a smaller perPage.",
      },
      outcomeUnknown: {
        code: "harvest_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "Harvest did not confirm the time-entry write. Call harvest_list_time_entries before retrying."
            : "Harvest did not return a result.",
        serverErrorMessage: "Harvest reported a server error during a write. Call harvest_list_time_entries before retrying.",
        interruptedMessage: "Harvest response was interrupted. Call harvest_list_time_entries before retrying writes.",
        unparseableWriteMessage: "Harvest returned an unreadable write response. Call harvest_list_time_entries before retrying.",
      },
      invalidResponse: {
        code: "harvest_invalid_response",
        message: "Harvest returned an unreadable JSON response.",
      },
      httpError: (status) => {
        if (status === 401 || status === 403) {
          return failure(status, "harvest_unauthorized", "Harvest rejected the Personal Access Token or Account ID.");
        }
        if (status === 404) return failure(404, "harvest_not_found", "Harvest resource was not found.");
        if (status === 429) return failure(429, "harvest_rate_limited", "Harvest rate limit exceeded.");
        if (status === 400 || status === 422) {
          return failure(status, "harvest_bad_request", "Harvest rejected the request parameters.");
        }
        return failure(status >= 500 ? 502 : status, "harvest_http_error", `Harvest returned HTTP ${status}.`);
      },
    },
  });

  async function probe() {
    const res = await transport.send({ path: "/users/me", method: "GET" });
    const u = record(res.body);
    if (typeof u.id !== "number") {
      throw failure(502, "harvest_invalid_response", "Invalid Harvest /users/me probe response.");
    }
    return transport.sanitize({
      connected: true,
      userId: u.id,
      name: [u.first_name, u.last_name].filter((s): s is string => typeof s === "string" && s.length > 0).join(" ") || null,
    });
  }

  async function invoke(name: string, parameters: unknown) {
    let result: unknown;

    switch (name) {
      case "harvest_get_current_user": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/users/me", method: "GET" });
        const u = record(res.body);
        if (typeof u.id !== "number") {
          throw failure(502, "harvest_invalid_response", "Invalid Harvest user payload.");
        }
        result = {
          id: u.id,
          firstName: typeof u.first_name === "string" ? u.first_name : null,
          lastName: typeof u.last_name === "string" ? u.last_name : null,
          email: typeof u.email === "string" ? u.email : null,
          timezone: typeof u.timezone === "string" ? u.timezone : null,
          isActive: typeof u.is_active === "boolean" ? u.is_active : null,
          roles: Array.isArray(u.roles) ? u.roles.filter((r): r is string => typeof r === "string") : [],
        };
        break;
      }

      case "harvest_get_company": {
        assertPlainObject(parameters, []);
        const res = await transport.send({ path: "/company", method: "GET" });
        const c = record(res.body);
        if (typeof c.name !== "string") {
          throw failure(502, "harvest_invalid_response", "Invalid Harvest company payload.");
        }
        result = {
          name: c.name,
          baseUri: typeof c.base_uri === "string" ? c.base_uri : null,
          fullDomain: typeof c.full_domain === "string" ? c.full_domain : null,
          planType: typeof c.plan_type === "string" ? c.plan_type : null,
          currency: typeof c.currency === "string" ? c.currency : null,
          weekStartDay: typeof c.week_start_day === "string" ? c.week_start_day : null,
          timeFormat: typeof c.time_format === "string" ? c.time_format : null,
          isActive: typeof c.is_active === "boolean" ? c.is_active : null,
        };
        break;
      }

      case "harvest_list_clients": {
        const args = assertPlainObject(parameters, ["isActive", "page", "perPage"]);
        const isActive = optionalBoolean(args.isActive, "isActive");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const perPage = optionalInt(args.perPage, "perPage", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/clients",
          method: "GET",
          query: { is_active: isActive, page, per_page: perPage },
        });
        const body = record(res.body);
        if (!Array.isArray(body.clients)) {
          throw failure(502, "harvest_invalid_response", "Invalid Harvest clients list.");
        }
        result = {
          page,
          perPage,
          totalEntries: typeof body.total_entries === "number" ? body.total_entries : body.clients.length,
          totalPages: typeof body.total_pages === "number" ? body.total_pages : 1,
          hasNext: typeof body.next_page === "number",
          count: body.clients.length,
          clients: body.clients.map(summarizeClient),
        };
        break;
      }

      case "harvest_list_projects": {
        const args = assertPlainObject(parameters, ["clientId", "isActive", "page", "perPage"]);
        const clientId = optionalPositiveInt(args.clientId, "clientId");
        const isActive = optionalBoolean(args.isActive, "isActive");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const perPage = optionalInt(args.perPage, "perPage", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/projects",
          method: "GET",
          query: { client_id: clientId, is_active: isActive, page, per_page: perPage },
        });
        const body = record(res.body);
        if (!Array.isArray(body.projects)) {
          throw failure(502, "harvest_invalid_response", "Invalid Harvest projects list.");
        }
        result = {
          page,
          perPage,
          totalEntries: typeof body.total_entries === "number" ? body.total_entries : body.projects.length,
          totalPages: typeof body.total_pages === "number" ? body.total_pages : 1,
          hasNext: typeof body.next_page === "number",
          count: body.projects.length,
          projects: body.projects.map(summarizeProject),
        };
        break;
      }

      case "harvest_list_tasks": {
        const args = assertPlainObject(parameters, ["isActive", "page", "perPage"]);
        const isActive = optionalBoolean(args.isActive, "isActive");
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const perPage = optionalInt(args.perPage, "perPage", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/tasks",
          method: "GET",
          query: { is_active: isActive, page, per_page: perPage },
        });
        const body = record(res.body);
        if (!Array.isArray(body.tasks)) {
          throw failure(502, "harvest_invalid_response", "Invalid Harvest tasks list.");
        }
        result = {
          page,
          perPage,
          totalEntries: typeof body.total_entries === "number" ? body.total_entries : body.tasks.length,
          totalPages: typeof body.total_pages === "number" ? body.total_pages : 1,
          hasNext: typeof body.next_page === "number",
          count: body.tasks.length,
          tasks: body.tasks.map(summarizeTask),
        };
        break;
      }

      case "harvest_list_time_entries": {
        const args = assertPlainObject(parameters, ["userId", "clientId", "projectId", "isRunning", "from", "to", "page", "perPage"]);
        const userId = optionalPositiveInt(args.userId, "userId");
        const clientId = optionalPositiveInt(args.clientId, "clientId");
        const projectId = optionalPositiveInt(args.projectId, "projectId");
        const isRunning = optionalBoolean(args.isRunning, "isRunning");
        const from = args.from !== undefined ? parseCalendarDate(args.from, "from") : undefined;
        const to = args.to !== undefined ? parseCalendarDate(args.to, "to") : undefined;
        if (from && to && to.ms < from.ms) {
          throw failure(422, "harvest_invalid_input", "to date must be on or after from date.");
        }
        const page = optionalInt(args.page, "page", 1, 1000) ?? 1;
        const perPage = optionalInt(args.perPage, "perPage", 1, 100) ?? 25;
        const res = await transport.send({
          path: "/time_entries",
          method: "GET",
          query: {
            user_id: userId,
            client_id: clientId,
            project_id: projectId,
            is_running: isRunning,
            from: from?.iso,
            to: to?.iso,
            page,
            per_page: perPage,
          },
        });
        const body = record(res.body);
        if (!Array.isArray(body.time_entries)) {
          throw failure(502, "harvest_invalid_response", "Invalid Harvest time_entries list.");
        }
        result = {
          page,
          perPage,
          totalEntries: typeof body.total_entries === "number" ? body.total_entries : body.time_entries.length,
          totalPages: typeof body.total_pages === "number" ? body.total_pages : 1,
          hasNext: typeof body.next_page === "number",
          count: body.time_entries.length,
          timeEntries: body.time_entries.map(summarizeTimeEntry),
        };
        break;
      }

      case "harvest_create_time_entry": {
        const args = assertPlainObject(parameters, ["projectId", "taskId", "spentDate", "hours", "notes", "userId"]);
        const projectId = requirePositiveInt(args.projectId, "projectId");
        const taskId = requirePositiveInt(args.taskId, "taskId");
        const spentDate = parseCalendarDate(args.spentDate, "spentDate").iso;
        const hours = optionalNumber(args.hours, "hours", 0, 24);
        const notes = optionalString(args.notes, "notes", 2000);
        const userId = optionalPositiveInt(args.userId, "userId");

        const body: Record<string, unknown> = {
          project_id: projectId,
          task_id: taskId,
          spent_date: spentDate,
        };
        if (hours !== undefined) body.hours = hours;
        if (notes !== undefined) body.notes = notes;
        if (userId !== undefined) body.user_id = userId;

        const res = await transport.send({ path: "/time_entries", method: "POST", jsonBody: body });
        const created = record(res.body);
        if (typeof created.id !== "number") {
          throw failure(
            502,
            "harvest_outcome_unknown",
            "Harvest returned an incomplete create_time_entry response without id. Call harvest_list_time_entries before retrying.",
          );
        }
        result = summarizeTimeEntry(created);
        break;
      }

      case "harvest_stop_time_entry": {
        const args = assertPlainObject(parameters, ["timeEntryId"]);
        const timeEntryId = requirePositiveInt(args.timeEntryId, "timeEntryId");
        const res = await transport.send({ path: `/time_entries/${timeEntryId}/stop`, method: "PATCH" });
        const updated = record(res.body);
        if (typeof updated.id !== "number") {
          throw failure(
            502,
            "harvest_outcome_unknown",
            "Harvest returned an incomplete stop_time_entry response without id. Call harvest_list_time_entries before retrying.",
          );
        }
        result = summarizeTimeEntry(updated);
        break;
      }

      default:
        throw failure(404, "harvest_unknown_tool", `Unknown Harvest tool '${name}'.`);
    }

    return transport.sanitize(result);
  }

  return { probe, invoke };
}
