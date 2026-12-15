import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { DROPBOX_API_URL, dropboxOperations } from "./catalog.js";
export { DROPBOX_API_URL, DROPBOX_METHOD, DROPBOX_TOOLS, dropboxRisk, isCurrentDropboxCatalogEntry, isDropboxConnection } from "./catalog.js";

export type DropboxRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const entryFields = [".tag", "id", "name", "path_lower", "path_display", "size", "client_modified", "server_modified", "rev", "content_hash", "is_downloadable"];

export function dropboxClient(
  headers: Record<string, string>,
  request: DropboxRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl: DROPBOX_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "dropbox_credential_missing",
        message: "Reconnect Dropbox to restore its access token.",
      },
      invalidEndpoint: { code: "dropbox_invalid_endpoint", message: "Unexpected Dropbox endpoint." },
      deadlineExceeded: { code: "dropbox_deadline_exceeded", message: "The Dropbox request timed out." },
      inputLimit: { code: "dropbox_input_limit", message: "The Dropbox request exceeds 4 MiB." },
      outputLimit: { code: "dropbox_output_limit", message: "Dropbox's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "dropbox_outcome_unknown",
        transportMessage: () => "Dropbox did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Dropbox reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Dropbox's response was interrupted.",
        unparseableWriteMessage: "Dropbox returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "dropbox_invalid_response", message: "Dropbox returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "dropbox_request_failed",
          status === 401 || status === 403
            ? "Dropbox denied access. Check your access token scopes and expiration, then reconnect."
            : status === 429
              ? "Dropbox rate limited this request. Wait before retrying."
              : status === 409
                ? "Dropbox rejected the path or operation (not found or already exists)."
                : "Dropbox could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function rpc(path: string, body?: unknown): Promise<unknown> {
    const response = body === undefined
      ? await transport.send({ path, method: "POST" })
      : await transport.send({ path, method: "POST", jsonBody: body });
    return response.body;
  }

  async function probe() {
    const account = record(await rpc("/users/get_current_account"));
    if (typeof account.account_id !== "string" || !account.account_id) {
      throw failure(502, "dropbox_invalid_response", "Dropbox did not return a valid account profile.");
    }
    return sanitize(pick(account, ["account_id", "name", "email", "email_verified", "account_type", "country"]));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = dropboxOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "dropbox_tool_not_found", "Dropbox action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "dropbox_arguments_invalid", "Invalid Dropbox action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "dropbox_get_current_account":
        result = pick(await rpc("/users/get_current_account"), ["account_id", "name", "email", "email_verified", "account_type", "country"]);
        break;
      case "dropbox_get_space_usage":
        result = await rpc("/users/get_space_usage");
        break;
      case "dropbox_list_folder": {
        const value = record(
          typeof args.cursor === "string"
            ? await rpc("/files/list_folder/continue", { cursor: args.cursor })
            : await rpc("/files/list_folder", {
                path: typeof args.path === "string" ? args.path : "",
                limit: args.limit ?? 50,
                recursive: args.recursive ?? false,
              }),
        );
        const entries = Array.isArray(value.entries) ? value.entries : [];
        result = {
          entries: entries.map(item => pick(item, entryFields)),
          hasMore: Boolean(value.has_more),
          cursor: typeof value.cursor === "string" ? value.cursor : null,
        };
        break;
      }
      case "dropbox_search_files": {
        if (typeof args.cursor !== "string" && typeof args.query !== "string") {
          throw failure(422, "dropbox_arguments_invalid", "Provide either query or cursor for Dropbox search.");
        }
        const value = record(
          typeof args.cursor === "string"
            ? await rpc("/files/search/continue_v2", { cursor: args.cursor })
            : await rpc("/files/search_v2", {
                query: args.query,
                options: {
                  ...(typeof args.path === "string" ? { path: args.path } : {}),
                  max_results: args.maxResults ?? 20,
                },
              }),
        );
        const matches = Array.isArray(value.matches) ? value.matches : [];
        result = {
          matches: matches.map(m => pick(record(record(m).metadata).metadata, entryFields)),
          hasMore: Boolean(value.has_more),
          cursor: typeof value.cursor === "string" ? value.cursor : null,
        };
        break;
      }
      case "dropbox_get_metadata":
        result = pick(await rpc("/files/get_metadata", { path: args.path }), entryFields);
        break;
      case "dropbox_create_folder": {
        const value = record(await rpc("/files/create_folder_v2", {
          path: args.path,
          autorename: args.autorename ?? false,
        }));
        result = pick(value.metadata, entryFields);
        break;
      }
      case "dropbox_move_file": {
        const value = record(await rpc("/files/move_v2", {
          from_path: args.fromPath,
          to_path: args.toPath,
          autorename: args.autorename ?? false,
        }));
        result = pick(value.metadata, entryFields);
        break;
      }
      case "dropbox_create_shared_link": {
        const value = record(await rpc("/sharing/create_shared_link_with_settings", {
          path: args.path,
          ...(args.requestedVisibility ? { settings: { requested_visibility: args.requestedVisibility } } : {}),
        }));
        result = pick(value, ["url", "id", "name", "path_lower", "link_permissions"]);
        break;
      }
      default:
        throw failure(404, "dropbox_tool_not_found", "Dropbox action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
