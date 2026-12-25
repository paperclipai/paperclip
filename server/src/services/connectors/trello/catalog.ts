import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TRELLO_API_URL = "https://api.trello.com/1";
export const TRELLO_METHOD = "rest-api-key";
export const trelloApiKeySchema = z.string().regex(/^[a-fA-F0-9]{32}$/).max(64);

const trelloId = z.string().regex(/^[a-fA-F0-9]{24}$/).describe("24-character hexadecimal Trello object ID.");
const boardIdOrShortLink = z.string().regex(/^[A-Za-z0-9]{8,24}$/).describe("Trello board ID or shortLink.");
const cardIdOrShortLink = z.string().regex(/^[A-Za-z0-9]{8,24}$/).describe("Trello card ID or shortLink.");
const position = z.union([z.enum(["top", "bottom"]), z.number().positive()]).optional();

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `trello_${name}`, title, description, risk, schema };
}

export const trelloOperations = [
  operation(
    "get_me",
    "Get current Trello member",
    "Return the authenticated Trello member profile (id, username, fullName, url).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_boards",
    "List Trello boards",
    "List boards accessible to the authenticated Trello member.",
    "read",
    z.object({
      filter: z.enum(["all", "open", "closed", "starred"]).optional().describe("Board visibility filter (default: open)."),
    }).strict(),
  ),
  operation(
    "get_board",
    "Get Trello board",
    "Inspect a Trello board's metadata and lists.",
    "read",
    z.object({
      boardId: boardIdOrShortLink,
    }).strict(),
  ),
  operation(
    "list_lists",
    "List lists on a board",
    "List columns (lists) on a Trello board.",
    "read",
    z.object({
      boardId: boardIdOrShortLink,
      filter: z.enum(["all", "open", "closed"]).optional().describe("List filter (default: open)."),
    }).strict(),
  ),
  operation(
    "list_cards",
    "List cards on a board or list",
    "List Trello cards on a board or inside a specific list. Provide either boardId or listId.",
    "read",
    z.object({
      boardId: boardIdOrShortLink.optional(),
      listId: trelloId.optional(),
      filter: z.enum(["all", "open", "closed"]).optional().describe("Card filter (default: open)."),
    }).strict(),
  ),
  operation(
    "get_card",
    "Get Trello card",
    "Inspect a single Trello card's details, due date, labels, and list.",
    "read",
    z.object({
      cardId: cardIdOrShortLink,
    }).strict(),
  ),
  operation(
    "create_card",
    "Create Trello card",
    "Create a new card in a Trello list.",
    "write",
    z.object({
      listId: trelloId.describe("Target Trello list ID."),
      name: z.string().min(1).max(16384).describe("Card title."),
      desc: z.string().max(16384).optional().describe("Optional Markdown description."),
      pos: position.describe("Position in the list ('top', 'bottom', or positive number)."),
      due: z.string().max(64).nullable().optional().describe("Optional ISO-8601 due date."),
    }).strict(),
  ),
  operation(
    "update_card",
    "Update Trello card",
    "Update a Trello card's title, description, due date, position, or closed/archived state.",
    "write",
    z.object({
      cardId: cardIdOrShortLink,
      name: z.string().min(1).max(16384).optional(),
      desc: z.string().max(16384).optional(),
      closed: z.boolean().optional().describe("Set true to archive the card, false to unarchive."),
      due: z.string().max(64).nullable().optional(),
      pos: position,
    }).strict(),
  ),
  operation(
    "move_card",
    "Move Trello card to another list",
    "Move an existing Trello card to a different list (and optionally a different board or position).",
    "write",
    z.object({
      cardId: cardIdOrShortLink,
      listId: trelloId.describe("Destination Trello list ID."),
      boardId: boardIdOrShortLink.optional().describe("Optional destination board ID when moving across boards."),
      pos: position,
    }).strict(),
  ),
  operation(
    "add_comment",
    "Add comment to Trello card",
    "Post a comment on a Trello card.",
    "write",
    z.object({
      cardId: cardIdOrShortLink,
      text: z.string().min(1).max(16384).describe("Comment text."),
    }).strict(),
  ),
];

export const TRELLO_TOOLS = trelloOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function trelloRisk(name: string): "read" | "write" | "destructive" {
  return trelloOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(TRELLO_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, trelloRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: trelloRisk(tool.name),
}]));

export function isCurrentTrelloCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isTrelloConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "trello"
    && connection.config.connectionMethodKey === TRELLO_METHOD
    && (connection.config.url === TRELLO_API_URL || connection.config.url === `${TRELLO_API_URL}/`);
}
