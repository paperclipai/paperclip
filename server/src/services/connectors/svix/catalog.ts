import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SVIX_API_URL = "https://api.svix.com/api/v1";
export const SVIX_METHOD = "rest-api-key";

const resourceId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9._-]{1,256}$/)
  .refine(value => value !== "." && value !== "..", {
    message: "Resource ID must not be '.' or '..'.",
  })
  .describe("Svix resource ID or UID (alphanumeric, dots, underscores, or hyphens).");

const iteratorSchema = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .optional()
  .describe("Pagination iterator returned by a previous list call.");

const limitSchema = z
  .number()
  .int()
  .min(1)
  .max(100)
  .optional()
  .describe("Maximum number of items to return (1-100).");

const orderSchema = z
  .enum(["ascending", "descending"])
  .optional()
  .describe("Sort order of returned records.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `svix_${name}`, title, description, risk, schema };
}

export const svixOperations = [
  operation(
    "list_apps",
    "List applications",
    "List Svix webhook applications in the connected environment.",
    "read",
    z.object({
      limit: limitSchema,
      iterator: iteratorSchema,
      order: orderSchema,
    }).strict(),
  ),
  operation(
    "get_app",
    "Get application",
    "Retrieve a single Svix application by ID or UID.",
    "read",
    z.object({
      appId: resourceId.describe("Application ID (for example app_...) or UID."),
    }).strict(),
  ),
  operation(
    "list_endpoints",
    "List application endpoints",
    "List webhook endpoints configured on a Svix application.",
    "read",
    z.object({
      appId: resourceId.describe("Application ID or UID."),
      limit: limitSchema,
      iterator: iteratorSchema,
      order: orderSchema,
    }).strict(),
  ),
  operation(
    "list_messages",
    "List application messages",
    "List webhook messages sent for a Svix application.",
    "read",
    z.object({
      appId: resourceId.describe("Application ID or UID."),
      limit: limitSchema,
      iterator: iteratorSchema,
      eventTypes: z
        .array(z.string().trim().min(1).max(256))
        .min(1)
        .max(20)
        .optional()
        .describe("Optional list of event type names to filter by."),
    }).strict(),
  ),
  operation(
    "list_event_types",
    "List event types",
    "List webhook event types defined in the Svix environment.",
    "read",
    z.object({
      limit: limitSchema,
      iterator: iteratorSchema,
      includeArchived: z.boolean().optional().describe("Include archived event types."),
    }).strict(),
  ),
  operation(
    "create_app",
    "Create application",
    "Create a new Svix webhook application.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(256).describe("Display name for the application."),
      uid: resourceId.optional().describe("Optional unique external identifier for the application."),
      rateLimit: z.number().int().min(1).max(100_000).optional().describe("Optional per-second rate limit."),
    }).strict(),
  ),
  operation(
    "create_message",
    "Create webhook message",
    "Publish a webhook message to all matching endpoints on a Svix application.",
    "write",
    z.object({
      appId: resourceId.describe("Target application ID or UID."),
      eventType: z.string().trim().min(1).max(256).describe("Event type name (for example invoice.paid)."),
      payload: z.record(z.string(), z.unknown()).describe("JSON object payload for the webhook event."),
      eventId: resourceId.optional().describe("Optional unique event ID for idempotency."),
      channels: z.array(resourceId).min(1).max(20).optional().describe("Optional target endpoint channels."),
    }).strict(),
  ),
] as const;

function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export const SVIX_TOOLS = svixOperations.map(entry => ({
  name: entry.name,
  title: entry.title,
  description: entry.description,
  inputSchema: inputSchema(entry.schema),
  annotations: {
    readOnlyHint: entry.risk === "read",
    destructiveHint: false,
    idempotentHint: entry.risk === "read",
  },
}));

const operationsByName = new Map<string, (typeof svixOperations)[number]>(
  svixOperations.map(entry => [entry.name, entry]),
);

export function svixRisk(name: string): "read" | "write" | "destructive" {
  return operationsByName.get(name)?.risk ?? "write";
}

const currentContracts = new Map(SVIX_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, svixRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: svixRisk(tool.name),
}]));

export function isCurrentSvixCatalogEntry(entry: {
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
