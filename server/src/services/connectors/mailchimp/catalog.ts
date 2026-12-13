import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MAILCHIMP_API_URL = "https://api.mailchimp.com/3.0";
export const MAILCHIMP_METHOD = "rest-api-key";
export const MAILCHIMP_DC_REGEX = /^[a-z]{2}\d{1,2}$/;

const listId = z.string().regex(/^[A-Za-z0-9_-]{3,64}$/).describe("Mailchimp audience (list) ID (e.g. 'a6d386148a').");
const subscriberHash = z.string().regex(/^[a-fA-F0-9]{32}$/).describe("MD5 hash of the lowercase subscriber email address.");
const campaignId = z.string().regex(/^[A-Za-z0-9_-]{3,64}$/).describe("Mailchimp campaign ID.");
const emailAddress = z.string().email().max(320).describe("Subscriber email address.");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `mailchimp_${name}`, title, description, risk, schema };
}

export const mailchimpOperations = [
  operation(
    "get_account",
    "Get Mailchimp account info",
    "Return the connected Mailchimp account ID, name, contact email, role, pricing plan, and total subscribers.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_audiences",
    "List Mailchimp audiences",
    "List audiences (lists) in the Mailchimp account with IDs, names, and subscriber statistics.",
    "read",
    z.object({
      count: z.number().int().min(1).max(100).optional().describe("Maximum audiences to return (default 25, max 100)."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_audience",
    "Get Mailchimp audience",
    "Retrieve details and subscriber stats for a single Mailchimp audience by list ID.",
    "read",
    z.object({
      listId,
    }).strict(),
  ),
  operation(
    "list_members",
    "List Mailchimp audience members",
    "List contacts in a Mailchimp audience with optional subscription status filter.",
    "read",
    z.object({
      listId,
      status: z.enum(["subscribed", "unsubscribed", "cleaned", "pending", "transactional"]).optional().describe("Filter members by subscription status."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum members to return (default 25, max 100)."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_member",
    "Get Mailchimp audience member",
    "Retrieve a single audience member by list ID and MD5 subscriber hash.",
    "read",
    z.object({
      listId,
      subscriberHash,
    }).strict(),
  ),
  operation(
    "upsert_member",
    "Add or update Mailchimp audience member",
    "Add a new subscriber or update an existing member in a Mailchimp audience (computes the MD5 subscriber hash automatically from emailAddress).",
    "write",
    z.object({
      listId,
      emailAddress,
      statusIfNew: z.enum(["subscribed", "unsubscribed", "cleaned", "pending", "transactional"]).describe("Status for a newly added subscriber."),
      status: z.enum(["subscribed", "unsubscribed", "cleaned", "pending", "transactional"]).optional().describe("Optional status update for an existing subscriber."),
      mergeFields: z.record(z.string().min(1).max(64), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Optional merge fields such as FNAME and LNAME."),
      tags: z.array(z.string().min(1).max(100)).max(25).optional().describe("Optional tag names to apply when creating the member."),
    }).strict(),
  ),
  operation(
    "update_member_tags",
    "Update tags on a Mailchimp member",
    "Add or remove tags on an audience member by list ID and subscriber hash.",
    "write",
    z.object({
      listId,
      subscriberHash,
      tags: z.array(z.object({
        name: z.string().min(1).max(100),
        status: z.enum(["active", "inactive"]),
      }).strict()).min(1).max(25).describe("List of tag changes (active to add, inactive to remove)."),
    }).strict(),
  ),
  operation(
    "list_campaigns",
    "List Mailchimp campaigns",
    "List email campaigns in the Mailchimp account with optional status or type filters.",
    "read",
    z.object({
      status: z.enum(["save", "paused", "schedule", "sending", "sent"]).optional().describe("Filter campaigns by status."),
      type: z.enum(["regular", "plaintext", "absplit", "rss", "variate"]).optional().describe("Filter campaigns by type."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum campaigns to return (default 25, max 100)."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_campaign",
    "Get Mailchimp campaign",
    "Retrieve settings, status, recipients, and report summary for a single Mailchimp campaign.",
    "read",
    z.object({
      campaignId,
    }).strict(),
  ),
  operation(
    "create_campaign",
    "Create draft Mailchimp campaign",
    "Create a new draft regular email campaign targeting a Mailchimp audience (does not send the campaign).",
    "write",
    z.object({
      listId,
      subjectLine: z.string().min(1).max(200).describe("Email subject line."),
      fromName: z.string().min(1).max(100).describe("Sender display name."),
      replyTo: emailAddress.describe("Reply-to email address."),
      title: z.string().min(1).max(200).optional().describe("Internal campaign title."),
      previewText: z.string().max(200).optional().describe("Optional email preview text."),
    }).strict(),
  ),
  operation(
    "set_campaign_content",
    "Set Mailchimp campaign content",
    "Set HTML and/or plain-text body content on a draft Mailchimp campaign.",
    "write",
    z.object({
      campaignId,
      html: z.string().min(1).max(500_000).optional().describe("HTML email body."),
      plainText: z.string().min(1).max(500_000).optional().describe("Plain-text email body."),
    }).strict().refine(val => Boolean(val.html || val.plainText), {
      message: "Provide at least one of html or plainText.",
    }),
  ),
];

export const MAILCHIMP_TOOLS = mailchimpOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function mailchimpRisk(name: string): "read" | "write" | "destructive" {
  return mailchimpOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(MAILCHIMP_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, mailchimpRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: mailchimpRisk(tool.name),
}]));

export function isCurrentMailchimpCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isMailchimpConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "mailchimp"
    && connection.config.connectionMethodKey === MAILCHIMP_METHOD
    && (connection.config.url === MAILCHIMP_API_URL || connection.config.url === `${MAILCHIMP_API_URL}/`);
}
