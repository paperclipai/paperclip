import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NOCODB_API_URL = "https://app.nocodb.com";
export const NOCODB_METHOD = "rest-api-key";

const idSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid NocoDB identifier");
const recordIdSchema = z.union([
  z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid NocoDB record ID"),
  z.number().int().positive(),
]);
const fieldNameSchema = z.string().trim().min(1).max(128).refine((v) => !/[\r\n,]/.test(v), "Invalid field name");
const fieldsObjectSchema = z
  .record(z.string().trim().min(1).max(128), z.unknown())
  .refine((obj) => Object.keys(obj).length > 0, "fields must include at least one key");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `nocodb_${name}`, title, description, risk, schema };
}

export const nocodbOperations = [
  operation(
    "list_workspaces",
    "List NocoDB workspaces",
    "List NocoDB Cloud workspaces accessible to the connected API token.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_bases",
    "List NocoDB bases",
    "List bases (projects) inside a NocoDB Cloud workspace.",
    "read",
    z.object({
      workspaceId: idSchema.describe("NocoDB workspace ID (from nocodb_list_workspaces)."),
    }).strict(),
  ),
  operation(
    "list_tables",
    "List NocoDB tables",
    "List tables inside a NocoDB base.",
    "read",
    z.object({
      baseId: idSchema.describe("NocoDB base ID (from nocodb_list_bases)."),
    }).strict(),
  ),
  operation(
    "list_records",
    "List NocoDB table records",
    "List, filter, sort, and paginate records in a NocoDB table.",
    "read",
    z.object({
      tableId: idSchema.describe("NocoDB table ID (from nocodb_list_tables)."),
      viewId: idSchema.optional().describe("Optional NocoDB view ID."),
      fields: z.array(fieldNameSchema).max(50).optional().describe("Optional list of column names to return."),
      where: z.string().trim().min(1).max(500).optional().describe("Optional NocoDB filter expression (e.g. (Title,eq,Alpha))."),
      sort: z.string().trim().min(1).max(200).optional().describe("Optional sort expression (e.g. -CreatedAt or Title)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum records to return (1-100, default 25)."),
      offset: z.number().int().min(0).max(100000).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_record",
    "Get NocoDB record",
    "Retrieve a single record by ID from a NocoDB table.",
    "read",
    z.object({
      tableId: idSchema.describe("NocoDB table ID."),
      recordId: recordIdSchema.describe("Record ID (numeric or string primary key)."),
      fields: z.array(fieldNameSchema).max(50).optional().describe("Optional list of column names to return."),
    }).strict(),
  ),
  operation(
    "create_record",
    "Create NocoDB record",
    "Insert a new record into a NocoDB table.",
    "write",
    z.object({
      tableId: idSchema.describe("NocoDB table ID."),
      fields: fieldsObjectSchema.describe("Key-value map of column names to values for the new record."),
    }).strict(),
  ),
  operation(
    "update_record",
    "Update NocoDB record",
    "Update fields on an existing record in a NocoDB table by record ID.",
    "write",
    z.object({
      tableId: idSchema.describe("NocoDB table ID."),
      recordId: recordIdSchema.describe("Primary key ID of the record to update."),
      fields: fieldsObjectSchema.describe("Key-value map of column names to updated values."),
    }).strict(),
  ),
  operation(
    "delete_record",
    "Delete NocoDB record",
    "Permanently delete a record from a NocoDB table by record ID.",
    "destructive",
    z.object({
      tableId: idSchema.describe("NocoDB table ID."),
      recordId: recordIdSchema.describe("Primary key ID of the record to delete."),
    }).strict(),
  ),
] as const;

export type NocoDbOperation = (typeof nocodbOperations)[number];
export type NocoDbToolName = NocoDbOperation["name"];

const operationByName = new Map<string, NocoDbOperation>(
  nocodbOperations.map((op) => [op.name, op]),
);

export function nocodbOperation(name: string): NocoDbOperation | undefined {
  return operationByName.get(name);
}

export function nocodbRisk(name: string): "read" | "write" | "destructive" {
  return operationByName.get(name)?.risk ?? "write";
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return rest;
}

export const NOCODB_TOOLS = nocodbOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.name === "nocodb_delete_record",
    idempotentHint: op.risk === "read" || op.name === "nocodb_update_record",
    openWorldHint: true,
  },
}));

const catalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: string }>(
  NOCODB_TOOLS.map((tool) => {
    const riskLevel = nocodbRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isCurrentNocoDbCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = catalogHashes.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
