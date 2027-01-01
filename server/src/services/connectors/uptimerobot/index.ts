import { HttpError, notFound, unprocessable } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization } from "../rest-transport.js";
import { UPTIMEROBOT_API_URL, UPTIMEROBOT_METHOD, uptimerobotOperations } from "./catalog.js";

export {
  UPTIMEROBOT_API_URL,
  UPTIMEROBOT_METHOD,
  UPTIMEROBOT_TOOLS,
  uptimerobotRisk,
  isCurrentUptimerobotCatalogEntry,
} from "./catalog.js";

export type UptimerobotRequest = (url: string, init: RequestInit) => Promise<Response>;

const MAX_BYTES = 4 * 1024 * 1024;

export function isUptimerobotConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "uptimerobot" &&
    connection.config.connectionMethodKey === UPTIMEROBOT_METHOD &&
    (connection.config.url === UPTIMEROBOT_API_URL || connection.config.url === `${UPTIMEROBOT_API_URL}/`)
  );
}

function asObject(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(502, `UptimeRobot returned an unexpected ${label} response.`, {
      code: "uptimerobot_invalid_response",
    });
  }
  return value as Record<string, unknown>;
}

function asArray(value: unknown, label: string): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    throw new HttpError(502, `UptimeRobot returned an unexpected ${label} list response.`, {
      code: "uptimerobot_invalid_response",
    });
  }
  return value.filter((item): item is Record<string, unknown> =>
    Boolean(item && typeof item === "object" && !Array.isArray(item)),
  );
}

function checkStat(obj: Record<string, unknown>, isWrite: boolean, action: string): void {
  if (obj.stat === "ok") return;
  if (obj.stat === "fail") {
    const errObj =
      obj.error && typeof obj.error === "object" && !Array.isArray(obj.error)
        ? (obj.error as Record<string, unknown>)
        : {};
    const errType = typeof errObj.type === "string" ? errObj.type : "";
    const errMsg = typeof errObj.message === "string" ? errObj.message : "UptimeRobot request failed.";
    if (/api_key/i.test(errMsg) || /api_key/i.test(errType)) {
      throw new HttpError(401, "UptimeRobot rejected the API key. Reconnect UptimeRobot with a valid Main API key.", {
        code: "uptimerobot_unauthorized",
      });
    }
    if (/rate_limit|too many/i.test(errType) || /rate limit/i.test(errMsg)) {
      throw new HttpError(429, `UptimeRobot rate limit reached: ${errMsg}`, {
        code: "uptimerobot_rate_limited",
      });
    }
    throw new HttpError(400, `UptimeRobot rejected the request: ${errMsg}`, {
      code: "uptimerobot_bad_request",
    });
  }
  if (isWrite) {
    throw new HttpError(
      502,
      `UptimeRobot ${action} returned an incomplete 2xx response; inspect existing monitors before retrying.`,
      { code: "uptimerobot_outcome_unknown" },
    );
  }
  throw new HttpError(502, `UptimeRobot returned an unexpected ${action} status.`, {
    code: "uptimerobot_invalid_response",
  });
}

function requireWriteMonitor(body: unknown, action: string): Record<string, unknown> {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpError(
      502,
      `UptimeRobot ${action} returned an empty or malformed 2xx response; inspect existing monitors before retrying.`,
      { code: "uptimerobot_outcome_unknown" },
    );
  }
  const obj = body as Record<string, unknown>;
  checkStat(obj, true, action);
  const monitor = obj.monitor;
  if (!monitor || typeof monitor !== "object" || Array.isArray(monitor)) {
    throw new HttpError(
      502,
      `UptimeRobot ${action} returned an incomplete 2xx response without monitor details; inspect existing monitors before retrying.`,
      { code: "uptimerobot_outcome_unknown" },
    );
  }
  const monObj = monitor as Record<string, unknown>;
  if (typeof monObj.id !== "number" && (typeof monObj.id !== "string" || monObj.id.trim().length === 0)) {
    throw new HttpError(
      502,
      `UptimeRobot ${action} returned an incomplete 2xx response without a monitor ID; inspect existing monitors before retrying.`,
      { code: "uptimerobot_outcome_unknown" },
    );
  }
  return monObj;
}

function stripMonitorSecrets(monitor: Record<string, unknown>): Record<string, unknown> {
  const { http_password: _pw, ...rest } = monitor;
  return rest;
}

function uptimerobotHttpError(status: number): HttpError {
  if (status === 401) {
    return new HttpError(401, "UptimeRobot rejected the API key.", { code: "uptimerobot_unauthorized" });
  }
  if (status === 403) {
    return new HttpError(403, "UptimeRobot denied access to this resource.", { code: "uptimerobot_forbidden" });
  }
  if (status === 429) {
    return new HttpError(429, "UptimeRobot rate-limited this request. Retry shortly.", {
      code: "uptimerobot_rate_limited",
    });
  }
  if (status >= 400 && status < 500) {
    return new HttpError(status, `UptimeRobot rejected the request (HTTP ${status}).`, {
      code: "uptimerobot_bad_request",
    });
  }
  return new HttpError(502, `UptimeRobot API failed with HTTP ${status}.`, { code: "uptimerobot_upstream_error" });
}

export function uptimerobotClient(
  headers: Record<string, string>,
  request: UptimerobotRequest = fetch,
  signal?: AbortSignal,
  deadlineAt?: number,
) {
  const credentialError = {
    code: "uptimerobot_credential_missing",
    message: "Reconnect UptimeRobot with a valid Main API key.",
    pattern: /^Bearer [^\s\r\n]+$/,
  };
  const { token } = extractBearerAuthorization(headers, credentialError);

  const wireRequest: UptimerobotRequest = (url, init) => {
    const wireHeaders = new Headers(init.headers);
    wireHeaders.delete("authorization");
    wireHeaders.set("Content-Type", "application/json");
    let existing: Record<string, unknown> = {};
    if (typeof init.body === "string" && init.body.trim().length > 0) {
      const parsed = JSON.parse(init.body);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        existing = parsed as Record<string, unknown>;
      }
    }
    const mergedBody = JSON.stringify({ ...existing, api_key: token, format: "json" });
    return request(url, { ...init, method: "POST", headers: wireHeaders, body: mergedBody });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: wireRequest,
    baseUrl: UPTIMEROBOT_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: {
        code: "uptimerobot_invalid_endpoint",
        message: "UptimeRobot request resolved outside the allowed origin.",
      },
      deadlineExceeded: {
        code: "uptimerobot_deadline_exceeded",
        message: "UptimeRobot request exceeded the execution deadline.",
      },
      inputLimit: {
        code: "uptimerobot_input_limit",
        message: "UptimeRobot request body exceeded the maximum allowed size.",
      },
      outputLimit: {
        code: "uptimerobot_output_limit",
        message: "UptimeRobot response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "uptimerobot_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "UptimeRobot write failed over the network; inspect existing monitors before retrying."
            : "UptimeRobot read failed over the network.",
        serverErrorMessage:
          "UptimeRobot returned a server error during a write; inspect existing monitors before retrying.",
        interruptedMessage:
          "UptimeRobot write was interrupted; inspect existing monitors before retrying.",
        unparseableWriteMessage:
          "UptimeRobot write returned an unparseable response; inspect existing monitors before retrying.",
      },
      invalidResponse: {
        code: "uptimerobot_invalid_response",
        message: "UptimeRobot returned an invalid JSON response.",
      },
      httpError: uptimerobotHttpError,
    },
  });

  async function callRead(path: string, payload: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const response = await transport.send({
      method: "GET",
      path,
      jsonBody: payload,
    });
    const sanitized = transport.sanitize(response.body);
    const obj = asObject(sanitized, path);
    checkStat(obj, false, path);
    return obj;
  }

  async function callWrite(path: string, payload: Record<string, unknown>, action: string): Promise<Record<string, unknown>> {
    const response = await transport.send({
      method: "POST",
      path,
      jsonBody: payload,
    });
    return requireWriteMonitor(transport.sanitize(response.body), action);
  }

  async function probe() {
    const obj = await callRead("/getAccountDetails");
    const account = asObject(obj.account, "account details");
    return {
      ok: true,
      account: {
        userId: account.user_id ?? null,
        email: account.email ?? null,
        monitorLimit: account.monitor_limit ?? null,
        upMonitors: account.up_monitors ?? null,
        downMonitors: account.down_monitors ?? null,
        pausedMonitors: account.paused_monitors ?? null,
        totalMonitors: account.total_monitors_count ?? null,
      },
    };
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const op = uptimerobotOperations.find((entry) => entry.name === name);
    if (!op) throw notFound(`Unknown UptimeRobot tool: ${name}`);

    const parsed = op.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw unprocessable(
        issue ? `${issue.path.join(".") || "arguments"}: ${issue.message}` : "Invalid UptimeRobot arguments.",
      );
    }
    const args = parsed.data as Record<string, unknown>;

    switch (name) {
      case "uptimerobot_get_account_details": {
        return probe();
      }
      case "uptimerobot_list_monitors": {
        const payload: Record<string, unknown> = {};
        if (Array.isArray(args.monitorIds)) payload.monitors = args.monitorIds.join("-");
        if (typeof args.search === "string") payload.search = args.search;
        if (Array.isArray(args.statuses)) payload.statuses = args.statuses.join("-");
        if (Array.isArray(args.types)) payload.types = args.types.join("-");
        if (args.logs === true) payload.logs = 1;
        if (typeof args.limit === "number") payload.limit = args.limit;
        if (typeof args.offset === "number") payload.offset = args.offset;
        const obj = await callRead("/getMonitors", payload);
        const monitors = asArray(obj.monitors, "monitors").map(stripMonitorSecrets);
        return {
          pagination: obj.pagination ?? null,
          count: monitors.length,
          monitors,
        };
      }
      case "uptimerobot_list_alert_contacts": {
        const payload: Record<string, unknown> = {};
        if (typeof args.limit === "number") payload.limit = args.limit;
        if (typeof args.offset === "number") payload.offset = args.offset;
        const obj = await callRead("/getAlertContacts", payload);
        const alertContacts = asArray(obj.alert_contacts, "alert contacts");
        return {
          total: typeof obj.total === "number" ? obj.total : alertContacts.length,
          count: alertContacts.length,
          alertContacts,
        };
      }
      case "uptimerobot_list_status_pages": {
        const payload: Record<string, unknown> = {};
        if (typeof args.limit === "number") payload.limit = args.limit;
        if (typeof args.offset === "number") payload.offset = args.offset;
        const obj = await callRead("/getPSPs", payload);
        const statusPages = asArray(obj.psps, "status pages");
        return {
          pagination: obj.pagination ?? null,
          count: statusPages.length,
          statusPages,
        };
      }
      case "uptimerobot_create_monitor": {
        const payload: Record<string, unknown> = {
          friendly_name: args.friendlyName,
          url: args.url,
          type: args.type,
        };
        if (typeof args.interval === "number") payload.interval = args.interval;
        if (typeof args.timeout === "number") payload.timeout = args.timeout;
        const monitor = await callWrite("/newMonitor", payload, "create_monitor");
        return { monitor };
      }
      case "uptimerobot_edit_monitor": {
        const payload: Record<string, unknown> = { id: args.id };
        if (typeof args.friendlyName === "string") payload.friendly_name = args.friendlyName;
        if (typeof args.url === "string") payload.url = args.url;
        if (typeof args.status === "number") payload.status = args.status;
        if (typeof args.interval === "number") payload.interval = args.interval;
        if (typeof args.timeout === "number") payload.timeout = args.timeout;
        const monitor = await callWrite("/editMonitor", payload, "edit_monitor");
        return { monitor };
      }
      case "uptimerobot_delete_monitor": {
        const monitor = await callWrite("/deleteMonitor", { id: args.id }, "delete_monitor");
        return { monitor };
      }
      default:
        throw notFound(`Unknown UptimeRobot tool: ${name}`);
    }
  }

  return { probe, invoke };
}
