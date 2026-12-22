import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BASEROW_API_URL = "https://api.baserow.io";
export const BASEROW_METHOD = "database-token";

const positiveId = z.number().int().min(1).max(2_147_483_647);
const orderBySchema = z.string().trim().min(1).max(200).refine(
  (value) => !/[\r\n]/.test(value) && value.split(",").every((segment) => {
    const trimmed = segment.trim();
    const field = /^[+-]/.test(trimmed) ? trimmed.slice(1).trim() : trimmed;
    return field.length > 0;
  }),
  "orderBy must be a comma-separated list of non-empty field names optionally prefixed with + or -.",
);
const fieldValueSchema = z.union([
  z.string().max(10_000),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string().max(1000), z.number().finite(), z.boolean()])).max(100),
]);
const rowFieldsSchema = z.record(z.string().trim().min(1).max(120), fieldValueSchema).refine(
  (obj) => Object.keys(obj).length >= 1 && Object.keys(obj).length <= 50,
  "Provide between 1 and 50 row fields.",
);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `baserow_${key}`, title, description, risk, schema };
}

export const baserowOperations = [
  operation(
    "list_fields",
    "List Baserow table fields",
    "List the schema and field definitions (IDs, names, types, and select options) for a Baserow table.",
    "read",
    z.object({
      tableId: positiveId.describe("Numeric Baserow table ID."),
    }).strict(),
  ),
  operation(
    "list_rows",
    "List Baserow table rows",
    "List or search rows in a Baserow table using human-readable field names with pagination and optional sorting.",
    "read",
    z.object({
      tableId: positiveId.describe("Numeric Baserow table ID."),
      page: z.number().int().min(1).max(10_000).optional().describe("Page number (default 1)."),
      size: z.number().int().min(1).max(200).optional().describe("Rows per page (default 20, max 200)."),
      search: z.string().trim().min(1).max(200).optional().describe("Optional full-text search filter."),
      orderBy: orderBySchema.optional().describe("Optional comma-separated sort fields (prefix with - for descending)."),
    }).strict(),
  ),
  operation(
    "get_row",
    "Get Baserow row",
    "Retrieve a single row by table ID and row ID with human-readable field names.",
    "read",
    z.object({
      tableId: positiveId.describe("Numeric Baserow table ID."),
      rowId: positiveId.describe("Numeric row ID."),
    }).strict(),
  ),
  operation(
    "create_row",
    "Create Baserow row",
    "Create a new row in a Baserow table using human-readable field names.",
    "write",
    z.object({
      tableId: positiveId.describe("Numeric Baserow table ID."),
      fields: rowFieldsSchema.describe("Key-value map of field names to values for the new row."),
    }).strict(),
  ),
  operation(
    "update_row",
    "Update Baserow row",
    "Update one or more fields on an existing Baserow row using human-readable field names.",
    "write",
    z.object({
      tableId: positiveId.describe("Numeric Baserow table ID."),
      rowId: positiveId.describe("Numeric row ID."),
      fields: rowFieldsSchema.describe("Key-value map of field names to updated values."),
    }).strict(),
  ),
  operation(
    "delete_row",
    "Delete Baserow row",
    "Permanently move an existing row in a Baserow table to trash by table ID and row ID.",
    "destructive",
    z.object({
      tableId: positiveId.describe("Numeric Baserow table ID."),
      rowId: positiveId.describe("Numeric row ID."),
    }).strict(),
  ),
];

export const BASEROW_TOOLS = baserowOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function baserowRisk(name: string): "read" | "write" | "destructive" {
  return baserowOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(BASEROW_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, baserowRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: baserowRisk(tool.name),
}]));

export function isCurrentBaserowCatalogEntry(entry: {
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

export function isBaserowConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "baserow"
    && connection.config.connectionMethodKey === BASEROW_METHOD
    && (connection.config.url === BASEROW_API_URL || connection.config.url === `${BASEROW_API_URL}/`);
}
