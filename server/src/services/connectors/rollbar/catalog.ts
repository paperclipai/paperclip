import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ROLLBAR_API_URL = "https://api.rollbar.com/api/1";
export const ROLLBAR_METHOD = "rest-api-key";

export const rollbarNumericId = z
  .string()
  .min(1)
  .max(20)
  .regex(/^[0-9]+$/, "Identifier must be a positive numeric Rollbar ID.");

const itemStatus = z.enum(["active", "resolved", "muted", "archived"]);
const itemLevel = z.enum(["critical", "error", "warning", "info", "debug"]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `rollbar_${name}`, title, description, risk, schema };
}

export const rollbarOperations = [
  operation(
    "list_items",
    "List Rollbar items",
    "List Rollbar error items in the project with optional status, level, environment, query, page, and limit filters.",
    "read",
    z
      .object({
        status: itemStatus.optional().describe("Filter by item status (active, resolved, muted, archived)."),
        level: itemLevel.optional().describe("Filter by item level (critical, error, warning, info, debug)."),
        environment: z.string().min(1).max(128).optional().describe("Filter by environment name (e.g. 'production')."),
        query: z.string().min(1).max(256).optional().describe("Optional search query string."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum items to return (1-100)."),
      })
      .strict(),
  ),
  operation(
    "get_item",
    "Get Rollbar item",
    "Fetch detailed metadata for a single Rollbar item by its numeric item ID.",
    "read",
    z
      .object({
        itemId: rollbarNumericId.describe("Numeric Rollbar item ID (e.g. '1821587271')."),
      })
      .strict(),
  ),
  operation(
    "list_item_instances",
    "List occurrences for Rollbar item",
    "List recent error occurrences (instances) for a specific Rollbar item ID.",
    "read",
    z
      .object({
        itemId: rollbarNumericId.describe("Numeric Rollbar item ID."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
      })
      .strict(),
  ),
  operation(
    "get_instance",
    "Get Rollbar occurrence",
    "Fetch full payload and stack trace details for a specific Rollbar occurrence (instance) ID.",
    "read",
    z
      .object({
        instanceId: rollbarNumericId.describe("Numeric Rollbar occurrence/instance ID."),
      })
      .strict(),
  ),
  operation(
    "list_deploys",
    "List Rollbar deploys",
    "List recorded deployments for the Rollbar project.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
      })
      .strict(),
  ),
  operation(
    "list_environments",
    "List Rollbar environments",
    "List environments configured in the Rollbar project.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
      })
      .strict(),
  ),
  operation(
    "update_item",
    "Update Rollbar item",
    "Update a Rollbar item's status, level, title, resolved version, or assigned user.",
    "write",
    z
      .object({
        itemId: rollbarNumericId.describe("Numeric Rollbar item ID to update."),
        status: itemStatus.optional().describe("New item status (active, resolved, muted, archived)."),
        level: itemLevel.optional().describe("New item severity level (critical, error, warning, info, debug)."),
        title: z.string().min(1).max(255).optional().describe("Updated item title."),
        resolvedInVersion: z.string().min(1).max(128).optional().describe("Code version in which the item was resolved."),
        assignedUserId: z.number().int().min(1).optional().describe("Rollbar numeric user ID to assign."),
      })
      .strict(),
  ),
] as const;

export const ROLLBAR_TOOLS = rollbarOperations.map(
  ({ name, title, description, risk, schema }) => ({
    name,
    title,
    description,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    annotations: {
      readOnlyHint: risk === "read",
      destructiveHint: risk === "destructive",
      idempotentHint: risk === "read",
      openWorldHint: true,
    },
  }),
);

export const ROLLBAR_TOOL_BY_NAME = new Map<
  string,
  (typeof rollbarOperations)[number]
>(rollbarOperations.map((op) => [op.name, op]));

export function rollbarRisk(name: string): "read" | "write" | "destructive" {
  return ROLLBAR_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  ROLLBAR_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, rollbarRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: rollbarRisk(tool.name),
    },
  ]),
);

export function isCurrentRollbarCatalogEntry(entry: {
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

export function isRollbarConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "rollbar" &&
    connection.config.connectionMethodKey === ROLLBAR_METHOD &&
    (connection.config.url === ROLLBAR_API_URL ||
      connection.config.url === `${ROLLBAR_API_URL}/`)
  );
}
