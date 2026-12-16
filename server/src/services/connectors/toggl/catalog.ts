import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TOGGL_API_URL = "https://app.toggl.com/api";
export const TOGGL_METHOD = "rest-api-key";

const NUMERIC_ID_RE = /^[0-9]{1,20}$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}$/;

const numericIdSchema = (label: string) =>
  z.string().trim().regex(NUMERIC_ID_RE, `${label} must be a numeric Toggl ID.`);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `toggl_${name}`, title, description, risk, schema };
}

export const togglOperations = [
  operation(
    "get_user_settings",
    "Get Toggl user settings",
    "Retrieve the authenticated Toggl user's settings, including current_workspace_id, time format, and duration format.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_organizations",
    "List Toggl organizations",
    "List Toggl organizations accessible to the authenticated API token.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_workspace_settings",
    "Get Toggl workspace settings",
    "Retrieve workspace settings (currency, archival period, default privacy) by numeric workspaceId.",
    "read",
    z.object({
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID (e.g. from toggl_get_user_settings)."),
    }).strict(),
  ),
  operation(
    "list_projects",
    "List Toggl projects",
    "List projects in a Toggl organization and workspace with optional pagination.",
    "read",
    z.object({
      organizationId: numericIdSchema("Organization ID").describe("Numeric Toggl organization ID (from toggl_list_organizations)."),
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(100).optional().describe("Projects per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "get_project",
    "Get Toggl project",
    "Retrieve full metadata for a single Toggl project by organizationId, workspaceId, and projectId.",
    "read",
    z.object({
      organizationId: numericIdSchema("Organization ID").describe("Numeric Toggl organization ID."),
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID."),
      projectId: numericIdSchema("Project ID").describe("Numeric Toggl project ID."),
    }).strict(),
  ),
  operation(
    "list_tags",
    "List Toggl workspace tags",
    "List tags in a Toggl workspace with optional pagination.",
    "read",
    z.object({
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(100).optional().describe("Tags per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "list_clients",
    "List Toggl workspace clients",
    "List clients in a Toggl workspace with optional pagination.",
    "read",
    z.object({
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(100).optional().describe("Clients per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "create_project",
    "Create Toggl project",
    "Create a new project in a Toggl organization and workspace.",
    "write",
    z.object({
      organizationId: numericIdSchema("Organization ID").describe("Numeric Toggl organization ID."),
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID."),
      name: z.string().trim().min(1).max(200).describe("Project name."),
      color: z.string().trim().regex(HEX_COLOR_RE, "Color must be a 6-digit hex code (e.g. '#5252D6').").optional().describe("Optional hex color code."),
      description: z.string().trim().max(2000).optional().describe("Optional project description."),
      active: z.boolean().optional().describe("Whether the project is active (default true)."),
      private: z.boolean().optional().describe("Whether the project is private (default false)."),
      billable: z.boolean().optional().describe("Whether the project is billable (default false)."),
    }).strict(),
  ),
  operation(
    "create_tag",
    "Create Toggl workspace tag",
    "Create a new tag in a Toggl workspace.",
    "write",
    z.object({
      workspaceId: numericIdSchema("Workspace ID").describe("Numeric Toggl workspace ID."),
      name: z.string().trim().min(1).max(100).describe("Tag name."),
    }).strict(),
  ),
];

export const TOGGL_TOOLS = togglOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function togglRisk(name: string): "read" | "write" | "destructive" {
  return togglOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(TOGGL_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, togglRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: togglRisk(tool.name),
}]));

export function isCurrentTogglCatalogEntry(entry: {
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

export function isTogglConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "toggl"
    && methodKey === TOGGL_METHOD
    && (url === TOGGL_API_URL || url === `${TOGGL_API_URL}/`);
}
