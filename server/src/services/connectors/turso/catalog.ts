import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TURSO_API_URL = "https://api.turso.tech/v1";
export const TURSO_METHOD = "rest-api-key";

export interface TursoToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: "read" | "write" | "destructive";
  inputSchema: Record<string, unknown>;
}

const SLUG_SCHEMA = {
  type: "string",
  pattern: "^[a-z0-9][a-z0-9-]{0,62}$",
  description: "Lowercase alphanumeric slug with hyphens.",
};

export const TURSO_TOOLS: readonly TursoToolDefinition[] = [
  {
    name: "turso_list_organizations",
    title: "List Turso organizations",
    description: "List Turso organizations accessible to the authenticated Platform API token.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "turso_list_groups",
    title: "List Turso groups",
    description: "List database groups and their active edge locations in a Turso organization.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["orgSlug"],
      properties: {
        orgSlug: { ...SLUG_SCHEMA, description: "Turso organization slug." },
      },
    },
  },
  {
    name: "turso_list_databases",
    title: "List Turso databases",
    description: "List libSQL databases in a Turso organization, optionally filtered by group.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["orgSlug"],
      properties: {
        orgSlug: { ...SLUG_SCHEMA, description: "Turso organization slug." },
        group: { ...SLUG_SCHEMA, description: "Optional Turso group name filter." },
      },
    },
  },
  {
    name: "turso_get_database",
    title: "Get Turso database details",
    description: "Fetch metadata, hostname, regions, and status for a single Turso database.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["orgSlug", "databaseName"],
      properties: {
        orgSlug: { ...SLUG_SCHEMA, description: "Turso organization slug." },
        databaseName: { ...SLUG_SCHEMA, description: "Turso database name." },
      },
    },
  },
  {
    name: "turso_get_database_usage",
    title: "Get Turso database usage",
    description: "Fetch rows read, rows written, storage bytes, and bytes synced for a Turso database.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["orgSlug", "databaseName"],
      properties: {
        orgSlug: { ...SLUG_SCHEMA, description: "Turso organization slug." },
        databaseName: { ...SLUG_SCHEMA, description: "Turso database name." },
      },
    },
  },
  {
    name: "turso_list_locations",
    title: "List Turso locations",
    description: "List available Turso cloud and edge region codes and descriptions.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "turso_create_database",
    title: "Create Turso database",
    description: "Create a new libSQL database in a Turso organization and group.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["orgSlug", "name", "group"],
      properties: {
        orgSlug: { ...SLUG_SCHEMA, description: "Turso organization slug." },
        name: { ...SLUG_SCHEMA, description: "New database name (lowercase letters, digits, hyphens)." },
        group: { ...SLUG_SCHEMA, description: "Existing Turso group name (e.g. default)." },
        sizeLimit: {
          type: "string",
          pattern: "^[0-9]+(?:mb|gb|kb)$",
          description: "Optional storage size limit (e.g. 500mb, 1gb).",
        },
        isSchema: { type: "boolean", description: "Whether to mark this database as a schema database." },
      },
    },
  },
  {
    name: "turso_delete_database",
    title: "Delete Turso database",
    description: "Permanently delete a Turso database from an organization.",
    riskLevel: "destructive",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["orgSlug", "databaseName"],
      properties: {
        orgSlug: { ...SLUG_SCHEMA, description: "Turso organization slug." },
        databaseName: { ...SLUG_SCHEMA, description: "Turso database name to delete." },
      },
    },
  },
] as const;

export const TURSO_CATALOG_TOOLS = TURSO_TOOLS.map(({ name, title, description, riskLevel, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: riskLevel === "read",
    destructiveHint: riskLevel === "destructive",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, TursoToolDefinition>(TURSO_TOOLS.map((t) => [t.name, t]));
const HASH_BY_NAME = new Map<string, { schemaHash: string; versionHash: string; riskLevel: "read" | "write" | "destructive" }>(
  TURSO_CATALOG_TOOLS.map((t) => {
    const riskLevel = TOOL_BY_NAME.get(t.name)!.riskLevel;
    return [
      t.name,
      {
        schemaHash: stableHash(t.inputSchema),
        versionHash: descriptorHash(t, riskLevel),
        riskLevel,
      },
    ];
  }),
);

export function tursoRisk(name: string): "read" | "write" | "destructive" {
  return TOOL_BY_NAME.get(name)?.riskLevel ?? "destructive";
}

export function isTursoConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "turso" &&
    connection.config.connectionMethodKey === TURSO_METHOD &&
    (connection.config.url === TURSO_API_URL || connection.config.url === `${TURSO_API_URL}/`)
  );
}

export function isCurrentTursoCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = HASH_BY_NAME.get(entry.toolName);
  if (!current) return false;
  return (
    entry.riskLevel === current.riskLevel &&
    entry.schemaHash === current.schemaHash &&
    entry.versionHash === current.versionHash
  );
}
