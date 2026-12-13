import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { CANNY_API_URL, cannyOperations } from "./catalog.js";
export { CANNY_API_URL, CANNY_METHOD, CANNY_TOOLS, cannyRisk, isCannyConnection, isCurrentCannyCatalogEntry } from "./catalog.js";

export type CannyRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const boardFields = ["id", "name", "created", "isPrivate", "postCount", "privateComments", "url", "urlName"];

function shapeBoard(board: unknown): Record<string, unknown> {
  return pick(board, boardFields);
}

export function cannyClient(
  headers: Record<string, string>,
  request: CannyRequest,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "canny_credential_missing",
    message: "Reconnect Canny to restore its API key.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);

  const cannyRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders: Record<string, string> = {};
    if (init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(init.headers)) {
        if (k.toLowerCase() !== "authorization") outgoingHeaders[k] = v;
      }
    }
    let bodyPayload: Record<string, unknown> = {};
    if (typeof init.body === "string" && init.body.length > 0) {
      const parsed = JSON.parse(init.body) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        bodyPayload = parsed as Record<string, unknown>;
      }
    }
    const mergedBody = JSON.stringify({ ...bodyPayload, apiKey: token });
    outgoingHeaders["Content-Type"] = "application/json";
    return request(url, { ...init, method: "POST", headers: outgoingHeaders, body: mergedBody });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: cannyRequest,
    baseUrl: CANNY_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "canny_invalid_endpoint", message: "Unexpected Canny endpoint." },
      deadlineExceeded: { code: "canny_deadline_exceeded", message: "The Canny request timed out." },
      inputLimit: { code: "canny_input_limit", message: "The Canny request exceeds 4 MiB." },
      outputLimit: { code: "canny_output_limit", message: "Canny's response exceeded 4 MiB. Pass a smaller limit parameter." },
      outcomeUnknown: {
        code: "canny_outcome_unknown",
        transportMessage: () => "Canny did not return a result. Inspect its state before retrying.",
        serverErrorMessage: "Canny reported an error after this write. Inspect its state before retrying.",
        interruptedMessage: "Canny's response was interrupted.",
        unparseableWriteMessage: "Canny returned an unreadable response after the write was submitted.",
      },
      invalidResponse: { code: "canny_invalid_response", message: "Canny returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "canny_request_failed",
          status === 401 || status === 403
            ? "Canny denied access. Check your API key in Canny Settings → API & Webhooks, then reconnect."
            : status === 429
              ? "Canny rate limited this request. Wait before retrying."
              : status === 404
                ? "Canny could not find the requested board, post, comment, or user."
                : "Canny could not complete this operation. Check the arguments and retry.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function post(path: string, body: Record<string, unknown> = {}, readOnly = true): Promise<unknown> {
    // Canny API v1 uses HTTP POST for all endpoints, including reads. Pass
    // method: "GET" to the governed transport for read-only operations so
    // size-limit and timeout errors are preserved instead of being wrapped as
    // ambiguous write outcomes; cannyRequest always sends HTTP POST on the wire.
    const response = await transport.send({ path, method: readOnly ? "GET" : "POST", jsonBody: body });
    return response.body;
  }

  async function probe() {
    const data = record(await post("/boards/list", {}));
    if (!Array.isArray(data.boards)) {
      throw failure(502, "canny_invalid_response", "Canny did not return a valid boards list.");
    }
    return sanitize({
      boardCount: data.boards.length,
      boards: data.boards.slice(0, 10).map(shapeBoard),
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = cannyOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "canny_tool_not_found", "Canny action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "canny_arguments_invalid", "Invalid Canny action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "canny_list_boards": {
        const value = record(await post("/boards/list", {}));
        result = { boards: Array.isArray(value.boards) ? value.boards.map(shapeBoard) : [] };
        break;
      }
      case "canny_list_posts": {
        const value = record(await post("/posts/list", args));
        result = {
          hasMore: Boolean(value.hasMore),
          posts: Array.isArray(value.posts) ? value.posts : [],
        };
        break;
      }
      case "canny_get_post": {
        result = record(await post("/posts/retrieve", { id: args.id }));
        break;
      }
      case "canny_list_comments": {
        const value = record(await post("/comments/list", args));
        result = {
          hasMore: Boolean(value.hasMore),
          comments: Array.isArray(value.comments) ? value.comments : [],
        };
        break;
      }
      case "canny_list_votes": {
        const value = record(await post("/votes/list", args));
        result = {
          hasMore: Boolean(value.hasMore),
          votes: Array.isArray(value.votes) ? value.votes : [],
        };
        break;
      }
      case "canny_list_status_changes": {
        const value = record(await post("/status_changes/list", args));
        result = {
          hasMore: Boolean(value.hasMore),
          statusChanges: Array.isArray(value.statusChanges) ? value.statusChanges : [],
        };
        break;
      }
      case "canny_list_users": {
        const value = await post("/users/list", args);
        result = { users: Array.isArray(value) ? value : [] };
        break;
      }
      case "canny_create_post": {
        result = record(await post("/posts/create", args, false));
        break;
      }
      case "canny_change_post_status": {
        result = record(await post("/posts/change_status", {
          ...args,
          shouldNotifyVoters: args.shouldNotifyVoters ?? false,
        }, false));
        break;
      }
      case "canny_create_comment": {
        result = record(await post("/comments/create", args, false));
        break;
      }
      case "canny_create_vote": {
        result = record(await post("/votes/create", args, false));
        break;
      }
      default:
        throw failure(404, "canny_tool_not_found", "Canny action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
