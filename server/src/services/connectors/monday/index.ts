import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import {
  MONDAY_API_URL,
  MONDAY_API_VERSION,
  MONDAY_TOOL_BY_NAME,
} from "./catalog.js";

export {
  MONDAY_API_URL,
  MONDAY_API_VERSION,
  MONDAY_METHOD,
  MONDAY_TOOLS,
  isCurrentMondayCatalogEntry,
  isMondayConnection,
  mondayRisk,
} from "./catalog.js";

export type MondayRequest = GovernedRestRequest;

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const MAX_REQUEST_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;

const AUTH_ERROR_CODES = new Set([
  "NOT_AUTHENTICATED",
  "USER_UNAUTHORIZED",
  "UserUnauthorizedException",
  "INVALID_TOKEN",
]);

const RATE_LIMIT_ERROR_CODES = new Set([
  "COMPLEXITY_BUDGET_EXHAUSTED",
  "ComplexityException",
  "DAILY_LIMIT_EXCEEDED",
  "RATE_LIMIT_EXCEEDED",
]);

const QUERY_ME = `
query GetCurrentUser {
  me {
    id
    name
    email
    title
    account {
      id
      name
      slug
    }
  }
}
`;

const QUERY_LIST_BOARDS = `
query ListBoards($limit: Int!, $page: Int!, $state: State, $boardKind: BoardKind, $workspaceIds: [ID!]) {
  boards(limit: $limit, page: $page, state: $state, board_kind: $boardKind, workspace_ids: $workspaceIds) {
    id
    name
    description
    state
    board_kind
    workspace_id
    items_count
  }
}
`;

const QUERY_GET_BOARD = `
query GetBoard($boardId: [ID!]!) {
  boards(ids: $boardId) {
    id
    name
    description
    state
    board_kind
    workspace_id
    items_count
    groups {
      id
      title
      color
      archived
    }
    columns {
      id
      title
      type
      description
      settings_str
    }
  }
}
`;

const QUERY_BOARD_ITEMS_PAGE = `
query ListBoardItems($boardId: [ID!]!, $limit: Int!, $columnIds: [String!]) {
  boards(ids: $boardId) {
    id
    name
    items_page(limit: $limit) {
      cursor
      items {
        id
        name
        state
        created_at
        updated_at
        group {
          id
          title
        }
        column_values(ids: $columnIds) {
          id
          type
          text
          value
        }
      }
    }
  }
}
`;

const QUERY_NEXT_ITEMS_PAGE = `
query NextItemsPage($limit: Int!, $cursor: String!, $columnIds: [String!]) {
  next_items_page(limit: $limit, cursor: $cursor) {
    cursor
    items {
      id
      name
      state
      created_at
      updated_at
      group {
        id
        title
      }
      column_values(ids: $columnIds) {
        id
        type
        text
        value
      }
    }
  }
}
`;

const QUERY_SEARCH_ITEMS_BY_COLUMN = `
query SearchItemsByColumn($boardId: ID!, $limit: Int!, $columns: [ItemsPageByColumnValuesQuery!]!, $columnIds: [String!]) {
  items_page_by_column_values(board_id: $boardId, limit: $limit, columns: $columns) {
    cursor
    items {
      id
      name
      state
      created_at
      updated_at
      group {
        id
        title
      }
      column_values(ids: $columnIds) {
        id
        type
        text
        value
      }
    }
  }
}
`;

const QUERY_GET_ITEM = `
query GetItem($itemId: [ID!]!, $updatesLimit: Int!) {
  items(ids: $itemId) {
    id
    name
    state
    created_at
    updated_at
    board {
      id
      name
    }
    group {
      id
      title
    }
    column_values {
      id
      type
      text
      value
    }
    subitems {
      id
      name
      state
      column_values {
        id
        type
        text
        value
      }
    }
    updates(limit: $updatesLimit) {
      id
      text_body
      body
      created_at
      creator {
        id
        name
        email
      }
    }
  }
}
`;

const QUERY_LIST_ITEM_UPDATES = `
query ListItemUpdates($itemId: [ID!]!, $limit: Int!, $page: Int!) {
  items(ids: $itemId) {
    id
    name
    updates(limit: $limit, page: $page) {
      id
      text_body
      body
      created_at
      updated_at
      creator {
        id
        name
        email
      }
      replies {
        id
        text_body
        body
        created_at
        creator {
          id
          name
          email
        }
      }
    }
  }
}
`;

const MUTATION_CREATE_ITEM = `
mutation CreateItem($boardId: ID!, $itemName: String!, $groupId: String, $columnValues: JSON, $createLabelsIfMissing: Boolean) {
  create_item(board_id: $boardId, item_name: $itemName, group_id: $groupId, column_values: $columnValues, create_labels_if_missing: $createLabelsIfMissing) {
    id
    name
    state
    created_at
    group {
      id
      title
    }
    column_values {
      id
      type
      text
      value
    }
  }
}
`;

const MUTATION_UPDATE_ITEM_COLUMNS = `
mutation UpdateItemColumns($boardId: ID!, $itemId: ID!, $columnValues: JSON!, $createLabelsIfMissing: Boolean) {
  change_multiple_column_values(board_id: $boardId, item_id: $itemId, column_values: $columnValues, create_labels_if_missing: $createLabelsIfMissing) {
    id
    name
    state
    updated_at
    group {
      id
      title
    }
    column_values {
      id
      type
      text
      value
    }
  }
}
`;

const MUTATION_CREATE_UPDATE = `
mutation CreateUpdate($itemId: ID!, $body: String!, $parentId: ID) {
  create_update(item_id: $itemId, body: $body, parent_id: $parentId) {
    id
    text_body
    body
    created_at
    creator {
      id
      name
      email
    }
  }
}
`;

const MUTATION_ARCHIVE_ITEM = `
mutation ArchiveItem($itemId: ID!) {
  archive_item(item_id: $itemId) {
    id
    name
    state
  }
}
`;

function failure(status: number, code: string, message: string, details?: Record<string, unknown>): HttpError {
  return new HttpError(status, message, { code, ...details });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function hasNonEmptyId(value: Record<string, unknown> | null): value is Record<string, unknown> {
  if (!value) return false;
  if (typeof value.id === "string") return value.id.trim().length > 0;
  if (typeof value.id === "number") return Number.isFinite(value.id);
  return false;
}

function extractMondayToken(headers: Record<string, string>): string {
  const raw = Object.entries(headers).find(([key]) => key.toLowerCase() === "authorization")?.[1];
  if (!raw || /[\r\n]/.test(raw)) {
    throw failure(422, "monday_credential_missing", "monday.com connection is missing a valid API token.");
  }
  const trimmed = raw.trim();
  const token = /^Bearer\s+/i.test(trimmed) ? trimmed.replace(/^Bearer\s+/i, "").trim() : trimmed;
  if (!token || /[\r\n\s]/.test(token)) {
    throw failure(422, "monday_credential_missing", "monday.com connection is missing a valid API token.");
  }
  return token;
}

function mapMondayHttpError(status: number): HttpError {
  if (status === 401 || status === 403) {
    return failure(status, "monday_auth_failed", `monday.com rejected the API token (HTTP ${status}).`);
  }
  if (status === 404) {
    return failure(404, "monday_not_found", "monday.com resource not found.");
  }
  if (status === 429) {
    return failure(429, "monday_rate_limited", "monday.com API rate limit or complexity budget exceeded.");
  }
  if (status >= 400 && status < 500) {
    return failure(status, "monday_bad_request", `monday.com rejected the request (HTTP ${status}).`);
  }
  return failure(502, "monday_upstream_error", `monday.com returned an upstream server error (HTTP ${status}).`);
}

function extractGraphqlData(
  body: unknown,
  sanitize: <T>(value: T) => T,
  isWrite: boolean,
): Record<string, unknown> {
  const rec = asRecord(body);
  if (!rec) {
    if (isWrite) {
      throw failure(
        502,
        "monday_outcome_unknown",
        "monday.com returned a malformed mutation response. Inspect monday_get_item or monday_list_board_items before retrying.",
      );
    }
    throw failure(502, "monday_invalid_response", "monday.com returned a malformed GraphQL response.");
  }

  if (typeof rec.error_message === "string" && rec.error_message.length > 0) {
    const code = typeof rec.error_code === "string" ? rec.error_code : "";
    const cleanMsg = sanitize(rec.error_message);
    if (AUTH_ERROR_CODES.has(code) || /not authenticated|unauthorized/i.test(cleanMsg)) {
      throw failure(401, "monday_auth_failed", `monday.com authentication failed: ${cleanMsg}`, {
        upstreamCredentialRejected: true,
      });
    }
    if (RATE_LIMIT_ERROR_CODES.has(code) || rec.status_code === 429) {
      throw failure(429, "monday_rate_limited", `monday.com rate limit exceeded: ${cleanMsg}`);
    }
    if (isWrite) {
      throw failure(
        502,
        "monday_outcome_unknown",
        `monday.com mutation returned an error (${cleanMsg}). Inspect monday_get_item or monday_list_board_items before retrying.`,
      );
    }
    throw failure(400, "monday_graphql_error", `monday.com API error: ${cleanMsg}`);
  }

  if (Array.isArray(rec.errors) && rec.errors.length > 0) {
    const first = asRecord(rec.errors[0]);
    const extensions = asRecord(first?.extensions);
    const extCode = typeof extensions?.code === "string" ? extensions.code : "";
    const rawMsg = typeof first?.message === "string" ? first.message : "GraphQL error";
    const cleanMsg = sanitize(rawMsg);
    if (AUTH_ERROR_CODES.has(extCode) || /not authenticated|unauthorized/i.test(cleanMsg)) {
      throw failure(401, "monday_auth_failed", `monday.com authentication failed: ${cleanMsg}`, {
        upstreamCredentialRejected: true,
      });
    }
    if (RATE_LIMIT_ERROR_CODES.has(extCode)) {
      throw failure(429, "monday_rate_limited", `monday.com rate limit exceeded: ${cleanMsg}`);
    }
    if (isWrite) {
      throw failure(
        502,
        "monday_outcome_unknown",
        `monday.com mutation returned GraphQL errors (${cleanMsg}). Inspect monday_get_item or monday_list_board_items before retrying.`,
      );
    }
    throw failure(400, "monday_graphql_error", `monday.com GraphQL error: ${cleanMsg}`);
  }

  const data = asRecord(rec.data);
  if (!data || (isWrite && Object.keys(data).length === 0)) {
    if (isWrite) {
      throw failure(
        502,
        "monday_outcome_unknown",
        "monday.com mutation response omitted confirmation data. Inspect monday_get_item or monday_list_board_items before retrying.",
      );
    }
    throw failure(502, "monday_invalid_response", "monday.com GraphQL response omitted data.");
  }
  return sanitize(data);
}

function parseOperationArgs(name: string, parameters: unknown): Record<string, unknown> {
  const operation = MONDAY_TOOL_BY_NAME.get(name);
  if (!operation) {
    throw failure(404, "monday_tool_not_found", `Unknown monday.com tool '${name}'.`);
  }
  const parsed = operation.schema.safeParse(parameters ?? {});
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
    throw failure(422, "monday_invalid_input", `Invalid monday.com input: ${path}${issue?.message ?? "validation failed"}`);
  }
  return parsed.data as Record<string, unknown>;
}

export function mondayClient(
  headers: Record<string, string>,
  request: MondayRequest = fetch,
  signal: AbortSignal = AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
  deadlineAt: number = Date.now() + DEFAULT_TIMEOUT_MS,
) {
  const token = extractMondayToken(headers);

  let pendingReadPostBody: string | null = null;
  const wireRequest: MondayRequest = async (url, init) => {
    const nextHeaders = new Headers(init.headers);
    nextHeaders.set("Authorization", token);
    nextHeaders.set("API-Version", MONDAY_API_VERSION);
    if (pendingReadPostBody !== null) {
      const body = pendingReadPostBody;
      pendingReadPostBody = null;
      nextHeaders.set("Content-Type", "application/json");
      return request(url, { ...init, method: "POST", headers: nextHeaders, body });
    }
    return request(url, { ...init, headers: nextHeaders });
  };

  const transport = createGovernedRestTransport({
    headers: { Authorization: `Bearer ${token}` },
    request: wireRequest,
    baseUrl: MONDAY_API_URL,
    maxBytes: MAX_RESPONSE_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { Accept: "application/json", "User-Agent": "Paperclip" },
    errors: {
      credentialMissing: {
        code: "monday_credential_missing",
        message: "monday.com connection is missing a valid API token.",
      },
      invalidEndpoint: {
        code: "monday_invalid_endpoint",
        message: "monday.com request path escaped the pinned api.monday.com/v2 endpoint.",
      },
      deadlineExceeded: {
        code: "monday_deadline_exceeded",
        message: "monday.com request exceeded the 30-second deadline.",
      },
      inputLimit: {
        code: "monday_input_limit",
        message: "monday.com request body exceeded the allowed size limit.",
      },
      outputLimit: {
        code: "monday_output_limit",
        message: "monday.com response exceeded the 4 MiB safety limit.",
      },
      outcomeUnknown: {
        code: "monday_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "monday.com write outcome is unknown after a transport error. Inspect monday_get_item or monday_list_board_items before retrying."
            : "monday.com request failed due to a network transport error.",
        serverErrorMessage:
          "monday.com returned a 5xx response during a write. Inspect monday_get_item or monday_list_board_items before retrying.",
        interruptedMessage:
          "monday.com write response was interrupted before completion. Inspect monday_get_item or monday_list_board_items before retrying.",
        unparseableWriteMessage:
          "monday.com returned an unparseable response during a write. Inspect monday_get_item or monday_list_board_items before retrying.",
      },
      invalidResponse: {
        code: "monday_invalid_response",
        message: "monday.com returned a non-JSON or unexpected response.",
      },
      httpError: mapMondayHttpError,
    },
  });

  const sanitize = <T>(value: T): T => transport.sanitize(value) as T;

  async function sendReadQuery(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const body = JSON.stringify(variables ? { query, variables } : { query });
    if (Buffer.byteLength(body, "utf8") > MAX_REQUEST_BYTES) {
      throw failure(413, "monday_input_limit", "monday.com request body exceeded the allowed size limit.");
    }
    pendingReadPostBody = body;
    try {
      const res = await transport.send({ path: "", method: "GET" });
      return extractGraphqlData(res.body, sanitize, false);
    } finally {
      pendingReadPostBody = null;
    }
  }

  async function sendWriteMutation(
    query: string,
    variables: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const res = await transport.send({
      path: "",
      method: "POST",
      jsonBody: { query, variables },
    });
    return extractGraphqlData(res.body, sanitize, true);
  }

  async function probe() {
    const data = await sendReadQuery(QUERY_ME);
    const me = asRecord(data.me);
    if (!me || (typeof me.id !== "string" && typeof me.id !== "number")) {
      throw failure(502, "monday_invalid_response", "monday.com me query returned an unexpected payload.");
    }
    return {
      ok: true,
      user: me,
    };
  }

  async function invoke(name: string, parameters: unknown = {}): Promise<Record<string, unknown>> {
    const args = parseOperationArgs(name, parameters);

    switch (name) {
      case "monday_get_current_user": {
        const data = await sendReadQuery(QUERY_ME);
        const me = asRecord(data.me);
        if (!me) {
          throw failure(502, "monday_invalid_response", "monday.com me query omitted user details.");
        }
        return { user: me };
      }

      case "monday_list_boards": {
        const data = await sendReadQuery(QUERY_LIST_BOARDS, {
          limit: (args.limit as number | undefined) ?? 25,
          page: (args.page as number | undefined) ?? 1,
          ...(args.state ? { state: args.state } : {}),
          ...(args.boardKind ? { boardKind: args.boardKind } : {}),
          ...(args.workspaceIds ? { workspaceIds: args.workspaceIds } : {}),
        });
        if (!Array.isArray(data.boards)) {
          throw failure(502, "monday_invalid_response", "monday.com boards query omitted boards array.");
        }
        return { boards: data.boards };
      }

      case "monday_get_board": {
        const data = await sendReadQuery(QUERY_GET_BOARD, {
          boardId: [args.boardId as string],
        });
        if (!Array.isArray(data.boards)) {
          throw failure(502, "monday_invalid_response", "monday.com get_board query omitted boards array.");
        }
        const board = asRecord(data.boards[0]);
        if (!board) {
          throw failure(404, "monday_not_found", `monday.com board ${args.boardId as string} was not found.`);
        }
        return { board };
      }

      case "monday_list_board_items": {
        const limit = (args.limit as number | undefined) ?? 25;
        const columnIds = args.columnIds as string[] | undefined;
        if (args.cursor) {
          const data = await sendReadQuery(QUERY_NEXT_ITEMS_PAGE, {
            limit,
            cursor: args.cursor as string,
            ...(columnIds ? { columnIds } : {}),
          });
          const page = asRecord(data.next_items_page);
          if (!page || !Array.isArray(page.items)) {
            throw failure(502, "monday_invalid_response", "monday.com next_items_page response omitted items.");
          }
          return {
            cursor: typeof page.cursor === "string" ? page.cursor : null,
            items: page.items,
          };
        }
        const data = await sendReadQuery(QUERY_BOARD_ITEMS_PAGE, {
          boardId: [args.boardId as string],
          limit,
          ...(columnIds ? { columnIds } : {}),
        });
        if (!Array.isArray(data.boards)) {
          throw failure(502, "monday_invalid_response", "monday.com list_board_items query omitted boards array.");
        }
        const board = asRecord(data.boards[0]);
        if (!board) {
          throw failure(404, "monday_not_found", `monday.com board ${args.boardId as string} was not found.`);
        }
        const itemsPage = asRecord(board.items_page);
        if (!itemsPage || !Array.isArray(itemsPage.items)) {
          throw failure(502, "monday_invalid_response", "monday.com board items_page response omitted items.");
        }
        return {
          boardId: board.id,
          boardName: board.name,
          cursor: typeof itemsPage.cursor === "string" ? itemsPage.cursor : null,
          items: itemsPage.items,
        };
      }

      case "monday_search_items_by_column": {
        const columns = (args.columns as Array<{ columnId: string; columnValues: string[] }>).map((col) => ({
          column_id: col.columnId,
          column_values: col.columnValues,
        }));
        const data = await sendReadQuery(QUERY_SEARCH_ITEMS_BY_COLUMN, {
          boardId: args.boardId as string,
          limit: (args.limit as number | undefined) ?? 25,
          columns,
          ...(args.columnIds ? { columnIds: args.columnIds } : {}),
        });
        const page = asRecord(data.items_page_by_column_values);
        if (!page || !Array.isArray(page.items)) {
          throw failure(502, "monday_invalid_response", "monday.com search query omitted items.");
        }
        return {
          cursor: typeof page.cursor === "string" ? page.cursor : null,
          items: page.items,
        };
      }

      case "monday_get_item": {
        const data = await sendReadQuery(QUERY_GET_ITEM, {
          itemId: [args.itemId as string],
          updatesLimit: (args.updatesLimit as number | undefined) ?? 10,
        });
        if (!Array.isArray(data.items)) {
          throw failure(502, "monday_invalid_response", "monday.com get_item query omitted items array.");
        }
        const item = asRecord(data.items[0]);
        if (!item) {
          throw failure(404, "monday_not_found", `monday.com item ${args.itemId as string} was not found.`);
        }
        return { item };
      }

      case "monday_list_item_updates": {
        const data = await sendReadQuery(QUERY_LIST_ITEM_UPDATES, {
          itemId: [args.itemId as string],
          limit: (args.limit as number | undefined) ?? 25,
          page: (args.page as number | undefined) ?? 1,
        });
        if (!Array.isArray(data.items)) {
          throw failure(502, "monday_invalid_response", "monday.com list_item_updates query omitted items array.");
        }
        const item = asRecord(data.items[0]);
        if (!item) {
          throw failure(404, "monday_not_found", `monday.com item ${args.itemId as string} was not found.`);
        }
        if (!Array.isArray(item.updates)) {
          throw failure(502, "monday_invalid_response", "monday.com item updates response omitted updates array.");
        }
        return {
          itemId: item.id,
          itemName: item.name,
          updates: item.updates,
        };
      }

      case "monday_create_item": {
        const data = await sendWriteMutation(MUTATION_CREATE_ITEM, {
          boardId: args.boardId as string,
          itemName: args.itemName as string,
          ...(args.groupId ? { groupId: args.groupId } : {}),
          ...(args.columnValues ? { columnValues: JSON.stringify(args.columnValues) } : {}),
          ...(typeof args.createLabelsIfMissing === "boolean"
            ? { createLabelsIfMissing: args.createLabelsIfMissing }
            : {}),
        });
        const item = asRecord(data.create_item);
        if (!hasNonEmptyId(item)) {
          throw failure(
            502,
            "monday_outcome_unknown",
            "monday.com create_item response omitted item ID. Inspect monday_list_board_items before retrying.",
          );
        }
        return { item };
      }

      case "monday_update_item_columns": {
        const data = await sendWriteMutation(MUTATION_UPDATE_ITEM_COLUMNS, {
          boardId: args.boardId as string,
          itemId: args.itemId as string,
          columnValues: JSON.stringify(args.columnValues),
          ...(typeof args.createLabelsIfMissing === "boolean"
            ? { createLabelsIfMissing: args.createLabelsIfMissing }
            : {}),
        });
        const item = asRecord(data.change_multiple_column_values);
        if (!hasNonEmptyId(item)) {
          throw failure(
            502,
            "monday_outcome_unknown",
            "monday.com update_item_columns response omitted item ID. Inspect monday_get_item before retrying.",
          );
        }
        return { item };
      }

      case "monday_create_update": {
        const data = await sendWriteMutation(MUTATION_CREATE_UPDATE, {
          itemId: args.itemId as string,
          body: args.body as string,
          ...(args.parentId ? { parentId: args.parentId } : {}),
        });
        const update = asRecord(data.create_update);
        if (!hasNonEmptyId(update)) {
          throw failure(
            502,
            "monday_outcome_unknown",
            "monday.com create_update response omitted update ID. Inspect monday_list_item_updates before retrying.",
          );
        }
        return { update };
      }

      case "monday_archive_item": {
        const data = await sendWriteMutation(MUTATION_ARCHIVE_ITEM, {
          itemId: args.itemId as string,
        });
        const item = asRecord(data.archive_item);
        if (!hasNonEmptyId(item)) {
          throw failure(
            502,
            "monday_outcome_unknown",
            "monday.com archive_item response omitted item ID. Inspect monday_get_item before retrying.",
          );
        }
        return { item };
      }

      default:
        throw failure(404, "monday_tool_not_found", `Unknown monday.com tool '${name}'.`);
    }
  }

  return { probe, invoke };
}
