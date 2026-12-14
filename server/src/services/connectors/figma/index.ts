import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { FIGMA_API_URL, figmaOperations } from "./catalog.js";
export { FIGMA_API_URL, FIGMA_METHOD, FIGMA_TOOLS, figmaRisk, isCurrentFigmaCatalogEntry, isFigmaConnection } from "./catalog.js";

export type FigmaRequest = GovernedRestRequest;

const MAX_BYTES = 8 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const userFields = ["id", "handle", "email", "img_url"];

export function figmaClient(
  headers: Record<string, string>,
  request: FigmaRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "figma_credential_missing",
    message: "Reconnect Figma to restore its Personal Access Token.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);

  const figmaRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoingHeaders[k] = v;
      }
    }
    outgoingHeaders["X-Figma-Token"] = token;
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: figmaRequest,
    baseUrl: FIGMA_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "figma_invalid_endpoint", message: "Unexpected Figma endpoint." },
      deadlineExceeded: { code: "figma_deadline_exceeded", message: "The Figma request timed out." },
      inputLimit: { code: "figma_input_limit", message: "The Figma request exceeds 8 MiB." },
      outputLimit: { code: "figma_output_limit", message: "Figma's response exceeded 8 MiB. Pass a smaller depth parameter." },
      outcomeUnknown: {
        code: "figma_outcome_unknown",
        transportMessage: () => "Figma did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Figma reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Figma's response was interrupted.",
        unparseableWriteMessage: "Figma returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "figma_invalid_response", message: "Figma returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "figma_request_failed",
          status === 401 || status === 403
            ? "Figma denied access. Check your Personal Access Token scopes and expiration, then reconnect."
            : status === 429
              ? "Figma rate limited this request. Wait before retrying."
              : status === 404
                ? "Figma could not find the requested file, node, or project."
                : "Figma could not complete this operation. Check the arguments and retry.",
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
    const me = record(await send("/me"));
    if (typeof me.id !== "string" || !me.id) {
      throw failure(502, "figma_invalid_response", "Figma did not return a valid user profile.");
    }
    return sanitize(pick(me, userFields));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = figmaOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "figma_tool_not_found", "Figma action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "figma_arguments_invalid", "Invalid Figma action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "figma_get_me":
        result = pick(await send("/me"), userFields);
        break;
      case "figma_get_file": {
        const file = record(await send(`/files/${encodeURIComponent(String(args.fileKey))}`, "GET", undefined, {
          depth: args.depth ?? 2,
        }));
        result = pick(file, ["name", "lastModified", "version", "role", "editorType", "thumbnailUrl", "document"]);
        break;
      }
      case "figma_get_file_nodes": {
        const ids = (args.ids as string[]).join(",");
        const nodes = record(await send(`/files/${encodeURIComponent(String(args.fileKey))}/nodes`, "GET", undefined, {
          ids,
          ...(args.depth !== undefined ? { depth: args.depth } : {}),
        }));
        result = pick(nodes, ["name", "lastModified", "version", "nodes"]);
        break;
      }
      case "figma_get_file_comments": {
        const value = record(await send(`/files/${encodeURIComponent(String(args.fileKey))}/comments`));
        result = { comments: Array.isArray(value.comments) ? value.comments : [] };
        break;
      }
      case "figma_post_comment": {
        const created = await send(`/files/${encodeURIComponent(String(args.fileKey))}/comments`, "POST", {
          message: args.message,
          ...(args.commentId ? { comment_id: args.commentId } : {}),
        });
        result = pick(created, ["id", "file_key", "parent_id", "message", "created_at", "user"]);
        break;
      }
      case "figma_get_file_versions": {
        const value = record(await send(`/files/${encodeURIComponent(String(args.fileKey))}/versions`));
        result = { versions: Array.isArray(value.versions) ? value.versions : [] };
        break;
      }
      case "figma_get_images": {
        const ids = (args.ids as string[]).join(",");
        const value = record(await send(`/images/${encodeURIComponent(String(args.fileKey))}`, "GET", undefined, {
          ids,
          format: args.format ?? "png",
          scale: args.scale ?? 1,
        }));
        result = pick(value, ["err", "images"]);
        break;
      }
      case "figma_get_project_files": {
        const value = record(await send(`/projects/${encodeURIComponent(String(args.projectId))}/files`));
        result = pick(value, ["name", "files"]);
        break;
      }
      default:
        throw failure(404, "figma_tool_not_found", "Figma action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
