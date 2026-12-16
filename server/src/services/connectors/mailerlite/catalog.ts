import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MAILERLITE_API_URL = "https://connect.mailerlite.com/api";
export const MAILERLITE_METHOD = "rest-api-key";

const NUMERIC_ID_RE = /^[0-9]{1,32}$/;
const SAFE_SUBSCRIBER_IDENTIFIER_RE = /^[^\s/?#\x00-\x1f\x7f]{1,254}$/;

const numericId = (label: string) =>
  z.string().trim().regex(NUMERIC_ID_RE, `${label} must be a numeric MailerLite ID.`);

const subscriberIdentifier = z.string().trim().min(1).max(254).refine(
  (value) => SAFE_SUBSCRIBER_IDENTIFIER_RE.test(value) && !value.includes("..") && !value.includes("\\"),
  "Subscriber ID or email must not contain whitespace, slashes, or path traversal.",
);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `mailerlite_${name}`, title, description, risk, schema };
}

export const mailerLiteOperations = [
  operation(
    "list_subscribers",
    "List subscribers",
    "List MailerLite subscribers with optional cursor pagination and status filtering.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum subscribers to return (1-100, default 25)."),
      cursor: z.string().trim().min(1).max(512).optional().describe("Pagination cursor returned by a previous list_subscribers call."),
      status: z.enum(["active", "unsubscribed", "unconfirmed", "bounced", "junk"]).optional().describe("Optional subscriber status filter."),
    }).strict(),
  ),
  operation(
    "get_subscriber",
    "Get subscriber",
    "Retrieve a MailerLite subscriber by numeric subscriber ID or email address.",
    "read",
    z.object({
      subscriberIdOrEmail: subscriberIdentifier.describe("MailerLite numeric subscriber ID or email address."),
    }).strict(),
  ),
  operation(
    "upsert_subscriber",
    "Create or update subscriber",
    "Create a new MailerLite subscriber or update an existing subscriber by email address, optionally setting custom fields, status, and group memberships.",
    "write",
    z.object({
      email: z.string().trim().email().max(254).describe("Subscriber email address."),
      fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])).optional().describe("Optional subscriber fields (e.g. { name: 'Ada', company: 'Paperclip' })."),
      groups: z.array(numericId("Group ID")).min(1).max(50).optional().describe("Optional numeric group IDs to assign."),
      status: z.enum(["active", "unsubscribed", "unconfirmed", "bounced", "junk"]).optional().describe("Optional subscriber status."),
    }).strict(),
  ),
  operation(
    "list_groups",
    "List subscriber groups",
    "List MailerLite subscriber groups with optional name filtering, sorting, and pagination.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum groups to return (1-100, default 25)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      name: z.string().trim().min(1).max(200).optional().describe("Optional partial group name filter."),
      sort: z.enum(["name", "-name", "total", "-total", "open_rate", "-open_rate", "click_rate", "-click_rate", "created_at", "-created_at"]).optional().describe("Optional sort order."),
    }).strict(),
  ),
  operation(
    "create_group",
    "Create subscriber group",
    "Create a new MailerLite subscriber group.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(255).describe("Name of the new subscriber group."),
    }).strict(),
  ),
  operation(
    "assign_subscriber_to_group",
    "Assign subscriber to group",
    "Assign an existing MailerLite subscriber to a subscriber group.",
    "write",
    z.object({
      subscriberId: numericId("Subscriber ID").describe("Numeric MailerLite subscriber ID."),
      groupId: numericId("Group ID").describe("Numeric MailerLite group ID."),
    }).strict(),
  ),
  operation(
    "unassign_subscriber_from_group",
    "Remove subscriber from group",
    "Remove an existing MailerLite subscriber from a subscriber group.",
    "write",
    z.object({
      subscriberId: numericId("Subscriber ID").describe("Numeric MailerLite subscriber ID."),
      groupId: numericId("Group ID").describe("Numeric MailerLite group ID."),
    }).strict(),
  ),
  operation(
    "list_campaigns",
    "List campaigns",
    "List MailerLite email campaigns with optional status and type filtering.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum campaigns to return (1-100, default 25)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      status: z.enum(["sent", "draft", "ready"]).optional().describe("Optional campaign status filter."),
      type: z.enum(["regular", "ab", "resend", "multivariate"]).optional().describe("Optional campaign type filter."),
    }).strict(),
  ),
  operation(
    "list_fields",
    "List custom fields",
    "List MailerLite subscriber fields (default and custom fields).",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum fields to return (1-100, default 25)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      type: z.enum(["text", "number", "date"]).optional().describe("Optional field type filter."),
      sort: z.enum(["name", "-name", "type", "-type"]).optional().describe("Optional sort order."),
    }).strict(),
  ),
  operation(
    "list_automations",
    "List automations",
    "List MailerLite email automations with optional enabled-status and name filters.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum automations to return (1-100, default 25)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      enabled: z.boolean().optional().describe("Optional filter for enabled (true) or disabled (false) automations."),
      name: z.string().trim().min(1).max(200).optional().describe("Optional partial automation name filter."),
    }).strict(),
  ),
];

export const MAILERLITE_TOOLS = mailerLiteOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function mailerLiteRisk(name: string): "read" | "write" | "destructive" {
  return mailerLiteOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(MAILERLITE_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, mailerLiteRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: mailerLiteRisk(tool.name),
}]));

export function isCurrentMailerLiteCatalogEntry(entry: {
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

export function isMailerLiteConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "mailerlite"
    && methodKey === MAILERLITE_METHOD
    && (url === MAILERLITE_API_URL || url === `${MAILERLITE_API_URL}/`);
}
