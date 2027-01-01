import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HIGHTOUCH_API_URL = "https://api.hightouch.com/api/v1";
export const HIGHTOUCH_METHOD = "rest-api-key";

const RESOURCE_ID_RE = /^[A-Za-z0-9_-]{1,128}$/;

const resourceIdSchema = (label: string) =>
  z.string().trim().regex(RESOURCE_ID_RE, `${label} must be a valid Hightouch resource ID.`);

const limitSchema = z.number().int().min(1).max(100).optional();
const cursorSchema = z.string().trim().min(1).max(512).optional();
const orderBySchema = z.enum(["id", "createdAt", "updatedAt"]).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `hightouch_${name}`, title, description, risk, schema };
}

export const hightouchOperations = [
  operation(
    "list_syncs",
    "List Hightouch syncs",
    "List Reverse ETL syncs in the connected Hightouch workspace with optional model, destination, and pagination filters.",
    "read",
    z.object({
      modelId: resourceIdSchema("Model ID").optional().describe("Optional Hightouch model ID filter."),
      destinationId: resourceIdSchema("Destination ID").optional().describe("Optional Hightouch destination ID filter."),
      orderBy: orderBySchema.describe("Optional sort field (id, createdAt, or updatedAt)."),
      limit: limitSchema.describe("Maximum syncs to return (1-100, default 50)."),
      after: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
  operation(
    "get_sync",
    "Get Hightouch sync",
    "Retrieve configuration, schedule, and status details for a single Hightouch sync by syncId.",
    "read",
    z.object({
      syncId: resourceIdSchema("Sync ID").describe("Hightouch sync ID."),
    }).strict(),
  ),
  operation(
    "list_sync_runs",
    "List Hightouch sync runs",
    "List execution history, row counts, and status for a Hightouch sync by syncId.",
    "read",
    z.object({
      syncId: resourceIdSchema("Sync ID").describe("Hightouch sync ID."),
      runId: resourceIdSchema("Run ID").optional().describe("Optional specific sync run ID filter."),
      within: z.number().int().min(1).max(365).optional().describe("Optional lookback window in days (1-365)."),
      orderBy: z.enum(["id", "startedAt", "finishedAt"]).optional().describe("Optional sort field."),
      limit: limitSchema.describe("Maximum runs to return (1-100, default 50)."),
      after: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
  operation(
    "trigger_sync",
    "Trigger Hightouch sync",
    "Manually trigger a Hightouch sync run by syncId, optionally requesting a full resync or CDC reset.",
    "write",
    z.object({
      syncId: resourceIdSchema("Sync ID").describe("Hightouch sync ID to trigger."),
      fullResync: z.boolean().optional().describe("When true, performs a full resync instead of incremental diffing."),
      resetCDC: z.boolean().optional().describe("When true, resets change data capture state before syncing."),
    }).strict(),
  ),
  operation(
    "list_models",
    "List Hightouch models",
    "List data models defined in the connected Hightouch workspace.",
    "read",
    z.object({
      orderBy: orderBySchema.describe("Optional sort field (id, createdAt, or updatedAt)."),
      limit: limitSchema.describe("Maximum models to return (1-100, default 50)."),
      after: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
  operation(
    "list_destinations",
    "List Hightouch destinations",
    "List downstream destinations configured in the connected Hightouch workspace.",
    "read",
    z.object({
      orderBy: orderBySchema.describe("Optional sort field (id, createdAt, or updatedAt)."),
      limit: limitSchema.describe("Maximum destinations to return (1-100, default 50)."),
      after: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
  operation(
    "list_sources",
    "List Hightouch sources",
    "List data warehouse and database sources configured in the connected Hightouch workspace.",
    "read",
    z.object({
      orderBy: orderBySchema.describe("Optional sort field (id, createdAt, or updatedAt)."),
      limit: limitSchema.describe("Maximum sources to return (1-100, default 50)."),
      after: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
];

export const HIGHTOUCH_TOOLS = hightouchOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function hightouchRisk(name: string): "read" | "write" | "destructive" {
  return hightouchOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(HIGHTOUCH_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, hightouchRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: hightouchRisk(tool.name),
}]));

export function isCurrentHightouchCatalogEntry(entry: {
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

export function isHightouchConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "hightouch"
    && methodKey === HIGHTOUCH_METHOD
    && (url === HIGHTOUCH_API_URL || url === `${HIGHTOUCH_API_URL}/`);
}
