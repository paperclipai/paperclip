import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { ZEPLIN_API_URL, zeplinOperations } from "./catalog.js";
export {
  ZEPLIN_API_URL,
  ZEPLIN_METHOD,
  ZEPLIN_TOOLS,
  zeplinRisk,
  isCurrentZeplinCatalogEntry,
  isZeplinConnection,
} from "./catalog.js";

export type ZeplinRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw failure(502, "zeplin_invalid_response", "Zeplin returned an invalid list response.");
  return value;
}

export function zeplinClient(
  headers: Record<string, string>,
  request: ZeplinRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: ZEPLIN_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "zeplin_credential_missing",
        message: "Reconnect Zeplin to restore its Personal Access Token.",
      },
      invalidEndpoint: { code: "zeplin_invalid_endpoint", message: "Unexpected Zeplin endpoint." },
      deadlineExceeded: {
        code: "zeplin_deadline_exceeded",
        message: "The Zeplin request timed out. A submitted operation may still complete; inspect its state before retrying.",
      },
      inputLimit: { code: "zeplin_input_limit", message: "The Zeplin request exceeds 4 MiB." },
      outputLimit: { code: "zeplin_output_limit", message: "Zeplin's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "zeplin_outcome_unknown",
        transportMessage: () => "Zeplin did not return a result. A submitted operation may still complete; inspect its state before retrying.",
        serverErrorMessage: "Zeplin reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "Zeplin's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "Zeplin returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "zeplin_invalid_response", message: "Zeplin returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "zeplin_request_failed",
          status === 401 || status === 403
            ? "Zeplin denied access. Check your Personal Access Token, then reconnect."
            : status === 429
              ? "Zeplin rate limited this request. Wait before retrying."
              : status === 404
                ? "Zeplin could not find the requested project, screen, or resource."
                : "Zeplin could not complete this operation. Check the arguments and resource state before retrying.",
        );
      },
    },
  });

  const { sanitize } = transport;

  function queryFrom(args: Record<string, unknown>, keys: string[]): Record<string, unknown> {
    const query: Record<string, unknown> = {};
    for (const key of keys) {
      if (args[key] !== undefined) query[key] = args[key];
    }
    return query;
  }

  async function probe() {
    const response = await transport.send({ path: "/users/me", method: "GET" });
    const me = record(response.body);
    if (typeof me.id !== "string" || !me.id) {
      throw failure(502, "zeplin_invalid_response", "Zeplin did not return a valid user profile.");
    }
    return sanitize({ id: me.id, username: me.username ?? null, email: me.email ?? null });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = zeplinOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "zeplin_tool_not_found", "Zeplin action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "zeplin_arguments_invalid", "Invalid Zeplin action arguments.");
    const args = record(parsed.data);

    switch (name) {
      case "zeplin_get_current_user": {
        const response = await transport.send({ path: "/users/me", method: "GET" });
        const me = record(response.body);
        if (typeof me.id !== "string" || !me.id) {
          throw failure(502, "zeplin_invalid_response", "Zeplin did not return a valid user profile.");
        }
        return sanitize(me);
      }
      case "zeplin_list_projects": {
        const response = await transport.send({
          path: "/projects",
          method: "GET",
          query: queryFrom(args, ["status", "limit", "offset"]),
        });
        const projects = asArray(response.body);
        return sanitize({ count: projects.length, projects });
      }
      case "zeplin_get_project": {
        const projectId = String(args.projectId);
        const response = await transport.send({ path: `/projects/${projectId}`, method: "GET" });
        const project = record(response.body);
        if (typeof project.id !== "string" || !project.id) {
          throw failure(502, "zeplin_invalid_response", "Zeplin did not return a valid project.");
        }
        return sanitize({ project });
      }
      case "zeplin_list_screens": {
        const projectId = String(args.projectId);
        const response = await transport.send({
          path: `/projects/${projectId}/screens`,
          method: "GET",
          query: queryFrom(args, ["sort", "limit", "offset"]),
        });
        const screens = asArray(response.body);
        return sanitize({ count: screens.length, screens });
      }
      case "zeplin_get_screen": {
        const projectId = String(args.projectId);
        const screenId = String(args.screenId);
        const response = await transport.send({ path: `/projects/${projectId}/screens/${screenId}`, method: "GET" });
        const screen = record(response.body);
        if (typeof screen.id !== "string" || !screen.id) {
          throw failure(502, "zeplin_invalid_response", "Zeplin did not return a valid screen.");
        }
        return sanitize({ screen });
      }
      case "zeplin_list_components": {
        const projectId = String(args.projectId);
        const response = await transport.send({
          path: `/projects/${projectId}/components`,
          method: "GET",
          query: queryFrom(args, ["limit", "offset"]),
        });
        const components = asArray(response.body);
        return sanitize({ count: components.length, components });
      }
      case "zeplin_list_styleguides": {
        const response = await transport.send({
          path: "/styleguides",
          method: "GET",
          query: queryFrom(args, ["status", "limit", "offset"]),
        });
        const styleguides = asArray(response.body);
        return sanitize({ count: styleguides.length, styleguides });
      }
      case "zeplin_create_screen_note": {
        const projectId = String(args.projectId);
        const screenId = String(args.screenId);
        const payload: Record<string, unknown> = {
          content: String(args.content),
          position: record(args.position),
        };
        if (typeof args.color === "string") payload.color = args.color;
        const response = await transport.send({
          path: `/projects/${projectId}/screens/${screenId}/notes`,
          method: "POST",
          jsonBody: payload,
        });
        const note = record(response.body);
        if (typeof note.id !== "string" || !note.id) {
          throw failure(
            502,
            "zeplin_outcome_unknown",
            "Zeplin returned an incomplete response after creating the screen note. Inspect the screen before retrying.",
          );
        }
        return sanitize({ note });
      }
      default:
        throw failure(404, "zeplin_tool_not_found", "Zeplin action not found.");
    }
  }

  return { probe, invoke };
}
