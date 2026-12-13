import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ZEP_API_URL = "https://api.getzep.com/api/v2";
export const ZEP_METHOD = "rest-api-key";

const safeId = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (v) => !v.includes("/") && !v.includes("\\") && !v.includes("..") && !/[\r\n]/.test(v),
    "Identifier must not contain path separators, '..', or control characters.",
  );

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `zep_${name}`, title, description, risk, schema };
}

export const zepOperations = [
  operation(
    "list_users",
    "List Zep users",
    "List users in the connected Zep Cloud project ordered by creation time.",
    "read",
    z
      .object({
        pageNumber: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Number of users per page (1-100, default 20)."),
      })
      .strict(),
  ),
  operation(
    "get_user",
    "Get Zep user",
    "Fetch metadata and graph UUID for a single Zep user by userId.",
    "read",
    z
      .object({
        userId: safeId.describe("The Zep user_id to look up."),
      })
      .strict(),
  ),
  operation(
    "list_graphs",
    "List Zep graphs",
    "List shared knowledge graphs in the connected Zep Cloud project.",
    "read",
    z
      .object({
        pageNumber: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Number of graphs per page (1-100, default 20)."),
      })
      .strict(),
  ),
  operation(
    "list_threads",
    "List Zep threads",
    "List conversation threads in the connected Zep Cloud project.",
    "read",
    z
      .object({
        pageNumber: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
        pageSize: z.number().int().min(1).max(100).optional().describe("Number of threads per page (1-100, default 20)."),
      })
      .strict(),
  ),
  operation(
    "search_graph",
    "Search Zep knowledge graph",
    "Search facts (edges), entities (nodes), or episodes in a user's graph or a shared Zep graph (read-only).",
    "read",
    z
      .object({
        query: z.string().min(1).max(1000).describe("Natural-language search query."),
        userId: safeId.optional().describe("Target user_id (provide either userId or graphId, not both)."),
        graphId: safeId.optional().describe("Target shared graph_id (provide either userId or graphId, not both)."),
        scope: z.enum(["edges", "nodes", "episodes"]).optional().describe("Search scope: edges (facts), nodes (entities), or episodes."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum results to return (1-50, default 10)."),
      })
      .strict()
      .refine((v) => Boolean(v.userId) !== Boolean(v.graphId), {
        message: "Provide exactly one of userId or graphId.",
      }),
  ),
  operation(
    "add_graph_data",
    "Add data to Zep graph",
    "Ingest a text, JSON, or message episode into a user's Zep graph or a shared graph.",
    "write",
    z
      .object({
        data: z.string().min(1).max(32768).describe("Episode payload string (plain text, JSON string, or message)."),
        type: z.enum(["text", "json", "message"]).describe("Episode payload type."),
        userId: safeId.optional().describe("Target user_id (provide either userId or graphId, not both)."),
        graphId: safeId.optional().describe("Target shared graph_id (provide either userId or graphId, not both)."),
      })
      .strict()
      .refine((v) => Boolean(v.userId) !== Boolean(v.graphId), {
        message: "Provide exactly one of userId or graphId.",
      }),
  ),
] as const;

export const ZEP_TOOLS = zepOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
  },
}));

const TOOL_BY_NAME = new Map(ZEP_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(
  zepOperations.map((op) => [op.name, op.risk]),
);

export function zepRisk(name: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(name) ?? "write";
}

export function isZepConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "zep" &&
    connection.config?.connectionMethodKey === ZEP_METHOD &&
    (connection.config?.url === ZEP_API_URL || connection.config?.url === `${ZEP_API_URL}/`)
  );
}

export function isCurrentZepCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = zepRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.schemaHash === stableHash(tool.inputSchema) &&
    entry.versionHash === descriptorHash(tool, risk)
  );
}
