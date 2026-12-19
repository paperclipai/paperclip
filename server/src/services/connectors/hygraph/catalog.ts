import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HYGRAPH_API_URL = "https://api-us-east-1.hygraph.com";
export const HYGRAPH_METHOD = "rest-api-key";

const CONTENT_ENDPOINT_RE =
  /^https:\/\/[a-z0-9-]+\.(?:cdn\.)?hygraph\.com\/(?:content\/[A-Za-z0-9_-]{4,64}\/[A-Za-z0-9_.-]{1,64}|v2\/[A-Za-z0-9_-]{4,64}\/[A-Za-z0-9_.-]{1,64})\/?$/;
const ASSET_ID_RE = /^[A-Za-z0-9_-]{4,64}$/;
const STAGE_SCHEMA = z.enum(["PUBLISHED", "DRAFT"]);

export const hygraphContentEndpointSchema = z
  .string()
  .trim()
  .max(256)
  .regex(
    CONTENT_ENDPOINT_RE,
    "Hygraph Content API endpoint must be a valid https://<region>.cdn.hygraph.com/content/<projectId>/<env> URL",
  );

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `hygraph_${name}`, title, description, risk, schema };
}

export const hygraphOperations = [
  operation(
    "introspect_schema",
    "Inspect Hygraph GraphQL schema",
    "List available root query and mutation field names on the connected Hygraph Content API endpoint.",
    "read",
    z.object({
      includeMutations: z.boolean().optional().describe("Include root mutation field names (default true)."),
    }).strict(),
  ),
  operation(
    "query",
    "Run read-only Hygraph GraphQL query",
    "Execute a read-only GraphQL query against the connected Hygraph Content API endpoint (mutations and subscriptions are rejected).",
    "read",
    z.object({
      query: z.string().trim().min(3).max(32_000).describe("GraphQL query document (read-only)."),
      variables: z.record(z.string(), z.unknown()).optional().describe("Optional GraphQL variables object."),
      operationName: z.string().trim().min(1).max(120).optional().describe("Optional GraphQL operation name."),
    }).strict(),
  ),
  operation(
    "list_assets",
    "List Hygraph assets",
    "List uploaded media assets in the connected Hygraph project with optional pagination and stage filter.",
    "read",
    z.object({
      first: z.number().int().min(1).max(100).optional().describe("Maximum assets to return (1-100, default 20)."),
      skip: z.number().int().min(0).max(10_000).optional().describe("Number of assets to skip."),
      stage: STAGE_SCHEMA.optional().describe("Content stage: PUBLISHED or DRAFT (default PUBLISHED)."),
    }).strict(),
  ),
  operation(
    "get_asset",
    "Get Hygraph asset details",
    "Fetch metadata and delivery URL for a single Hygraph asset by ID.",
    "read",
    z.object({
      id: z.string().trim().regex(ASSET_ID_RE, "Invalid Hygraph asset ID").describe("Hygraph asset ID."),
      stage: STAGE_SCHEMA.optional().describe("Content stage: PUBLISHED or DRAFT (default PUBLISHED)."),
    }).strict(),
  ),
  operation(
    "mutate",
    "Run Hygraph GraphQL mutation",
    "Execute a GraphQL mutation (create, update, publish, unpublish, or delete content entries) against the connected Hygraph Content API endpoint.",
    "destructive",
    z.object({
      mutation: z.string().trim().min(10).max(32_000).describe("GraphQL mutation document (must begin with 'mutation')."),
      variables: z.record(z.string(), z.unknown()).optional().describe("Optional GraphQL variables object."),
      operationName: z.string().trim().min(1).max(120).optional().describe("Optional GraphQL operation name."),
    }).strict(),
  ),
];

export const HYGRAPH_TOOLS = hygraphOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function hygraphRisk(name: string): "read" | "write" | "destructive" {
  return hygraphOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  HYGRAPH_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, hygraphRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: hygraphRisk(tool.name),
    },
  ]),
);

export function isCurrentHygraphCatalogEntry(entry: {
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

export function isHygraphConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "hygraph" &&
    connection.config.connectionMethodKey === HYGRAPH_METHOD
  );
}
