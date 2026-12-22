import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const COURIER_API_URL = "https://api.courier.com";
export const COURIER_METHOD = "api-key";

const safeIdSchema = z.string().trim().min(1).max(200).regex(
  /^[A-Za-z0-9._:@+-]+$/,
  "Identifier must contain only letters, digits, or . _ : @ + - characters.",
).refine(
  (value) => value !== "." && value !== "..",
  "Identifier cannot be '.' or '..'.",
);
const cursorSchema = z.string().trim().min(1).max(500);
const profileValueSchema = z.union([
  z.string().max(5_000),
  z.number().finite(),
  z.boolean(),
  z.null(),
  z.array(z.union([z.string().max(1_000), z.number().finite(), z.boolean()])).max(50),
  z.record(z.string().trim().min(1).max(100), z.union([z.string().max(1_000), z.number().finite(), z.boolean(), z.null()])),
]);
const profileRecordSchema = z.record(z.string().trim().min(1).max(100), profileValueSchema).refine(
  (obj) => Object.keys(obj).length >= 1 && Object.keys(obj).length <= 50,
  "Provide between 1 and 50 profile attributes.",
);
const recipientSchema = z.object({
  user_id: safeIdSchema.optional().describe("Courier recipient user ID."),
  email: z.string().trim().email().max(254).optional().describe("Recipient email address."),
  phone_number: z.string().trim().min(5).max(32).optional().describe("Recipient E.164 phone number."),
  list_id: safeIdSchema.optional().describe("Courier recipient list ID."),
}).strict().refine(
  (to) => Boolean(to.user_id || to.email || to.phone_number || to.list_id),
  "Provide at least one recipient target (user_id, email, phone_number, or list_id).",
);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `courier_${key}`, title, description, risk, schema };
}

export const courierOperations = [
  operation(
    "list_notifications",
    "List Courier notifications",
    "List notification templates configured in the Courier workspace with optional pagination cursor.",
    "read",
    z.object({
      cursor: cursorSchema.optional().describe("Optional pagination cursor from a previous response."),
    }).strict(),
  ),
  operation(
    "list_messages",
    "List Courier messages",
    "List sent Courier message logs with optional filters for recipient, status, notification template, or list.",
    "read",
    z.object({
      cursor: cursorSchema.optional().describe("Optional pagination cursor."),
      recipient: z.string().trim().min(1).max(200).optional().describe("Filter by recipient ID or email."),
      status: z.enum(["CLICKED", "DELIVERED", "ENQUEUED", "OPENED", "CANCELED", "SENT", "SIMULATED", "THROTTLED", "UNDELIVERABLE", "UNMAPPED", "UNROUTABLE"]).optional().describe("Filter by message delivery status."),
      notification: safeIdSchema.optional().describe("Filter by notification template ID."),
      list: safeIdSchema.optional().describe("Filter by recipient list ID."),
    }).strict(),
  ),
  operation(
    "get_message",
    "Get Courier message",
    "Retrieve delivery status, recipient, event, and timestamps for a specific Courier message by ID.",
    "read",
    z.object({
      messageId: safeIdSchema.describe("Courier message ID."),
    }).strict(),
  ),
  operation(
    "get_profile",
    "Get Courier recipient profile",
    "Retrieve stored profile attributes and notification preferences for a Courier recipient user ID.",
    "read",
    z.object({
      userId: safeIdSchema.describe("Courier recipient user ID."),
    }).strict(),
  ),
  operation(
    "list_lists",
    "List Courier recipient lists",
    "List Courier recipient lists with optional name pattern filter and pagination cursor.",
    "read",
    z.object({
      cursor: cursorSchema.optional().describe("Optional pagination cursor."),
      pattern: z.string().trim().min(1).max(200).optional().describe("Optional list ID/name wildcard pattern."),
    }).strict(),
  ),
  operation(
    "upsert_profile",
    "Upsert Courier recipient profile",
    "Merge profile attributes (such as email, name, or phone_number) into a Courier recipient profile by user ID.",
    "write",
    z.object({
      userId: safeIdSchema.describe("Courier recipient user ID."),
      profile: profileRecordSchema.describe("Profile attributes to merge into the recipient record."),
    }).strict(),
  ),
  operation(
    "send_message",
    "Send Courier message",
    "Send a notification message through Courier using either a template ID or inline title and body content.",
    "write",
    z.object({
      to: recipientSchema.describe("Target recipient (user_id, email, phone_number, or list_id)."),
      template: safeIdSchema.optional().describe("Courier notification template ID to render."),
      title: z.string().trim().min(1).max(300).optional().describe("Inline message title/subject (used when template is omitted)."),
      body: z.string().trim().min(1).max(10_000).optional().describe("Inline message body (used when template is omitted)."),
      data: z.record(z.string().trim().min(1).max(100), profileValueSchema).optional().describe("Optional template variable data payload."),
    }).strict().refine(
      (value) => Boolean(value.template || (value.title && value.body)),
      "Provide either template or both title and body.",
    ),
  ),
];

export const COURIER_TOOLS = courierOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function courierRisk(name: string): "read" | "write" | "destructive" {
  return courierOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(COURIER_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, courierRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: courierRisk(tool.name),
}]));

export function isCurrentCourierCatalogEntry(entry: {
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

export function isCourierConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "courier"
    && connection.config.connectionMethodKey === COURIER_METHOD
    && (connection.config.url === COURIER_API_URL || connection.config.url === `${COURIER_API_URL}/`);
}
