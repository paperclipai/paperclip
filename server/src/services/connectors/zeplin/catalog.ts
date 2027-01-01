import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ZEPLIN_API_URL = "https://api.zeplin.dev/v1";
export const ZEPLIN_METHOD = "rest-api-key";

const zeplinId = z
  .string()
  .trim()
  .regex(/^[a-fA-F0-9]{24}$/, "Expected a 24-character hexadecimal Zeplin ID.")
  .describe("24-character hexadecimal Zeplin resource ID.");

const pagination = {
  limit: z.number().int().min(1).max(100).optional().describe("Maximum items to return (1-100, default: 30)."),
  offset: z.number().int().min(0).optional().describe("Pagination offset (default: 0)."),
};

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `zeplin_${name}`, title, description, risk, schema };
}

export const zeplinOperations = [
  operation(
    "get_current_user",
    "Get current Zeplin user",
    "Return the authenticated Zeplin user's profile (id, username, email).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_projects",
    "List Zeplin projects",
    "List Zeplin projects accessible to the authenticated user with optional status filter and pagination.",
    "read",
    z.object({
      status: z.enum(["active", "archived"]).optional().describe("Optional project status filter."),
      ...pagination,
    }).strict(),
  ),
  operation(
    "get_project",
    "Get Zeplin project",
    "Inspect a single Zeplin project's metadata, platform, and counts.",
    "read",
    z.object({
      projectId: zeplinId,
    }).strict(),
  ),
  operation(
    "list_screens",
    "List project screens",
    "List design screens in a Zeplin project with optional sorting and pagination.",
    "read",
    z.object({
      projectId: zeplinId,
      sort: z.enum(["created", "section"]).optional().describe("Sort order for screens."),
      ...pagination,
    }).strict(),
  ),
  operation(
    "get_screen",
    "Get project screen",
    "Inspect a single Zeplin screen's details, dimensions, tags, and image metadata.",
    "read",
    z.object({
      projectId: zeplinId,
      screenId: zeplinId,
    }).strict(),
  ),
  operation(
    "list_components",
    "List project components",
    "List design components in a Zeplin project with optional pagination.",
    "read",
    z.object({
      projectId: zeplinId,
      ...pagination,
    }).strict(),
  ),
  operation(
    "list_styleguides",
    "List Zeplin styleguides",
    "List Zeplin styleguides accessible to the authenticated user.",
    "read",
    z.object({
      status: z.enum(["active", "archived"]).optional().describe("Optional styleguide status filter."),
      ...pagination,
    }).strict(),
  ),
  operation(
    "create_screen_note",
    "Create Zeplin screen note",
    "Post a design review note pinned to normalized (x, y) coordinates on a Zeplin screen.",
    "write",
    z.object({
      projectId: zeplinId,
      screenId: zeplinId,
      content: z.string().trim().min(1).max(4000).describe("Note comment text."),
      position: z.object({
        x: z.number().min(0).max(1).describe("Normalized horizontal position (0.0 to 1.0)."),
        y: z.number().min(0).max(1).describe("Normalized vertical position (0.0 to 1.0)."),
      }).strict(),
      color: z.enum(["yellow", "orange", "green", "blue", "purple", "red"]).optional().describe("Optional pin color."),
    }).strict(),
  ),
];

export const ZEPLIN_TOOLS = zeplinOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function zeplinRisk(name: string): "read" | "write" | "destructive" {
  return zeplinOperations.find(op => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(ZEPLIN_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, zeplinRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: zeplinRisk(tool.name),
}]));

export function isCurrentZeplinCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
      && current.versionHash === entry.versionHash
      && current.schemaHash === entry.schemaHash
      && current.riskLevel === entry.riskLevel,
  );
}

export function isZeplinConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "zeplin"
    && connection.config.connectionMethodKey === ZEPLIN_METHOD
    && (connection.config.url === ZEPLIN_API_URL || connection.config.url === `${ZEPLIN_API_URL}/`);
}
