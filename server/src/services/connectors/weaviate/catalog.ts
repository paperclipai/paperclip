import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WEAVIATE_API_URL = "https://api.weaviate.cloud/v1";
export const WEAVIATE_METHOD = "rest-api-key";

const classNameSchema = z.string().trim().regex(/^[A-Z][A-Za-z0-9_]{0,127}$/, "Collection name must start with an uppercase letter and use only letters, digits, or underscores.");
const objectIdSchema = z.string().trim().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "Object ID must be a valid UUID.");
const propertyNameSchema = z.string().trim().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/, "Property name must be a valid identifier.");

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `weaviate_${key}`, title, description, risk, schema };
}

export const weaviateOperations = [
  operation(
    "get_meta",
    "Get Weaviate cluster metadata",
    "Return Weaviate server version, edition, license status, and enabled module names.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_collections",
    "List Weaviate collections",
    "List collections (classes) and their property definitions in the Weaviate Cloud cluster schema.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_collection",
    "Get Weaviate collection schema",
    "Retrieve the schema and property definitions for a single Weaviate collection by class name.",
    "read",
    z.object({
      className: classNameSchema.describe("Weaviate collection (class) name."),
    }).strict(),
  ),
  operation(
    "list_objects",
    "List Weaviate objects",
    "List objects stored in a Weaviate collection with optional pagination.",
    "read",
    z.object({
      className: classNameSchema.describe("Weaviate collection (class) name."),
      limit: z.number().int().min(1).max(100).optional().describe("Max objects to return (default 25, max 100)."),
      offset: z.number().int().min(0).max(10000).optional().describe("Number of objects to skip."),
      after: objectIdSchema.optional().describe("Cursor UUID of the last object from a previous page."),
    }).strict(),
  ),
  operation(
    "get_object",
    "Get Weaviate object",
    "Retrieve a single object and its properties from a Weaviate collection by UUID.",
    "read",
    z.object({
      className: classNameSchema.describe("Weaviate collection (class) name."),
      id: objectIdSchema.describe("Object UUID."),
    }).strict(),
  ),
  operation(
    "create_collection",
    "Create Weaviate collection",
    "Create a new collection (class) with property definitions in the Weaviate Cloud cluster schema.",
    "write",
    z.object({
      className: classNameSchema.describe("New collection (class) name (PascalCase)."),
      description: z.string().trim().max(500).optional().describe("Optional collection description."),
      properties: z.array(z.object({
        name: propertyNameSchema.describe("Property name."),
        dataType: z.array(z.string().trim().min(1).max(50)).min(1).max(5).describe("Weaviate data types (e.g. ['text'])."),
        description: z.string().trim().max(300).optional().describe("Optional property description."),
      }).strict()).max(50).optional().describe("Optional list of collection properties."),
    }).strict(),
  ),
  operation(
    "create_object",
    "Create Weaviate object",
    "Insert a new object with properties into an existing Weaviate collection.",
    "write",
    z.object({
      className: classNameSchema.describe("Target Weaviate collection (class) name."),
      properties: z.record(z.string().min(1).max(128), z.unknown()).describe("Key-value object properties matching the collection schema."),
      id: objectIdSchema.optional().describe("Optional deterministic UUID for the new object."),
    }).strict(),
  ),
];

export const WEAVIATE_TOOLS = weaviateOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function weaviateRisk(name: string): "read" | "write" | "destructive" {
  return weaviateOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(WEAVIATE_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, weaviateRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: weaviateRisk(tool.name),
}]));

export function isCurrentWeaviateCatalogEntry(entry: {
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

export function isWeaviateConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "weaviate"
    && connection.config.connectionMethodKey === WEAVIATE_METHOD
    && (connection.config.url === WEAVIATE_API_URL || connection.config.url === `${WEAVIATE_API_URL}/`);
}
