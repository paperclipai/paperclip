import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FIBERY_API_SENTINEL_URL = "https://fibery.io/api";
export const FIBERY_METHOD = "rest-api-key";
export const fiberyWorkspaceSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/, "Workspace subdomain must contain only lowercase letters, numbers, and hyphens.");

const databaseName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("Exact Fibery database type name in 'Space/Database' format (e.g. 'Project Tracking/Task').");

const fieldName = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .describe("Exact Fibery field name (e.g. 'fibery/id', 'fibery/public-id', 'Project Tracking/name').");

const uuidSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "Expected a Fibery entity UUID.")
  .describe("Fibery entity UUID ('fibery/id').");

const orderByClause = z.object({
  field: fieldName,
  direction: z.enum(["asc", "desc"]).default("asc"),
}).strict();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `fibery_${name}`, title, description, risk, schema };
}

export const fiberyOperations = [
  operation(
    "list_databases",
    "List Fibery databases",
    "List databases in the Fibery workspace with their exact Space/Database names and fields.",
    "read",
    z.object({
      includeSystem: z.boolean().optional().describe("Include internal Fibery system types (default: false)."),
    }).strict(),
  ),
  operation(
    "get_database_schema",
    "Get Fibery database schema",
    "Inspect all fields and metadata for a single Fibery database (e.g. 'Project Tracking/Task').",
    "read",
    z.object({
      database: databaseName,
    }).strict(),
  ),
  operation(
    "query_entities",
    "Query Fibery entities",
    "Query entities from a Fibery database with field projection, optional filter, sorting, and pagination.",
    "read",
    z.object({
      database: databaseName,
      select: z.array(fieldName).min(1).max(50).optional().describe("Fields to return (default: ['fibery/id', 'fibery/public-id', 'fibery/creation-date', 'fibery/modification-date'])."),
      where: z.array(z.unknown()).min(1).max(20).optional().describe("Optional Fibery query 'q/where' predicate array, e.g. ['=', ['fibery/public-id'], '$pid']."),
      params: z.record(z.string().min(1).max(64), z.unknown()).optional().describe("Named parameter map for '$param' placeholders used in 'where'."),
      orderBy: z.array(orderByClause).max(5).optional().describe("Optional sort order clauses."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum entities to return (1-100, default: 25)."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default: 0)."),
    }).strict(),
  ),
  operation(
    "get_entity",
    "Get Fibery entity",
    "Fetch a single Fibery entity by 'id' (UUID) or 'publicId' from a database.",
    "read",
    z.object({
      database: databaseName,
      id: uuidSchema.optional(),
      publicId: z.string().trim().min(1).max(64).optional().describe("Human-readable Fibery public ID (e.g. '1')."),
      select: z.array(fieldName).min(1).max(50).optional().describe("Fields to return (default: ['fibery/id', 'fibery/public-id', 'fibery/creation-date', 'fibery/modification-date'])."),
    }).strict(),
  ),
  operation(
    "create_entity",
    "Create Fibery entity",
    "Create a new entity in a Fibery database using exact database and field names from the workspace schema.",
    "write",
    z.object({
      database: databaseName,
      entity: z.record(z.string().min(1).max(200), z.unknown()).describe("Key-value map of exact Fibery field names to values."),
    }).strict(),
  ),
  operation(
    "update_entity",
    "Update Fibery entity",
    "Update fields on an existing Fibery entity identified by its 'fibery/id' UUID.",
    "write",
    z.object({
      database: databaseName,
      id: uuidSchema,
      fields: z.record(z.string().min(1).max(200), z.unknown()).describe("Key-value map of exact Fibery field names to updated values."),
    }).strict(),
  ),
];

export const FIBERY_TOOLS = fiberyOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function fiberyRisk(name: string): "read" | "write" | "destructive" {
  return fiberyOperations.find(op => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(FIBERY_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, fiberyRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: fiberyRisk(tool.name),
}]));

export function isCurrentFiberyCatalogEntry(entry: {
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

export function isFiberyConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "fibery"
    && connection.config.connectionMethodKey === FIBERY_METHOD
    && (connection.config.url === FIBERY_API_SENTINEL_URL || connection.config.url === `${FIBERY_API_SENTINEL_URL}/`);
}
