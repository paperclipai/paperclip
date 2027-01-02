import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PINECONE_API_URL = "https://api.pinecone.io";
export const PINECONE_API_VERSION = "2024-07";
export const PINECONE_METHOD = "rest-api-key";
export const PINECONE_HOST_PATTERN =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.pinecone\.io$/i;

const indexName = z
  .string()
  .min(1)
  .max(45)
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,43}[a-z0-9])?$/, "Index name must be lowercase alphanumeric with hyphens.")
  .describe("Pinecone index name (e.g. paperclip-test).");

const namespace = z.string().max(256).optional().describe("Optional namespace inside the index (empty string for default namespace).");
const vectorId = z.string().min(1).max(512).describe("Vector record ID.");
const vectorValues = z.array(z.number().finite()).min(1).max(20_000).describe("Dense vector values.");
const metadataRecord = z.record(z.string(), z.unknown()).describe("Flat JSON metadata key/value map.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodTypeAny,
) {
  return { name: `pinecone_${name}`, title, description, risk, schema };
}

export const pineconeOperations = [
  operation(
    "list_indexes",
    "List Pinecone indexes",
    "List all vector indexes in the connected Pinecone project with their hostnames, dimensions, metrics, and status.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "describe_index",
    "Describe Pinecone index",
    "Return detailed configuration, host, dimension, metric, spec, and readiness status for a Pinecone index.",
    "read",
    z.object({ indexName }).strict(),
  ),
  operation(
    "list_collections",
    "List Pinecone collections",
    "List all static index collections in the connected Pinecone project.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "describe_index_stats",
    "Describe Pinecone index stats",
    "Return total vector count, dimension, index fullness, and per-namespace vector counts for a Pinecone index.",
    "read",
    z
      .object({
        indexName,
        filter: z.record(z.string(), z.unknown()).optional().describe("Optional metadata filter expression."),
      })
      .strict(),
  ),
  operation(
    "query_vectors",
    "Query Pinecone vectors",
    "Search a Pinecone index for the top-K nearest vectors by dense query vector or existing vector ID, with optional metadata filter.",
    "read",
    z
      .object({
        indexName,
        vector: vectorValues.optional(),
        id: vectorId.optional().describe("Query using the stored vector for this record ID instead of supplying vector values."),
        topK: z.number().int().min(1).max(1000).default(10).describe("Maximum number of nearest matches to return (1-1000)."),
        namespace,
        filter: z.record(z.string(), z.unknown()).optional().describe("Optional metadata filter expression."),
        includeValues: z.boolean().optional().describe("Include raw vector values in matches (default false)."),
        includeMetadata: z.boolean().optional().describe("Include vector metadata in matches (default true)."),
      })
      .strict()
      .refine((v) => (v.vector !== undefined) !== (v.id !== undefined), {
        message: "Provide exactly one of vector or id.",
      }),
  ),
  operation(
    "fetch_vectors",
    "Fetch Pinecone vectors",
    "Fetch one or more vectors by ID from a Pinecone index.",
    "read",
    z
      .object({
        indexName,
        ids: z.array(vectorId).min(1).max(100).describe("List of 1-100 vector IDs to fetch."),
        namespace,
      })
      .strict(),
  ),
  operation(
    "upsert_vectors",
    "Upsert Pinecone vectors",
    "Insert or overwrite one or more dense vectors (with optional metadata) in a Pinecone index.",
    "write",
    z
      .object({
        indexName,
        namespace,
        vectors: z
          .array(
            z
              .object({
                id: vectorId,
                values: vectorValues,
                metadata: metadataRecord.optional(),
              })
              .strict(),
          )
          .min(1)
          .max(100)
          .describe("List of 1-100 vectors to upsert."),
      })
      .strict(),
  ),
  operation(
    "update_vector",
    "Update Pinecone vector",
    "Update values and/or metadata on an existing vector in a Pinecone index.",
    "write",
    z
      .object({
        indexName,
        id: vectorId,
        namespace,
        values: vectorValues.optional(),
        setMetadata: metadataRecord.optional().describe("Metadata fields to merge onto the vector."),
      })
      .strict()
      .refine((v) => v.values !== undefined || v.setMetadata !== undefined, {
        message: "Provide at least one of values or setMetadata.",
      }),
  ),
  operation(
    "create_serverless_index",
    "Create Pinecone serverless index",
    "Create a new serverless Pinecone index with a name, dimension, similarity metric, cloud provider, and region.",
    "write",
    z
      .object({
        name: indexName,
        dimension: z.number().int().min(1).max(20_000).describe("Vector dimension size."),
        metric: z.enum(["cosine", "euclidean", "dotproduct"]).default("cosine").describe("Distance metric."),
        cloud: z.enum(["aws", "gcp", "azure"]).default("aws").describe("Serverless cloud provider."),
        region: z
          .string()
          .min(2)
          .max(64)
          .regex(/^[a-z0-9-]+$/, "Invalid cloud region.")
          .default("us-east-1")
          .describe("Serverless cloud region (e.g. us-east-1)."),
      })
      .strict(),
  ),
] as const;

export const PINECONE_TOOLS = pineconeOperations.map((item) => ({
  name: item.name,
  title: item.title,
  description: item.description,
  inputSchema: z.toJSONSchema(item.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: item.risk === "read",
    destructiveHint: item.risk === "destructive",
    idempotentHint: item.risk === "read",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, (typeof PINECONE_TOOLS)[number]>(PINECONE_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(pineconeOperations.map((op) => [op.name, op.risk]));

export function pineconeRisk(toolName: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(toolName) ?? "write";
}

export function isCurrentPineconeCatalogEntry(entry: {
  toolName: string;
  riskLevel: string;
  versionHash: string;
  schemaHash?: string | null;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = pineconeRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}

export function isPineconeConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const source = connection.config?.sourceTemplateKey;
  const method = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api" && source === "pinecone" && (method === undefined || method === PINECONE_METHOD);
}
