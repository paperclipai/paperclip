import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { TOGGL_API_URL, togglOperations } from "./catalog.js";

export {
  TOGGL_API_URL,
  TOGGL_METHOD,
  TOGGL_TOOLS,
  isCurrentTogglCatalogEntry,
  isTogglConnection,
  togglRisk,
} from "./catalog.js";

export type TogglRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

export function togglClient(
  headers: Record<string, string>,
  request: TogglRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: TOGGL_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "toggl_credential_missing",
        message: "Reconnect Toggl Track to restore its API token.",
      },
      invalidEndpoint: { code: "toggl_invalid_endpoint", message: "Unexpected Toggl Track endpoint." },
      deadlineExceeded: { code: "toggl_deadline_exceeded", message: "The Toggl Track request timed out." },
      inputLimit: { code: "toggl_input_limit", message: "The Toggl Track request exceeds 4 MiB." },
      outputLimit: { code: "toggl_output_limit", message: "Toggl Track's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "toggl_outcome_unknown",
        transportMessage: () => "Toggl Track did not return a result. Inspect projects or tags before retrying.",
        serverErrorMessage: "Toggl Track reported an error after this write. Inspect projects or tags before retrying.",
        interruptedMessage: "Toggl Track's response was interrupted.",
        unparseableWriteMessage: "Toggl Track returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "toggl_invalid_response", message: "Toggl Track returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "toggl_request_failed",
          status === 401 || status === 403
            ? "Toggl Track denied access. Check your scoped API token (`toggl_sk_...`) and reconnect."
            : status === 404
              ? "Toggl Track could not find the requested organization, workspace, or project."
              : status === 429
                ? "Toggl Track rate limited this request. Wait before retrying."
                : "Toggl Track could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function expectObject(body: unknown, label: string, isWrite = false): Record<string, unknown> {
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw failure(
        502,
        isWrite ? "toggl_outcome_unknown" : "toggl_invalid_response",
        isWrite
          ? `Toggl Track returned an incomplete ${label} write response. Inspect existing records before retrying.`
          : `Toggl Track did not return a valid ${label} object.`,
      );
    }
    const obj = body as Record<string, unknown>;
    if (isWrite && typeof obj.id !== "number" && (typeof obj.id !== "string" || obj.id.length === 0)) {
      throw failure(
        502,
        "toggl_outcome_unknown",
        `Toggl Track returned an incomplete ${label} write response without an ID. Inspect existing records before retrying.`,
      );
    }
    return obj;
  }

  function expectPagedData(body: unknown, label: string): { data: unknown[]; page: unknown; perPage: unknown } {
    const obj = expectObject(body, label);
    if (!Array.isArray(obj.data)) {
      throw failure(502, "toggl_invalid_response", `Toggl Track did not return a valid ${label} list.`);
    }
    return { data: obj.data, page: obj.page ?? 1, perPage: obj.per_page ?? 20 };
  }

  async function probe() {
    const res = await transport.send({ path: "/users/me/settings", method: "GET" });
    const settings = expectObject(res.body, "user settings");
    return sanitize({
      status: "ok",
      currentWorkspaceId: settings.current_workspace_id,
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = togglOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "toggl_tool_not_found", "Toggl Track action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) {
      throw failure(422, "toggl_arguments_invalid", parsed.error.issues.map((i) => i.message).join("; "));
    }
    const args = record(parsed.data);

    switch (name) {
      case "toggl_get_user_settings": {
        const res = await transport.send({ path: "/users/me/settings", method: "GET" });
        return sanitize(expectObject(res.body, "user settings"));
      }
      case "toggl_list_organizations": {
        const res = await transport.send({ path: "/organizations", method: "GET" });
        if (!Array.isArray(res.body)) {
          throw failure(502, "toggl_invalid_response", "Toggl Track did not return a valid organizations list.");
        }
        return sanitize({ organizations: res.body, count: res.body.length });
      }
      case "toggl_get_workspace_settings": {
        const workspaceId = args.workspaceId as string;
        const res = await transport.send({ path: `/workspaces/${workspaceId}/settings`, method: "GET" });
        return sanitize(expectObject(res.body, "workspace settings"));
      }
      case "toggl_list_projects": {
        const organizationId = args.organizationId as string;
        const workspaceId = args.workspaceId as string;
        const res = await transport.send({
          path: `/organizations/${organizationId}/workspaces/${workspaceId}/projects`,
          method: "GET",
          query: { page: args.page ?? 1, per_page: args.perPage ?? 20 },
        });
        const paged = expectPagedData(res.body, "projects");
        return sanitize({ projects: paged.data, count: paged.data.length, page: paged.page, perPage: paged.perPage });
      }
      case "toggl_get_project": {
        const organizationId = args.organizationId as string;
        const workspaceId = args.workspaceId as string;
        const projectId = args.projectId as string;
        const res = await transport.send({
          path: `/organizations/${organizationId}/workspaces/${workspaceId}/projects/${projectId}`,
          method: "GET",
        });
        return sanitize(expectObject(res.body, "project"));
      }
      case "toggl_list_tags": {
        const workspaceId = args.workspaceId as string;
        const res = await transport.send({
          path: `/workspaces/${workspaceId}/tags`,
          method: "GET",
          query: { page: args.page ?? 1, per_page: args.perPage ?? 20 },
        });
        const paged = expectPagedData(res.body, "tags");
        return sanitize({ tags: paged.data, count: paged.data.length, page: paged.page, perPage: paged.perPage });
      }
      case "toggl_list_clients": {
        const workspaceId = args.workspaceId as string;
        const res = await transport.send({
          path: `/workspaces/${workspaceId}/clients`,
          method: "GET",
          query: { page: args.page ?? 1, per_page: args.perPage ?? 20 },
        });
        const paged = expectPagedData(res.body, "clients");
        return sanitize({ clients: paged.data, count: paged.data.length, page: paged.page, perPage: paged.perPage });
      }
      case "toggl_create_project": {
        const organizationId = args.organizationId as string;
        const workspaceId = args.workspaceId as string;
        const jsonBody: Record<string, unknown> = { name: args.name };
        if (args.color !== undefined) jsonBody.color = args.color;
        if (args.description !== undefined) jsonBody.description = args.description;
        if (args.active !== undefined) jsonBody.active = args.active;
        if (args.private !== undefined) jsonBody.private = args.private;
        if (args.billable !== undefined) jsonBody.billable = args.billable;
        const res = await transport.send({
          path: `/organizations/${organizationId}/workspaces/${workspaceId}/projects`,
          method: "POST",
          jsonBody,
        });
        return sanitize(expectObject(res.body, "project", true));
      }
      case "toggl_create_tag": {
        const workspaceId = args.workspaceId as string;
        const res = await transport.send({
          path: `/workspaces/${workspaceId}/tags`,
          method: "POST",
          jsonBody: { name: args.name },
        });
        return sanitize(expectObject(res.body, "tag", true));
      }
      default:
        throw failure(404, "toggl_tool_not_found", "Toggl Track action not found.");
    }
  }

  return { probe, invoke };
}
