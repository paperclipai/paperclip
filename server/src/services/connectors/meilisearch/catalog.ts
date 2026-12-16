import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MEILISEARCH_DEFAULT_URL = "https://cloud.meilisearch.com";
export const MEILISEARCH_METHOD = "rest-api-key";

const indexUid = z.string().trim().regex(/^[a-zA-Z0-9_-]{1,128}$/, "Index UID must contain only letters, digits, '-' or '_'.");
const fieldName = z.string().trim().regex(/^[a-zA-Z0-9_.*-]{1,128}$/, "Must be a valid attribute name.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `meilisearch_${name}`, title, description, risk, schema };
}

export const meilisearchOperations = [
  operation(
    "get_version",
    "Get Meilisearch version",
    "Return the connected Meilisearch Cloud instance version and commit metadata.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_indexes",
    "List Meilisearch indexes",
    "List search indexes in the connected Meilisearch project with primary keys and timestamps.",
    "read",
    z.object({
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum indexes to return (1–100, default 20)."),
    }).strict(),
  ),
  operation(
    "get_index_stats",
    "Get index statistics",
    "Return document count, indexing status, and field distribution for a Meilisearch index.",
    "read",
    z.object({
      indexUid: indexUid.describe("Meilisearch index UID."),
    }).strict(),
  ),
  operation(
    "list_documents",
    "List documents in index",
    "List documents stored in a Meilisearch index with optional offset, limit, and attribute projection.",
    "read",
    z.object({
      indexUid: indexUid.describe("Meilisearch index UID."),
      offset: z.number().int().min(0).max(100_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum documents to return (1–100, default 20)."),
      fields: z.array(fieldName).min(1).max(50).optional().describe("Optional list of document attributes to return."),
    }).strict(),
  ),
  operation(
    "search",
    "Search Meilisearch index",
    "Run a full-text search query against a Meilisearch index with optional filters, sorting, facets, and pagination.",
    "read",
    z.object({
      indexUid: indexUid.describe("Meilisearch index UID."),
      q: z.string().max(512).describe("Search query string (empty string returns all matching documents)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum hits to return (1–100, default 20)."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      filter: z.string().trim().min(1).max(1024).optional().describe("Optional Meilisearch filter expression."),
      sort: z.array(z.string().trim().min(1).max(128)).max(10).optional().describe("Optional sort expressions (e.g. ['createdAt:desc'])."),
      attributesToRetrieve: z.array(fieldName).min(1).max(50).optional().describe("Optional list of attributes to return per hit."),
    }).strict(),
  ),
  operation(
    "list_tasks",
    "List Meilisearch tasks",
    "List recent asynchronous indexing and management tasks with status, type, and duration.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum tasks to return (1–100, default 20)."),
      from: z.number().int().min(0).optional().describe("Task UID cursor to paginate backwards from."),
      indexUids: z.array(indexUid).min(1).max(20).optional().describe("Optional index UIDs to filter by."),
      statuses: z.array(z.enum(["enqueued", "processing", "succeeded", "failed", "canceled"])).min(1).max(5).optional().describe("Optional task status filters."),
    }).strict(),
  ),
  operation(
    "create_index",
    "Create Meilisearch index",
    "Enqueue creation of a new Meilisearch search index with an optional primary key attribute.",
    "write",
    z.object({
      uid: indexUid.describe("New index UID."),
      primaryKey: fieldName.optional().describe("Optional primary key attribute name (e.g. 'id')."),
    }).strict(),
  ),
  operation(
    "add_documents",
    "Add or replace documents",
    "Enqueue adding or replacing up to 100 JSON documents in a Meilisearch index.",
    "write",
    z.object({
      indexUid: indexUid.describe("Target Meilisearch index UID."),
      documents: z.array(z.record(z.string(), z.unknown())).min(1).max(100).describe("Array of JSON document objects (1–100)."),
      primaryKey: fieldName.optional().describe("Optional primary key attribute name if the index has none yet."),
    }).strict(),
  ),
];

export const MEILISEARCH_TOOLS = meilisearchOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function meilisearchRisk(name: string): "read" | "write" | "destructive" {
  return meilisearchOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(MEILISEARCH_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, meilisearchRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: meilisearchRisk(tool.name),
}]));

export function isCurrentMeilisearchCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isMeilisearchConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "meilisearch"
    && connection.config.connectionMethodKey === MEILISEARCH_METHOD;
}
