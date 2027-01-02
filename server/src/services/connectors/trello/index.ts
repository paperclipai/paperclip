import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, extractBearerAuthorization, type GovernedRestRequest } from "../rest-transport.js";
import { TRELLO_API_URL, trelloApiKeySchema, trelloOperations } from "./catalog.js";
export { TRELLO_API_URL, TRELLO_METHOD, TRELLO_TOOLS, trelloRisk, isCurrentTrelloCatalogEntry, isTrelloConnection } from "./catalog.js";

export type TrelloRequest = GovernedRestRequest;

const MAX_BYTES = 4 * 1024 * 1024;
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });
const pick = (value: unknown, fields: string[]) =>
  Object.fromEntries(Object.entries(record(value)).filter(([key]) => fields.includes(key)));

const memberFields = ["id", "username", "fullName", "url", "initials"];
const boardFields = ["id", "name", "desc", "closed", "url", "shortUrl", "shortLink", "idOrganization"];
const listFields = ["id", "name", "closed", "pos", "idBoard"];
const cardFields = ["id", "name", "desc", "closed", "idBoard", "idList", "pos", "due", "dueComplete", "url", "shortUrl", "shortLink", "idLabels", "dateLastActivity"];

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw failure(502, "trello_invalid_response", "Trello returned an invalid response.");
  return value;
}

export function trelloClient(
  headers: Record<string, string>,
  request: TrelloRequest,
  configuredApiKey: unknown,
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const credentialError = {
    code: "trello_credential_missing",
    message: "Reconnect Trello to restore its API token.",
  };
  const { token } = extractBearerAuthorization(headers, credentialError);
  const parsedKey = trelloApiKeySchema.safeParse(configuredApiKey);
  if (!parsedKey.success) {
    throw failure(422, "trello_api_key_required", "Configure the 32-character Trello Power-Up API key for this connection.");
  }
  const apiKey = parsedKey.data;

  const oauthHeader = `OAuth oauth_consumer_key="${apiKey}", oauth_token="${token}"`;
  const trelloRequest: GovernedRestRequest = (url, init) => {
    const outgoingHeaders = {
      ...(init.headers && !(init.headers instanceof Headers) && !Array.isArray(init.headers) ? init.headers : {}),
      Authorization: oauthHeader,
    };
    return request(url, { ...init, headers: outgoingHeaders });
  };

  const transport = createGovernedRestTransport({
    headers,
    request: trelloRequest,
    baseUrl: TRELLO_API_URL,
    maxBytes: MAX_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: credentialError,
      invalidEndpoint: { code: "trello_invalid_endpoint", message: "Unexpected Trello endpoint." },
      deadlineExceeded: { code: "trello_deadline_exceeded", message: "The Trello request timed out. A submitted operation may still complete; inspect its state before retrying." },
      inputLimit: { code: "trello_input_limit", message: "The Trello request exceeds 4 MiB." },
      outputLimit: { code: "trello_output_limit", message: "Trello's response exceeded 4 MiB." },
      outcomeUnknown: {
        code: "trello_outcome_unknown",
        transportMessage: () => "Trello did not return a result. A submitted operation may still complete; inspect its state before retrying.",
        serverErrorMessage: "Trello reported an error after this write. The operation may have completed; inspect its state before retrying.",
        interruptedMessage: "Trello's response was interrupted. Inspect the operation before retrying.",
        unparseableWriteMessage: "Trello returned an unreadable response after the write was submitted. Inspect its state before retrying.",
      },
      invalidResponse: { code: "trello_invalid_response", message: "Trello returned an invalid response." },
      httpError: (responseStatus) => {
        const status = [400, 401, 403, 404, 409, 422, 429].includes(responseStatus) ? responseStatus : 502;
        return failure(
          status,
          "trello_request_failed",
          status === 401 || status === 403
            ? "Trello denied access. Check your Power-Up API key and API token permissions, then reconnect."
            : status === 429
              ? "Trello rate limited this request. Wait before retrying."
              : status === 404
                ? "Trello could not find the requested board, list, or card."
                : "Trello could not complete this operation. Check the arguments and resource state before retrying.",
        );
      },
    },
  });

  const { sanitize } = transport;

  async function send(
    path: string,
    method: "GET" | "POST" | "PUT" | "DELETE" = "GET",
    body?: unknown,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    const response = await transport.send({ path, method, jsonBody: body, query });
    return response.body;
  }

  async function probe() {
    const me = record(await send("/members/me", "GET", undefined, { fields: "id,username,fullName,url" }));
    if (typeof me.id !== "string" || !me.id) {
      throw failure(502, "trello_invalid_response", "Trello did not return a valid member profile.");
    }
    return sanitize(pick(me, memberFields));
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = trelloOperations.find(candidate => candidate.name === name);
    if (!operation) throw failure(404, "trello_tool_not_found", "Trello action not found.");
    const parsed = operation.schema.safeParse(parameters);
    if (!parsed.success) throw failure(422, "trello_arguments_invalid", "Invalid Trello action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "trello_get_me": {
        const me = await send("/members/me", "GET", undefined, { fields: "id,username,fullName,url,initials" });
        result = pick(me, memberFields);
        break;
      }
      case "trello_list_boards": {
        const boards = asArray(await send("/members/me/boards", "GET", undefined, {
          filter: args.filter ?? "open",
          fields: "id,name,desc,closed,url,shortUrl,shortLink,idOrganization",
        }));
        result = { boards: boards.map(board => pick(board, boardFields)) };
        break;
      }
      case "trello_get_board": {
        const boardId = String(args.boardId);
        const [board, lists] = await Promise.all([
          send(`/boards/${encodeURIComponent(boardId)}`, "GET", undefined, {
            fields: "id,name,desc,closed,url,shortUrl,shortLink,idOrganization",
          }),
          send(`/boards/${encodeURIComponent(boardId)}/lists`, "GET", undefined, {
            filter: "open",
            fields: "id,name,closed,pos,idBoard",
          }),
        ]);
        result = {
          ...pick(board, boardFields),
          lists: asArray(lists).map(list => pick(list, listFields)),
        };
        break;
      }
      case "trello_list_lists": {
        const boardId = String(args.boardId);
        const lists = asArray(await send(`/boards/${encodeURIComponent(boardId)}/lists`, "GET", undefined, {
          filter: args.filter ?? "open",
          fields: "id,name,closed,pos,idBoard",
        }));
        result = { lists: lists.map(list => pick(list, listFields)) };
        break;
      }
      case "trello_list_cards": {
        const boardId = typeof args.boardId === "string" ? args.boardId : undefined;
        const listId = typeof args.listId === "string" ? args.listId : undefined;
        if (!boardId && !listId) {
          throw failure(422, "trello_arguments_invalid", "Provide either boardId or listId to list Trello cards.");
        }
        if (boardId && listId) {
          throw failure(422, "trello_arguments_invalid", "Provide only one of boardId or listId.");
        }
        const path = listId
          ? `/lists/${encodeURIComponent(listId)}/cards`
          : `/boards/${encodeURIComponent(boardId!)}/cards`;
        const cards = asArray(await send(path, "GET", undefined, {
          filter: args.filter ?? "open",
          fields: "id,name,desc,closed,idBoard,idList,pos,due,dueComplete,url,shortUrl,shortLink,idLabels,dateLastActivity",
        }));
        result = { cards: cards.map(card => pick(card, cardFields)) };
        break;
      }
      case "trello_get_card": {
        const cardId = String(args.cardId);
        const card = await send(`/cards/${encodeURIComponent(cardId)}`, "GET", undefined, {
          fields: "id,name,desc,closed,idBoard,idList,pos,due,dueComplete,url,shortUrl,shortLink,idLabels,dateLastActivity",
        });
        result = pick(card, cardFields);
        break;
      }
      case "trello_create_card": {
        const created = await send("/cards", "POST", {
          idList: args.listId,
          name: args.name,
          ...(args.desc !== undefined ? { desc: args.desc } : {}),
          ...(args.pos !== undefined ? { pos: args.pos } : {}),
          ...(args.due !== undefined ? { due: args.due } : {}),
        });
        result = pick(created, cardFields);
        break;
      }
      case "trello_update_card": {
        const cardId = String(args.cardId);
        const payload: Record<string, unknown> = {};
        if (args.name !== undefined) payload.name = args.name;
        if (args.desc !== undefined) payload.desc = args.desc;
        if (args.closed !== undefined) payload.closed = args.closed;
        if (args.due !== undefined) payload.due = args.due;
        if (args.pos !== undefined) payload.pos = args.pos;
        if (Object.keys(payload).length === 0) {
          throw failure(422, "trello_arguments_invalid", "Provide at least one field to update on the card.");
        }
        const updated = await send(`/cards/${encodeURIComponent(cardId)}`, "PUT", payload);
        result = pick(updated, cardFields);
        break;
      }
      case "trello_move_card": {
        const cardId = String(args.cardId);
        const payload: Record<string, unknown> = { idList: args.listId };
        if (args.boardId !== undefined) payload.idBoard = args.boardId;
        if (args.pos !== undefined) payload.pos = args.pos;
        const moved = await send(`/cards/${encodeURIComponent(cardId)}`, "PUT", payload);
        result = pick(moved, cardFields);
        break;
      }
      case "trello_add_comment": {
        const cardId = String(args.cardId);
        const action = record(await send(`/cards/${encodeURIComponent(cardId)}/actions/comments`, "POST", undefined, {
          text: String(args.text),
        }));
        result = {
          id: action.id,
          type: action.type,
          date: action.date,
          text: record(action.data).text ?? args.text,
          cardId,
        };
        break;
      }
      default:
        throw failure(404, "trello_tool_not_found", "Trello action not found.");
    }

    return sanitize(result);
  }

  return { probe, invoke };
}
