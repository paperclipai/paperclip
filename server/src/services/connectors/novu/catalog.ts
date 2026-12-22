import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NOVU_DEFAULT_URL = "https://api.novu.co/v1";
export const NOVU_METHOD = "rest-api-key";

const safeIdSchema = z.string().trim().min(1).max(128)
  .regex(/^[a-zA-Z0-9._:@-]+$/, "Identifier may contain only letters, digits, '.', '_', ':', '@', or '-'.")
  .refine((value) => value !== "." && value !== ".." && !value.includes(".."), "Identifier must not be '.' or '..' or contain '..'.");

const channelSchema = z.enum(["in_app", "email", "sms", "chat", "push"]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `novu_${name}`, title, description, risk, schema };
}

export const novuOperations = [
  operation(
    "list_subscribers",
    "List Novu subscribers",
    "List subscribers in the connected Novu environment with pagination.",
    "read",
    z.object({
      page: z.number().int().min(0).max(1000).optional().describe("Zero-based page index (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum subscribers per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "get_subscriber",
    "Get Novu subscriber",
    "Retrieve profile metadata and channel configuration for a Novu subscriber by subscriberId.",
    "read",
    z.object({
      subscriberId: safeIdSchema.describe("Novu subscriberId."),
    }).strict(),
  ),
  operation(
    "list_workflows",
    "List Novu workflows",
    "List notification workflows configured in the connected Novu environment.",
    "read",
    z.object({
      page: z.number().int().min(0).max(1000).optional().describe("Zero-based page index (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum workflows per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "list_topics",
    "List Novu topics",
    "List notification topics configured in the connected Novu environment.",
    "read",
    z.object({
      page: z.number().int().min(0).max(1000).optional().describe("Zero-based page index (default 0)."),
      pageSize: z.number().int().min(1).max(100).optional().describe("Maximum topics per page (1-100, default 20)."),
    }).strict(),
  ),
  operation(
    "list_notifications",
    "List Novu notification activity",
    "List recent notification delivery activity logs in the connected Novu environment.",
    "read",
    z.object({
      page: z.number().int().min(0).max(1000).optional().describe("Zero-based page index (default 0)."),
      channels: z.array(channelSchema).max(5).optional().describe("Optional delivery channel filter."),
      search: z.string().trim().min(1).max(200).optional().describe("Optional search filter string."),
      transactionId: safeIdSchema.optional().describe("Optional transactionId filter."),
    }).strict(),
  ),
  operation(
    "create_subscriber",
    "Create or upsert Novu subscriber",
    "Create or update a subscriber record in the connected Novu environment.",
    "write",
    z.object({
      subscriberId: safeIdSchema.describe("Unique subscriberId to create or update."),
      email: z.string().trim().email().max(254).optional().describe("Optional subscriber email address."),
      firstName: z.string().trim().min(1).max(120).optional().describe("Optional first name."),
      lastName: z.string().trim().min(1).max(120).optional().describe("Optional last name."),
      locale: z.string().trim().min(2).max(32).optional().describe("Optional locale code (e.g. en_US)."),
    }).strict(),
  ),
  operation(
    "trigger_event",
    "Trigger Novu notification workflow",
    "Trigger a Novu notification workflow event for a target subscriber with an optional JSON payload.",
    "write",
    z.object({
      name: safeIdSchema.describe("Workflow trigger identifier."),
      to: z.object({
        subscriberId: safeIdSchema.describe("Target subscriberId."),
        email: z.string().trim().email().max(254).optional().describe("Optional recipient email."),
        firstName: z.string().trim().min(1).max(120).optional().describe("Optional recipient first name."),
        lastName: z.string().trim().min(1).max(120).optional().describe("Optional recipient last name."),
      }).strict(),
      payload: z.record(z.string().min(1).max(64), z.unknown()).optional().describe("Optional workflow template payload object."),
      transactionId: safeIdSchema.optional().describe("Optional idempotency/tracking transactionId."),
    }).strict(),
  ),
] as const;

const operationMap = new Map<string, (typeof novuOperations)[number]>(
  novuOperations.map((op) => [op.name, op]),
);

const toInputSchema = (schema: z.ZodType) => {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return jsonSchema;
};

export const NOVU_TOOLS = novuOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toInputSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read",
    openWorldHint: true,
  },
}));

const currentDescriptors = new Map(
  NOVU_TOOLS.map((tool) => {
    const risk = operationMap.get(tool.name)?.risk ?? "write";
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export const novuRisk = (name: string) => operationMap.get(name)?.risk ?? "write";

export function isCurrentNovuCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentDescriptors.get(entry.toolName);
  return Boolean(
    current
    && entry.versionHash === current.versionHash
    && entry.schemaHash === current.schemaHash
    && entry.riskLevel === current.risk,
  );
}

export function isNovuConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "novu"
    && connection.config.connectionMethodKey === NOVU_METHOD
    && (connection.config.url === NOVU_DEFAULT_URL || connection.config.url === `${NOVU_DEFAULT_URL}/`);
}
