import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { INSTATUS_API_URL, instatusOperations } from "./catalog.js";
export {
  INSTATUS_API_URL,
  INSTATUS_METHOD,
  INSTATUS_TOOLS,
  instatusRisk,
  isCurrentInstatusCatalogEntry,
  isInstatusConnection,
} from "./catalog.js";

export type InstatusRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));
const compact = (obj: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(obj).filter(([, value]) => value !== undefined));

const pageFields = ["id", "name", "subdomain", "pageType", "status", "customDomain", "websiteUrl", "published", "createdAt", "updatedAt"];
const componentFields = ["id", "name", "description", "status", "internalStatus", "order", "showUptime", "siteId", "createdAt", "updatedAt", "archivedAt"];
const incidentFields = ["id", "name", "status", "impact", "started", "resolved", "createdAt", "updatedAt", "url"];
const maintenanceFields = ["id", "name", "status", "start", "duration", "createdAt", "updatedAt"];

function projectIncidentComponents(raw: unknown): Array<Record<string, unknown> | string> | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.map((entry) => {
    if (typeof entry === "string") return entry;
    return pick(entry, ["id", "name", "status"]);
  });
}

function projectIncident(raw: Record<string, unknown>): Record<string, unknown> {
  const components = projectIncidentComponents(raw.components);
  return {
    ...pick(raw, incidentFields),
    ...(components !== undefined ? { components } : {}),
  };
}

function expectIdList(body: unknown, label: string, fields: string[]): Array<Record<string, unknown>> {
  if (!Array.isArray(body)) {
    throw failure(502, "instatus_invalid_response", `Instatus did not return a valid ${label} list.`);
  }
  return body.map((item) => {
    const obj = record(item);
    if (typeof obj.id !== "string" || !obj.id.trim()) {
      throw failure(502, "instatus_invalid_response", `Instatus returned a ${label} entry without a valid id.`);
    }
    return pick(obj, fields);
  });
}

export function instatusClient(
  headers: Record<string, string>,
  request: InstatusRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: INSTATUS_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "instatus_credential_missing",
        message: "Reconnect Instatus to restore its API key.",
      },
      invalidEndpoint: { code: "instatus_invalid_endpoint", message: "Unexpected Instatus endpoint." },
      deadlineExceeded: { code: "instatus_deadline_exceeded", message: "The Instatus request timed out." },
      inputLimit: { code: "instatus_input_limit", message: "The Instatus request exceeds 4 MiB." },
      outputLimit: { code: "instatus_output_limit", message: "Instatus's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "instatus_outcome_unknown",
        transportMessage: () => "Instatus did not return a result. Inspect the status page before retrying to avoid duplicate incidents or updates.",
        serverErrorMessage: "Instatus reported an upstream error after this write. Inspect the status page before retrying.",
        interruptedMessage: "Instatus's response was interrupted. Inspect the status page before retrying.",
        unparseableWriteMessage: "Instatus returned an unreadable response after the write was submitted. Inspect the status page before retrying.",
      },
      invalidResponse: { code: "instatus_invalid_response", message: "Instatus returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "instatus_request_failed",
          status === 401 || status === 403
            ? "Instatus denied access. Check your API key and role permissions, then reconnect."
            : status === 429
              ? "Instatus rate limited this request. Wait before retrying."
              : "Instatus could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function sendWrite(path: string, method: "POST" | "PUT", jsonBody: Record<string, unknown>): Promise<Record<string, unknown>> {
    try {
      const response = await transport.send({ path, method, jsonBody });
      const body = record(response.body);
      if (typeof body.id !== "string" || !body.id.trim()) {
        throw failure(
          502,
          "instatus_outcome_unknown",
          "Instatus did not confirm the written resource ID. Inspect the status page before retrying.",
        );
      }
      return body;
    } catch (err) {
      if (err instanceof HttpError && err.status === 504) {
        throw failure(
          504,
          "instatus_outcome_unknown",
          "The Instatus write request timed out before confirmation. Inspect the status page before retrying to avoid duplicates.",
        );
      }
      throw err;
    }
  }

  async function probe() {
    const response = await transport.send({ path: "/v2/pages", method: "GET", query: { page: 1, per_page: 20 } });
    const pages = expectIdList(response.body, "pages", pageFields);
    return sanitize({ pages, count: pages.length });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = instatusOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "instatus_tool_not_found", "Instatus action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "instatus_arguments_invalid", "Invalid Instatus action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "instatus_list_pages": {
        const query = compact({ page: args.page, per_page: args.perPage });
        const response = await transport.send({ path: "/v2/pages", method: "GET", query });
        const pages = expectIdList(response.body, "pages", pageFields);
        result = { pages };
        break;
      }
      case "instatus_list_components": {
        const response = await transport.send({ path: `/v1/${encodeURIComponent(String(args.pageId))}/components`, method: "GET" });
        const components = expectIdList(response.body, "components", componentFields);
        result = { components };
        break;
      }
      case "instatus_list_incidents": {
        const query = compact({ page: args.page, per_page: args.perPage });
        const response = await transport.send({ path: `/v1/${encodeURIComponent(String(args.pageId))}/incidents`, method: "GET", query });
        if (!Array.isArray(response.body)) {
          throw failure(502, "instatus_invalid_response", "Instatus did not return a valid incidents list.");
        }
        const incidents = response.body.map((item) => {
          const obj = record(item);
          if (typeof obj.id !== "string" || !obj.id.trim()) {
            throw failure(502, "instatus_invalid_response", "Instatus returned an incidents entry without a valid id.");
          }
          return projectIncident(obj);
        });
        result = { incidents };
        break;
      }
      case "instatus_get_incident": {
        const response = await transport.send({
          path: `/v1/${encodeURIComponent(String(args.pageId))}/incidents/${encodeURIComponent(String(args.incidentId))}`,
          method: "GET",
        });
        const incident = record(response.body);
        if (typeof incident.id !== "string" || !incident.id.trim()) {
          throw failure(502, "instatus_invalid_response", "Instatus did not return a valid incident object.");
        }
        result = {
          ...projectIncident(incident),
          updates: Array.isArray(incident.updates)
            ? incident.updates.map(u => pick(u, ["id", "message", "status", "notify", "started", "createdAt"]))
            : undefined,
        };
        break;
      }
      case "instatus_list_maintenances": {
        const query = compact({ page: args.page, per_page: args.perPage });
        const response = await transport.send({ path: `/v1/${encodeURIComponent(String(args.pageId))}/maintenances`, method: "GET", query });
        const maintenances = expectIdList(response.body, "maintenances", maintenanceFields);
        result = { maintenances };
        break;
      }
      case "instatus_create_incident": {
        const componentIds = Array.isArray(args.components) ? args.components.map(String) : [];
        const payload = compact({
          name: args.name,
          message: args.message,
          status: args.status,
          notify: args.notify ?? false,
          components: componentIds,
          statuses: typeof args.componentStatus === "string"
            ? componentIds.map(id => ({ id, status: args.componentStatus }))
            : undefined,
        });
        const created = await sendWrite(`/v1/${encodeURIComponent(String(args.pageId))}/incidents`, "POST", payload);
        result = projectIncident(created);
        break;
      }
      case "instatus_add_incident_update": {
        const payload = compact({
          message: args.message,
          status: args.status,
          notify: args.notify ?? false,
        });
        const created = await sendWrite(
          `/v1/${encodeURIComponent(String(args.pageId))}/incidents/${encodeURIComponent(String(args.incidentId))}/incident-updates`,
          "POST",
          payload,
        );
        result = pick(created, ["id", "message", "status", "notify", "started", "createdAt"]);
        break;
      }
      case "instatus_update_component_status": {
        const payload = compact({
          status: args.status,
          name: args.name,
          description: args.description,
        });
        const updated = await sendWrite(
          `/v1/${encodeURIComponent(String(args.pageId))}/components/${encodeURIComponent(String(args.componentId))}`,
          "PUT",
          payload,
        );
        result = pick(updated, componentFields);
        break;
      }
      default:
        throw failure(404, "instatus_tool_not_found", "Instatus action not found.");
    }
    return sanitize(result);
  }

  return { probe, invoke };
}
