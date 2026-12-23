import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TYPEBOT_API_URL = "https://app.typebot.com/api/v1";
export const TYPEBOT_METHOD = "rest-api-key";
const safeId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .refine((v) => v !== "." && v !== "..", "Invalid identifier");
const timeFilter = z.enum(["today", "last7Days", "last30Days", "monthToDate", "lastMonth", "yearToDate", "allTime"]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `typebot_${name}`, title, description, risk, schema };
}

export const typebotOperations = [
  operation(
    "list_workspaces",
    "List Typebot workspaces",
    "List workspaces accessible to the authenticated Typebot API token.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_workspace",
    "Get Typebot workspace",
    "Retrieve details, plan tier, and status for a single Typebot workspace.",
    "read",
    z.object({
      workspaceId: safeId.describe("Typebot workspace ID."),
    }).strict(),
  ),
  operation(
    "list_typebots",
    "List Typebots",
    "List typebots in a workspace with optional folder filtering.",
    "read",
    z.object({
      workspaceId: safeId.describe("Typebot workspace ID."),
      folderId: safeId.optional().describe("Optional folder ID to filter typebots."),
    }).strict(),
  ),
  operation(
    "get_typebot",
    "Get Typebot",
    "Retrieve structure counts, publication status, and metadata for a single typebot.",
    "read",
    z.object({
      typebotId: safeId.describe("Typebot ID."),
    }).strict(),
  ),
  operation(
    "list_results",
    "List Typebot results",
    "List submission results for a typebot with cursor pagination and optional time filtering.",
    "read",
    z.object({
      typebotId: safeId.describe("Typebot ID."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum results per page (1-100, default 50)."),
      cursor: z.string().trim().min(1).max(500).optional().describe("Pagination cursor returned by a previous call."),
      timeFilter: timeFilter.optional().describe("Optional time filter window."),
    }).strict(),
  ),
  operation(
    "get_analytics_stats",
    "Get Typebot analytics stats",
    "Retrieve total views, starts, and completions for a published typebot.",
    "read",
    z.object({
      typebotId: safeId.describe("Published typebot ID."),
      timeFilter: timeFilter.optional().describe("Optional time filter window."),
    }).strict(),
  ),
  operation(
    "create_typebot",
    "Create Typebot",
    "Create a new draft typebot in a workspace.",
    "write",
    z.object({
      workspaceId: safeId.describe("Workspace ID where the draft typebot will be created."),
      name: z.string().trim().min(1).max(200).describe("Display name for the new typebot."),
      folderId: safeId.optional().describe("Optional folder ID."),
      icon: z.string().trim().min(1).max(64).optional().describe("Optional emoji or icon identifier."),
    }).strict(),
  ),
  operation(
    "publish_typebot",
    "Publish Typebot",
    "Publish the current draft of a typebot so it is live for respondents.",
    "write",
    z.object({
      typebotId: safeId.describe("Typebot ID to publish."),
    }).strict(),
  ),
];

export const TYPEBOT_TOOLS = typebotOperations.map(({ name, title, description, risk, schema }) => ({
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

export function typebotRisk(name: string): "read" | "write" | "destructive" {
  return typebotOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  TYPEBOT_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, typebotRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: typebotRisk(tool.name),
    },
  ]),
);

export function isCurrentTypebotCatalogEntry(entry: {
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

export function isTypebotConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "typebot" &&
    connection.config.connectionMethodKey === TYPEBOT_METHOD &&
    (connection.config.url === undefined ||
      connection.config.url === TYPEBOT_API_URL ||
      connection.config.url === `${TYPEBOT_API_URL}/`)
  );
}
