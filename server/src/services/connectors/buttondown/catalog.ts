import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BUTTONDOWN_API_URL = "https://api.buttondown.com/v1";
export const BUTTONDOWN_METHOD = "rest-api-key";

const resourceId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/).describe("Buttondown resource identifier.");
const pageParam = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional().describe("1-based page number.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `buttondown_${name}`, title, description, risk, schema };
}

export const buttondownOperations = [
  operation(
    "list_newsletters",
    "List newsletters",
    "List newsletters accessible to the connected Buttondown API key.",
    "read",
    z.object({
      page: pageParam,
    }).strict(),
  ),
  operation(
    "list_subscribers",
    "List subscribers",
    "List newsletter subscribers with optional email, tag, subscriber type, and page filters.",
    "read",
    z.object({
      page: pageParam,
      email: z.string().min(1).max(256).optional().describe("Optional email address substring filter."),
      tag: z.string().min(1).max(128).optional().describe("Optional tag name filter."),
      type: z.enum(["regular", "unactivated", "unsubscribed", "complained", "undeliverable", "removed", "gifted", "premium", "trialed", "churned"]).optional().describe("Optional subscriber type filter."),
    }).strict(),
  ),
  operation(
    "get_subscriber",
    "Get subscriber",
    "Fetch a single Buttondown subscriber by subscriber ID.",
    "read",
    z.object({
      subscriberId: resourceId.describe("Buttondown subscriber ID (for example sub_...)."),
    }).strict(),
  ),
  operation(
    "list_emails",
    "List emails",
    "List newsletter emails (drafts, scheduled, or sent) with optional status and page filters.",
    "read",
    z.object({
      page: pageParam,
      status: z.enum(["draft", "scheduled", "sent", "about_to_send", "in_flight", "paused", "deleted", "imported"]).optional().describe("Optional email status filter."),
    }).strict(),
  ),
  operation(
    "get_email",
    "Get email",
    "Fetch a single Buttondown email by email ID.",
    "read",
    z.object({
      emailId: resourceId.describe("Buttondown email ID."),
    }).strict(),
  ),
  operation(
    "list_tags",
    "List tags",
    "List subscriber tags defined in the connected Buttondown newsletter.",
    "read",
    z.object({
      page: pageParam,
    }).strict(),
  ),
  operation(
    "create_subscriber",
    "Create subscriber",
    "Add a new subscriber to the connected Buttondown newsletter.",
    "write",
    z.object({
      emailAddress: z.string().email().max(256).describe("Subscriber email address."),
      notes: z.string().max(4000).optional().describe("Optional internal notes for the subscriber."),
      tags: z.array(z.string().min(1).max(128)).max(25).optional().describe("Optional list of tag names to attach."),
      type: z.enum(["regular", "unactivated"]).optional().describe("Optional initial subscriber type."),
    }).strict(),
  ),
  operation(
    "create_draft_email",
    "Create draft email",
    "Create a new Buttondown email saved strictly as a draft (never sends immediately).",
    "write",
    z.object({
      subject: z.string().min(1).max(256).describe("Email subject line."),
      body: z.string().min(1).max(200_000).describe("Markdown or HTML email body."),
      description: z.string().max(500).optional().describe("Optional short preview description."),
    }).strict(),
  ),
];

export const BUTTONDOWN_TOOLS = buttondownOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function buttondownRisk(name: string): "read" | "write" | "destructive" {
  return buttondownOperations.find(entry => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(BUTTONDOWN_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, buttondownRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: buttondownRisk(tool.name),
}]));

export function isCurrentButtondownCatalogEntry(entry: {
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

export function isButtondownConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "buttondown"
    && connection.config.connectionMethodKey === BUTTONDOWN_METHOD
    && (connection.config.url === BUTTONDOWN_API_URL || connection.config.url === `${BUTTONDOWN_API_URL}/`);
}
