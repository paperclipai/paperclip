import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { DATADOG_API_URL, DATADOG_SITES, datadogOperations, datadogSiteSchema } from "./catalog.js";
export {
  DATADOG_API_URL,
  DATADOG_METHOD,
  DATADOG_SITES,
  DATADOG_TOOLS,
  datadogRisk,
  isCurrentDatadogCatalogEntry,
  isDatadogConnection,
} from "./catalog.js";

export type DatadogRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const READ_POST_OVERRIDE_HEADER = "x-paperclip-datadog-read-post";
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

function redactSecretsDeep(value: unknown, secrets: string[]): unknown {
  const redactString = (text: string): string => {
    let out = text;
    for (const secret of secrets) {
      if (secret) out = out.split(secret).join("[REDACTED]");
    }
    return out;
  };
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) return value.map(item => redactSecretsDeep(item, secrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out[redactString(key)] = redactSecretsDeep(entry, secrets);
    }
    return out;
  }
  return value;
}

const dashboardSummaryFields = ["id", "title", "description", "layout_type", "url", "author_handle", "created_at", "modified_at", "is_read_only"];
const monitorFields = ["id", "name", "type", "query", "message", "tags", "overall_state", "priority", "created", "modified", "options"];

function parseDatadogCredentials(rawToken: string): { apiKey: string; appKey: string } {
  const idx = rawToken.indexOf(":");
  if (idx <= 0 || idx === rawToken.length - 1 || rawToken.includes(":", idx + 1)) {
    throw failure(
      422,
      "datadog_credential_format_invalid",
      "Provide Datadog credentials as <DD_API_KEY>:<DD_APPLICATION_KEY>.",
    );
  }
  const apiKey = rawToken.slice(0, idx).trim();
  const appKey = rawToken.slice(idx + 1).trim();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(apiKey) || !/^[A-Za-z0-9_-]{16,128}$/.test(appKey)) {
    throw failure(
      422,
      "datadog_credential_format_invalid",
      "Datadog API key and Application key must be valid alphanumeric tokens separated by a colon.",
    );
  }
  return { apiKey, appKey };
}

function resolveDatadogBaseUrl(configuredSite: unknown): string {
  if (configuredSite === undefined || configuredSite === null || configuredSite === "") {
    return DATADOG_API_URL;
  }
  const parsed = datadogSiteSchema.safeParse(configuredSite);
  if (!parsed.success) {
    throw failure(422, "datadog_invalid_site", "Unsupported Datadog site. Use datadoghq.com, us3.datadoghq.com, us5.datadoghq.com, datadoghq.eu, or ap1.datadoghq.com.");
  }
  return DATADOG_SITES[parsed.data];
}

export function datadogClient(
  headers: Record<string, string>,
  request: DatadogRequest,
  configuredSite?: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "datadog_credential_missing",
    message: "Reconnect Datadog to restore its API key and Application key.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);
  const { apiKey, appKey } = parseDatadogCredentials(token);
  const baseUrl = resolveDatadogBaseUrl(configuredSite);

  const datadogRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    let method = init.method;
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        const lower = k.toLowerCase();
        if (lower === "authorization") continue;
        if (lower === READ_POST_OVERRIDE_HEADER) {
          method = v;
          continue;
        }
        outgoingHeaders[k] = v;
      }
    }
    outgoingHeaders["DD-API-KEY"] = apiKey;
    outgoingHeaders["DD-APPLICATION-KEY"] = appKey;
    return request(url, { ...init, method, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: datadogRequest,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "datadog_invalid_endpoint", message: "Unexpected Datadog endpoint." },
      deadlineExceeded: { code: "datadog_deadline_exceeded", message: "The Datadog request timed out." },
      inputLimit: { code: "datadog_input_limit", message: "The Datadog request exceeds 4 MiB." },
      outputLimit: { code: "datadog_output_limit", message: "Datadog's response exceeded 4 MiB. Narrow your query or page size." },
      outcomeUnknown: {
        code: "datadog_outcome_unknown",
        transportMessage: () => "Datadog did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Datadog reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Datadog's response was interrupted.",
        unparseableWriteMessage: "Datadog returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "datadog_invalid_response", message: "Datadog returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "datadog_request_failed",
          status === 401 || status === 403
            ? "Datadog denied access. Check your API key, Application key scopes, and Datadog site, then reconnect."
            : status === 429
              ? "Datadog rate limited this request. Wait before retrying."
              : status === 404
                ? "Datadog could not find the requested dashboard, monitor, or resource."
                : "Datadog could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const sanitize = (value: unknown) => redactSecretsDeep(transport.sanitize(value), [apiKey, appKey]);

  async function send(
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
    options: { readOnlyPost?: boolean } = {},
  ): Promise<unknown> {
    const response = await transport.send({
      path,
      method: options.readOnlyPost ? "GET" : method,
      jsonBody: body,
      query,
      headers: options.readOnlyPost ? { [READ_POST_OVERRIDE_HEADER]: "POST" } : undefined,
    });
    return response.body;
  }

  async function probe() {
    const validated = record(await send("/api/v1/validate"));
    if (validated.valid !== true) {
      throw failure(401, "datadog_invalid_credentials", "Datadog rejected the configured API key.");
    }
    return sanitize({ valid: true, site: baseUrl });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = datadogOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "datadog_tool_not_found", "Datadog action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "datadog_arguments_invalid", "Invalid Datadog action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "datadog_validate": {
        const validated = record(await send("/api/v1/validate"));
        result = { valid: validated.valid === true, site: baseUrl };
        break;
      }
      case "datadog_list_dashboards": {
        const query: Record<string, unknown> = {
          count: args.count ?? 25,
          start: args.start ?? 0,
        };
        if (args.filterShared !== undefined) query.filter_shared = args.filterShared;
        const data = record(await send("/api/v1/dashboard", "GET", undefined, query));
        const dashboards = Array.isArray(data.dashboards)
          ? data.dashboards.map(item => pick(item, dashboardSummaryFields))
          : [];
        result = { dashboards, count: dashboards.length };
        break;
      }
      case "datadog_get_dashboard": {
        const data = record(await send(`/api/v1/dashboard/${encodeURIComponent(String(args.dashboardId))}`));
        result = pick(data, [...dashboardSummaryFields, "widgets", "template_variables"]);
        break;
      }
      case "datadog_list_monitors": {
        const query: Record<string, unknown> = {
          page: args.page ?? 0,
          page_size: args.pageSize ?? 25,
        };
        if (args.name) query.name = args.name;
        if (args.tags) query.tags = args.tags;
        if (args.groupStates) query.group_states = args.groupStates;
        const raw = await send("/api/v1/monitor", "GET", undefined, query);
        const monitors = Array.isArray(raw) ? raw.map(item => pick(item, monitorFields)) : [];
        result = { monitors, count: monitors.length };
        break;
      }
      case "datadog_get_monitor": {
        const data = record(await send(`/api/v1/monitor/${encodeURIComponent(String(args.monitorId))}`));
        result = pick(data, monitorFields);
        break;
      }
      case "datadog_create_monitor": {
        const payload: Record<string, unknown> = {
          name: args.name,
          type: args.type,
          query: args.query,
        };
        if (args.message !== undefined) payload.message = args.message;
        if (args.tags !== undefined) payload.tags = args.tags;
        if (args.priority !== undefined) payload.priority = args.priority;
        const data = record(await send("/api/v1/monitor", "POST", payload));
        result = pick(data, monitorFields);
        break;
      }
      case "datadog_mute_monitor": {
        const payload: Record<string, unknown> = {};
        if (args.scope !== undefined) payload.scope = args.scope;
        if (args.end !== undefined) payload.end = args.end;
        const data = record(await send(`/api/v1/monitor/${encodeURIComponent(String(args.monitorId))}/mute`, "POST", payload));
        result = pick(data, monitorFields);
        break;
      }
      case "datadog_query_metrics": {
        const data = record(await send("/api/v1/query", "GET", undefined, {
          query: args.query,
          from: args.from,
          to: args.to,
        }));
        result = pick(data, ["status", "query", "from_date", "to_date", "series", "message"]);
        break;
      }
      case "datadog_list_events": {
        const query: Record<string, unknown> = {
          start: args.start,
          end: args.end,
        };
        if (args.priority !== undefined) query.priority = args.priority;
        if (args.tags !== undefined) query.tags = args.tags;
        if (args.unaggregated !== undefined) query.unaggregated = args.unaggregated;
        const data = record(await send("/api/v1/events", "GET", undefined, query));
        const events = Array.isArray(data.events) ? data.events : [];
        result = { events, count: events.length };
        break;
      }
      case "datadog_create_event": {
        const payload: Record<string, unknown> = {
          title: args.title,
          text: args.text,
          alert_type: args.alertType ?? "info",
          priority: args.priority ?? "normal",
        };
        if (args.tags !== undefined) payload.tags = args.tags;
        const data = record(await send("/api/v1/events", "POST", payload));
        result = pick(data, ["status", "event"]);
        break;
      }
      case "datadog_search_logs": {
        const payload = {
          filter: {
            query: args.query ?? "*",
            from: args.from ?? "now-1h",
            to: args.to ?? "now",
          },
          sort: args.sort ?? "-timestamp",
          page: {
            limit: args.limit ?? 25,
          },
        };
        const data = record(await send("/api/v2/logs/events/search", "POST", payload, {}, { readOnlyPost: true }));
        const logs = Array.isArray(data.data) ? data.data : [];
        result = { data: logs, count: logs.length, meta: data.meta };
        break;
      }
      case "datadog_list_hosts": {
        const query: Record<string, unknown> = {
          count: args.count ?? 25,
          start: args.start ?? 0,
        };
        if (args.filter) query.filter = args.filter;
        const data = record(await send("/api/v1/hosts", "GET", undefined, query));
        const hostList = Array.isArray(data.host_list) ? data.host_list : [];
        result = {
          host_list: hostList,
          total_returned: data.total_returned ?? hostList.length,
          total_matching: data.total_matching ?? hostList.length,
        };
        break;
      }
      default:
        throw failure(404, "datadog_tool_not_found", "Datadog action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
