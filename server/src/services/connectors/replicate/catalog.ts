import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const REPLICATE_API_URL = "https://api.replicate.com/v1";
export const REPLICATE_METHOD = "rest-api-key";

const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PREDICTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const slugSchema = (label: string) =>
  z.string().trim().min(1).max(128).refine(
    (value) => SAFE_SLUG_RE.test(value) && !value.includes(".."),
    `${label} must be a valid Replicate slug without path traversal.`,
  );

const predictionIdSchema = z.string().trim().regex(
  PREDICTION_ID_RE,
  "Prediction ID must be a valid Replicate prediction ID.",
);

const cursorSchema = z.string().trim().min(1).max(512).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `replicate_${name}`, title, description, risk, schema };
}

export const replicateOperations = [
  operation(
    "get_account",
    "Get Replicate account",
    "Retrieve the authenticated Replicate account username, type, and profile metadata.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_models",
    "List Replicate models",
    "List public models on Replicate with optional cursor pagination.",
    "read",
    z.object({
      cursor: cursorSchema.describe("Optional pagination cursor returned by a previous list_models call."),
    }).strict(),
  ),
  operation(
    "get_model",
    "Get Replicate model",
    "Retrieve metadata, description, run count, and latest version schema for a Replicate model by owner and name.",
    "read",
    z.object({
      owner: slugSchema("Model owner").describe("Model owner handle (e.g. 'black-forest-labs')."),
      name: slugSchema("Model name").describe("Model name (e.g. 'flux-schnell')."),
    }).strict(),
  ),
  operation(
    "list_collections",
    "List Replicate collections",
    "List curated Replicate model collections with optional cursor pagination.",
    "read",
    z.object({
      cursor: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
  operation(
    "list_hardware",
    "List Replicate hardware",
    "List available CPU and GPU hardware SKUs on Replicate.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_predictions",
    "List Replicate predictions",
    "List recent predictions created by the connected Replicate account.",
    "read",
    z.object({
      cursor: cursorSchema.describe("Optional pagination cursor."),
    }).strict(),
  ),
  operation(
    "get_prediction",
    "Get Replicate prediction",
    "Retrieve status, outputs, logs, and timing metrics for a Replicate prediction by predictionId.",
    "read",
    z.object({
      predictionId: predictionIdSchema.describe("Replicate prediction ID."),
    }).strict(),
  ),
  operation(
    "create_prediction",
    "Create Replicate prediction",
    "Run a model prediction on Replicate by owner, name, and input parameters. Note: running predictions may incur usage charges on the connected Replicate account.",
    "write",
    z.object({
      owner: slugSchema("Model owner").describe("Model owner handle (e.g. 'black-forest-labs')."),
      name: slugSchema("Model name").describe("Model name (e.g. 'flux-schnell')."),
      input: z.record(z.string(), z.unknown()).describe("Model-specific input key/value map matching the model's schema."),
      webhook: z.string().url().max(1000).optional().describe("Optional HTTPS webhook URL for prediction lifecycle events."),
      webhookEventsFilter: z.array(z.enum(["start", "output", "logs", "completed"])).min(1).max(4).optional().describe("Optional webhook event filter."),
    }).strict(),
  ),
  operation(
    "cancel_prediction",
    "Cancel Replicate prediction",
    "Cancel an in-progress Replicate prediction by predictionId.",
    "write",
    z.object({
      predictionId: predictionIdSchema.describe("Replicate prediction ID to cancel."),
    }).strict(),
  ),
];

export const REPLICATE_TOOLS = replicateOperations.map(({ name, title, description, risk, schema }) => ({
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

export function replicateRisk(name: string): "read" | "write" | "destructive" {
  return replicateOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(REPLICATE_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, replicateRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: replicateRisk(tool.name),
}]));

export function isCurrentReplicateCatalogEntry(entry: {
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

export function isReplicateConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "replicate"
    && methodKey === REPLICATE_METHOD
    && (url === REPLICATE_API_URL || url === `${REPLICATE_API_URL}/`);
}
