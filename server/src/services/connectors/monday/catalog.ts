import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MONDAY_API_URL = "https://api.monday.com/v2";
export const MONDAY_API_VERSION = "2026-10";
export const MONDAY_METHOD = "rest-api-key";

export const mondayNumericId = z
  .string()
  .trim()
  .regex(/^[1-9][0-9]{0,19}$/, "Identifier must be a positive numeric monday.com ID.");

const mondayIdentifier = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_.-]{1,128}$/, "Identifier must be 1-128 alphanumeric, underscore, hyphen, or dot characters.");

const columnValuesRecord = z
  .record(z.string().min(1).max(128), z.unknown())
  .refine((value) => Object.keys(value).length > 0, {
    message: "columnValues must include at least one column entry.",
  });

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `monday_${name}`, title, description, risk, schema };
}

export const mondayOperations = [
  operation(
    "get_current_user",
    "Get current monday.com user",
    "Return the authenticated monday.com user profile and account metadata.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_boards",
    "List monday.com boards",
    "List monday.com boards (such as CRM deals, contacts, accounts, and projects) with optional state, kind, and workspace filters.",
    "read",
    z
      .object({
        limit: z.number().int().min(1).max(100).optional().describe("Maximum boards to return (1-100, default 25)."),
        page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
        state: z.enum(["active", "archived", "deleted", "all"]).optional().describe("Optional board state filter."),
        boardKind: z.enum(["public", "private", "share"]).optional().describe("Optional board visibility kind filter."),
        workspaceIds: z
          .array(mondayNumericId)
          .min(1)
          .max(25)
          .optional()
          .describe("Optional list of numeric workspace IDs to filter boards."),
      })
      .strict(),
  ),
  operation(
    "get_board",
    "Get monday.com board schema",
    "Fetch a monday.com board's metadata, groups, and column definitions (including column IDs, titles, types, and settings).",
    "read",
    z
      .object({
        boardId: mondayNumericId.describe("Numeric monday.com board ID."),
      })
      .strict(),
  ),
  operation(
    "list_board_items",
    "List monday.com board items",
    "List items (deals, contacts, accounts, or tasks) on a board with group info and column values, supporting cursor pagination.",
    "read",
    z
      .object({
        boardId: mondayNumericId.optional().describe("Numeric monday.com board ID (required when cursor is omitted)."),
        cursor: z.string().trim().min(1).max(512).optional().describe("Pagination cursor returned by a previous items query."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum items to return per page (1-100, default 25)."),
        columnIds: z
          .array(mondayIdentifier)
          .min(1)
          .max(50)
          .optional()
          .describe("Optional list of column IDs to include in column_values."),
      })
      .strict()
      .refine((value) => Boolean(value.boardId || value.cursor), {
        message: "Either boardId or cursor must be provided.",
      }),
  ),
  operation(
    "search_items_by_column",
    "Search monday.com items by column value",
    "Search items on a monday.com board matching one or more column values (for example, stage, status, email, or owner).",
    "read",
    z
      .object({
        boardId: mondayNumericId.describe("Numeric monday.com board ID."),
        columns: z
          .array(
            z
              .object({
                columnId: mondayIdentifier.describe("Board column ID to filter on."),
                columnValues: z
                  .array(z.string().max(500))
                  .min(1)
                  .max(20)
                  .describe("One or more values to match for this column."),
              })
              .strict(),
          )
          .min(1)
          .max(10)
          .describe("Column value filters to match."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum items to return (1-100, default 25)."),
        columnIds: z
          .array(mondayIdentifier)
          .min(1)
          .max(50)
          .optional()
          .describe("Optional list of column IDs to include in returned column_values."),
      })
      .strict(),
  ),
  operation(
    "get_item",
    "Get monday.com item details",
    "Fetch a single monday.com item (deal, contact, or task) by ID, including board, group, column values, subitems, and recent updates.",
    "read",
    z
      .object({
        itemId: mondayNumericId.describe("Numeric monday.com item ID."),
        updatesLimit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe("Maximum recent updates to return with the item (1-50, default 10)."),
      })
      .strict(),
  ),
  operation(
    "list_item_updates",
    "List monday.com item updates",
    "List notes, comments, and replies posted on a monday.com item.",
    "read",
    z
      .object({
        itemId: mondayNumericId.describe("Numeric monday.com item ID."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum updates to return (1-100, default 25)."),
        page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      })
      .strict(),
  ),
  operation(
    "create_item",
    "Create monday.com item",
    "Create a new item (deal, contact, or task) in a monday.com board and optional group with optional column values.",
    "write",
    z
      .object({
        boardId: mondayNumericId.describe("Numeric monday.com board ID."),
        itemName: z.string().trim().min(1).max(255).describe("Name of the new item."),
        groupId: mondayIdentifier.optional().describe("Optional group ID within the board."),
        columnValues: columnValuesRecord
          .optional()
          .describe("Optional map of column IDs to monday.com column value payloads."),
        createLabelsIfMissing: z
          .boolean()
          .optional()
          .describe("Whether monday.com may create missing status or dropdown labels."),
      })
      .strict(),
  ),
  operation(
    "update_item_columns",
    "Update monday.com item column values",
    "Update one or more column values on an existing monday.com item.",
    "write",
    z
      .object({
        boardId: mondayNumericId.describe("Numeric monday.com board ID containing the item."),
        itemId: mondayNumericId.describe("Numeric monday.com item ID to update."),
        columnValues: columnValuesRecord.describe("Map of column IDs to monday.com column value payloads."),
        createLabelsIfMissing: z
          .boolean()
          .optional()
          .describe("Whether monday.com may create missing status or dropdown labels."),
      })
      .strict(),
  ),
  operation(
    "create_update",
    "Post update on monday.com item",
    "Add a note or update comment to a monday.com item (or reply to an existing update via parentId).",
    "write",
    z
      .object({
        itemId: mondayNumericId.describe("Numeric monday.com item ID."),
        body: z.string().trim().min(1).max(50_000).describe("Update text or HTML body to post on the item."),
        parentId: mondayNumericId.optional().describe("Optional parent update ID when posting a reply."),
      })
      .strict(),
  ),
  operation(
    "archive_item",
    "Archive monday.com item",
    "Archive an item in monday.com.",
    "destructive",
    z
      .object({
        itemId: mondayNumericId.describe("Numeric monday.com item ID to archive."),
      })
      .strict(),
  ),
];

export const MONDAY_TOOLS = mondayOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export const MONDAY_TOOL_BY_NAME = new Map<string, (typeof mondayOperations)[number]>(
  mondayOperations.map((op) => [op.name, op]),
);

export function mondayRisk(name: string): "read" | "write" | "destructive" {
  return MONDAY_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  MONDAY_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, mondayRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: mondayRisk(tool.name),
    },
  ]),
);

export function isCurrentMondayCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isMondayConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "monday" &&
    connection.config.connectionMethodKey === MONDAY_METHOD &&
    (connection.config.url === MONDAY_API_URL || connection.config.url === `${MONDAY_API_URL}/`)
  );
}
