import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { grafanaOperations, normalizeGrafanaBaseUrl } from "./catalog.js";
export {
  GRAFANA_METHOD,
  GRAFANA_TOOLS,
  GRAFANA_URL_RE,
  grafanaRisk,
  isCurrentGrafanaCatalogEntry,
  isGrafanaConnection,
  normalizeGrafanaBaseUrl,
} from "./catalog.js";

export type GrafanaRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const requireArray = (value: unknown, resource: string): unknown[] => {
  if (!Array.isArray(value)) {
    throw failure(502, "grafana_invalid_response", `Grafana did not return a valid ${resource} list.`);
  }
  return value;
};
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const datasourceFields = ["id", "uid", "orgId", "name", "type", "typeName", "access", "url", "isDefault", "readOnly"];

export function grafanaClient(
  headers: Record<string, string>,
  request: GrafanaRequest,
  baseUrlInput: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const baseUrl = normalizeGrafanaBaseUrl(baseUrlInput);
  if (!baseUrl) {
    throw failure(400, "grafana_invalid_endpoint", "Grafana stack URL must match https://<stack>.grafana.net/api.");
  }

  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "grafana_credential_missing",
        message: "Reconnect Grafana to restore its Service Account token.",
      },
      invalidEndpoint: { code: "grafana_invalid_endpoint", message: "Unexpected Grafana endpoint." },
      deadlineExceeded: { code: "grafana_deadline_exceeded", message: "The Grafana request timed out." },
      inputLimit: { code: "grafana_input_limit", message: "The Grafana request exceeds 4 MiB." },
      outputLimit: { code: "grafana_output_limit", message: "Grafana's response exceeded 4 MiB. Pass a smaller limit parameter." },
      outcomeUnknown: {
        code: "grafana_outcome_unknown",
        transportMessage: () => "Grafana did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Grafana reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Grafana's response was interrupted.",
        unparseableWriteMessage: "Grafana returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "grafana_invalid_response", message: "Grafana returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 412, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "grafana_request_failed",
          status === 401 || status === 403
            ? "Grafana denied access. Check your Service Account token role and permissions, then reconnect."
            : status === 429
              ? "Grafana rate limited this request. Wait before retrying."
              : status === 404
                ? "Grafana could not find the requested dashboard, folder, or resource."
                : "Grafana could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function send(
    path: string,
    method: "GET" | "POST" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function probe() {
    const folders = await send("/folders");
    if (!Array.isArray(folders)) {
      throw failure(502, "grafana_invalid_response", "Grafana did not return a valid folders list.");
    }
    return sanitize({
      stackUrl: baseUrl,
      folderCount: folders.length,
      folders: folders.slice(0, 10),
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = grafanaOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "grafana_tool_not_found", "Grafana action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "grafana_arguments_invalid", "Invalid Grafana action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "grafana_list_folders": {
        const folders = requireArray(await send("/folders", "GET", undefined, {
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.page !== undefined ? { page: args.page } : {}),
        }), "folders");
        result = { folders };
        break;
      }
      case "grafana_search": {
        const searchParams = new URLSearchParams();
        if (typeof args.query === "string") searchParams.set("query", args.query);
        if (typeof args.type === "string") searchParams.set("type", args.type);
        if (typeof args.starred === "boolean") searchParams.set("starred", String(args.starred));
        if (typeof args.limit === "number") searchParams.set("limit", String(args.limit));
        if (typeof args.page === "number") searchParams.set("page", String(args.page));
        if (Array.isArray(args.tag)) {
          for (const t of args.tag) searchParams.append("tag", String(t));
        }
        if (Array.isArray(args.folderUIDs)) {
          for (const u of args.folderUIDs) searchParams.append("folderUIDs", String(u));
        }
        const qs = searchParams.toString();
        const items = requireArray(await send(qs ? `/search?${qs}` : "/search"), "search");
        result = { items };
        break;
      }
      case "grafana_get_dashboard": {
        result = record(await send(`/dashboards/uid/${encodeURIComponent(String(args.uid))}`));
        break;
      }
      case "grafana_list_datasources": {
        const sources = requireArray(await send("/datasources"), "datasources");
        result = {
          datasources: sources.map(s => pick(s, datasourceFields)),
        };
        break;
      }
      case "grafana_list_annotations": {
        const searchParams = new URLSearchParams();
        if (typeof args.dashboardUID === "string") searchParams.set("dashboardUID", args.dashboardUID);
        if (typeof args.from === "number") searchParams.set("from", String(args.from));
        if (typeof args.to === "number") searchParams.set("to", String(args.to));
        if (typeof args.limit === "number") searchParams.set("limit", String(args.limit));
        if (Array.isArray(args.tags)) {
          for (const t of args.tags) searchParams.append("tags", String(t));
        }
        const qs = searchParams.toString();
        const annotations = requireArray(await send(qs ? `/annotations?${qs}` : "/annotations"), "annotations");
        result = { annotations };
        break;
      }
      case "grafana_list_alert_rules": {
        const rules = requireArray(await send("/v1/provisioning/alert-rules"), "alert rules");
        result = { rules };
        break;
      }
      case "grafana_list_firing_alerts": {
        const alerts = requireArray(await send("/alertmanager/grafana/api/v2/alerts"), "alerts");
        result = { alerts };
        break;
      }
      case "grafana_create_folder": {
        result = record(await send("/folders", "POST", args));
        break;
      }
      case "grafana_create_annotation": {
        result = record(await send("/annotations", "POST", args));
        break;
      }
      case "grafana_save_dashboard": {
        result = record(await send("/dashboards/db", "POST", args));
        break;
      }
      default:
        throw failure(404, "grafana_tool_not_found", "Grafana action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
