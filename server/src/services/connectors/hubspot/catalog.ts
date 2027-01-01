import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HUBSPOT_API_URL = "https://api.hubapi.com";
export const HUBSPOT_METHOD = "rest-api-key";

const objectId = z.string().regex(/^\d{1,32}$/).describe("Numeric HubSpot CRM object ID.");
const limit = z.number().int().min(1).max(100).optional().describe("Maximum results per page (1-100, default 20).");
const after = z.string().max(256).optional().describe("Pagination cursor returned by a previous list call.");
const extraProperties = z.record(z.string().regex(/^[a-z0-9_]{1,100}$/), z.union([z.string().max(4096), z.number(), z.boolean(), z.null()])).optional()
  .describe("Optional additional HubSpot property key-value pairs.");
const listObjectTypeId = z.enum(["0-1", "0-2", "0-3"])
  .describe("CRM object type ID: 0-1 (contacts), 0-2 (companies), or 0-3 (deals).");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `hubspot_${name}`, title, description, risk, schema };
}

export const hubspotOperations = [
  operation(
    "get_account_info",
    "Get HubSpot account info",
    "Return the connected HubSpot portal ID, account type, time zone, and UI domain.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_contacts",
    "List CRM contacts",
    "List HubSpot CRM contacts with core contact properties and pagination cursor.",
    "read",
    z.object({
      limit,
      after,
      properties: z.array(z.string().regex(/^[a-z0-9_]{1,100}$/)).max(25).optional()
        .describe("Optional list of HubSpot contact property names to include."),
    }).strict(),
  ),
  operation(
    "search_contacts",
    "Search CRM contacts",
    "Search HubSpot CRM contacts by free-text query (matches email, name, company, phone).",
    "read",
    z.object({
      query: z.string().min(1).max(256).describe("Search query string."),
      limit,
      after,
    }).strict(),
  ),
  operation(
    "create_contact",
    "Create CRM contact",
    "Create a new HubSpot CRM contact.",
    "write",
    z.object({
      email: z.string().email().max(256).optional().describe("Contact email address."),
      firstname: z.string().max(256).optional(),
      lastname: z.string().max(256).optional(),
      company: z.string().max(256).optional(),
      phone: z.string().max(64).optional(),
      jobtitle: z.string().max(256).optional(),
      properties: extraProperties,
    }).strict(),
  ),
  operation(
    "update_contact",
    "Update CRM contact",
    "Update properties on an existing HubSpot CRM contact.",
    "write",
    z.object({
      contactId: objectId,
      email: z.string().email().max(256).optional(),
      firstname: z.string().max(256).optional(),
      lastname: z.string().max(256).optional(),
      company: z.string().max(256).optional(),
      phone: z.string().max(64).optional(),
      jobtitle: z.string().max(256).optional(),
      properties: extraProperties,
    }).strict(),
  ),
  operation(
    "list_companies",
    "List CRM companies",
    "List HubSpot CRM companies with core properties and pagination cursor.",
    "read",
    z.object({
      limit,
      after,
      properties: z.array(z.string().regex(/^[a-z0-9_]{1,100}$/)).max(25).optional(),
    }).strict(),
  ),
  operation(
    "create_company",
    "Create CRM company",
    "Create a new HubSpot CRM company.",
    "write",
    z.object({
      name: z.string().min(1).max(256).describe("Company name."),
      domain: z.string().max(253).optional().describe("Company website domain (e.g. acme.com)."),
      industry: z.string().max(256).optional(),
      city: z.string().max(256).optional(),
      properties: extraProperties,
    }).strict(),
  ),
  operation(
    "list_deals",
    "List CRM deals",
    "List HubSpot CRM deals with stage, amount, pipeline, and close date.",
    "read",
    z.object({
      limit,
      after,
      properties: z.array(z.string().regex(/^[a-z0-9_]{1,100}$/)).max(25).optional(),
    }).strict(),
  ),
  operation(
    "create_deal",
    "Create CRM deal",
    "Create a new HubSpot CRM deal.",
    "write",
    z.object({
      dealname: z.string().min(1).max(256).describe("Deal title."),
      dealstage: z.string().max(128).optional().describe("HubSpot deal stage internal ID."),
      pipeline: z.string().max(128).optional().describe("HubSpot pipeline internal ID (default: default)."),
      amount: z.union([z.number().nonnegative(), z.string().regex(/^\d+(?:\.\d{1,2})?$/)]).optional(),
      closedate: z.string().max(64).optional().describe("ISO-8601 close date."),
      properties: extraProperties,
    }).strict(),
  ),
  operation(
    "create_note",
    "Create CRM note",
    "Create a HubSpot CRM note, optionally associated with a contact, company, or deal.",
    "write",
    z.object({
      body: z.string().min(1).max(65536).describe("Note body text (plain text or HTML)."),
      timestamp: z.string().max(64).optional().describe("ISO-8601 timestamp (defaults to current time)."),
      contactId: objectId.optional().describe("Optional contact ID to associate with this note."),
      companyId: objectId.optional().describe("Optional company ID to associate with this note."),
      dealId: objectId.optional().describe("Optional deal ID to associate with this note."),
    }).strict(),
  ),
  operation(
    "list_tasks",
    "List CRM tasks",
    "List HubSpot CRM tasks with subject, status, priority, type, due timestamp, owner, and pagination cursor.",
    "read",
    z.object({
      limit,
      after,
      properties: z.array(z.string().regex(/^[a-z0-9_]{1,100}$/)).max(25).optional()
        .describe("Optional list of HubSpot task property names to include."),
    }).strict(),
  ),
  operation(
    "create_task",
    "Create CRM task",
    "Create a HubSpot CRM task assigned to a HubSpot owner and optionally associated with a contact, company, or deal.",
    "write",
    z.object({
      subject: z.string().min(1).max(512).describe("Task subject / title."),
      body: z.string().max(65536).optional().describe("Optional task description or notes."),
      status: z.enum(["NOT_STARTED", "IN_PROGRESS", "WAITING", "COMPLETED", "DEFERRED"]).optional()
        .describe("Task status (default: NOT_STARTED)."),
      priority: z.enum(["LOW", "MEDIUM", "HIGH"]).optional()
        .describe("Task priority (LOW, MEDIUM, or HIGH)."),
      type: z.enum(["TODO", "CALL", "EMAIL"]).optional()
        .describe("Task type (default: TODO)."),
      timestamp: z.string().max(64).optional()
        .describe("ISO-8601 due date/timestamp (defaults to current time)."),
      ownerId: objectId.optional().describe("Optional HubSpot owner ID to assign the task to."),
      contactId: objectId.optional().describe("Optional contact ID to associate with this task."),
      companyId: objectId.optional().describe("Optional company ID to associate with this task."),
      dealId: objectId.optional().describe("Optional deal ID to associate with this task."),
      properties: extraProperties,
    }).strict(),
  ),
  operation(
    "search_lists",
    "Search CRM lists",
    "Search and filter HubSpot CRM lists (target account or contact segments) by name, object type, or processing type.",
    "read",
    z.object({
      query: z.string().max(256).optional().describe("Optional list name search query."),
      objectTypeId: listObjectTypeId.optional(),
      processingTypes: z.array(z.enum(["MANUAL", "DYNAMIC", "SNAPSHOT"])).max(3).optional()
        .describe("Optional processing types to filter by."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum lists per page (1-100, default 20)."),
      offset: z.number().int().min(0).optional().describe("Pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "get_list",
    "Get CRM list",
    "Fetch details and metadata for a single HubSpot CRM list by ID.",
    "read",
    z.object({
      listId: objectId.describe("Numeric HubSpot CRM list ID."),
    }).strict(),
  ),
  operation(
    "get_list_memberships",
    "Get CRM list memberships",
    "List member record IDs and join timestamps belonging to a HubSpot CRM list.",
    "read",
    z.object({
      listId: objectId.describe("Numeric HubSpot CRM list ID."),
      limit,
      after,
    }).strict(),
  ),
  operation(
    "create_list",
    "Create CRM list",
    "Create a new static (MANUAL or SNAPSHOT) HubSpot CRM list for contacts, companies, or deals.",
    "write",
    z.object({
      name: z.string().min(1).max(256).describe("List display name."),
      objectTypeId: listObjectTypeId.optional().describe("CRM object type ID (default: 0-1 contacts; use 0-2 for target account companies)."),
      processingType: z.enum(["MANUAL", "SNAPSHOT"]).optional().describe("List processing type (default: MANUAL)."),
    }).strict(),
  ),
  operation(
    "add_list_members",
    "Add records to CRM list",
    "Add one or more CRM record IDs to a static (MANUAL or SNAPSHOT) HubSpot CRM list.",
    "write",
    z.object({
      listId: objectId.describe("Numeric HubSpot CRM list ID."),
      recordIds: z.array(objectId).min(1).max(100).describe("CRM record IDs to add to the list."),
    }).strict(),
  ),
  operation(
    "remove_list_members",
    "Remove records from CRM list",
    "Remove one or more CRM record IDs from a static (MANUAL or SNAPSHOT) HubSpot CRM list.",
    "destructive",
    z.object({
      listId: objectId.describe("Numeric HubSpot CRM list ID."),
      recordIds: z.array(objectId).min(1).max(100).describe("CRM record IDs to remove from the list."),
    }).strict(),
  ),
  operation(
    "list_emails",
    "List CRM email engagements",
    "List HubSpot CRM email engagements with subject, status, direction, and pagination cursor.",
    "read",
    z.object({
      limit,
      after,
      properties: z.array(z.string().regex(/^[a-z0-9_]{1,100}$/)).max(25).optional()
        .describe("Optional list of HubSpot email property names to include."),
    }).strict(),
  ),
  operation(
    "create_email",
    "Log CRM email engagement",
    "Log an outbound or inbound email engagement on HubSpot CRM contact, company, or deal timelines.",
    "write",
    z.object({
      subject: z.string().min(1).max(512).describe("Email subject line."),
      text: z.string().max(65536).optional().describe("Plain-text email body."),
      html: z.string().max(65536).optional().describe("HTML email body."),
      direction: z.enum(["EMAIL", "INCOMING_EMAIL", "FORWARDED_EMAIL"]).optional()
        .describe("Email direction (default: EMAIL for outbound)."),
      status: z.enum(["SENT", "SCHEDULED", "SENDING", "BOUNCED", "FAILED"]).optional()
        .describe("Email delivery status (default: SENT)."),
      timestamp: z.string().max(64).optional().describe("ISO-8601 timestamp (defaults to current time)."),
      fromEmail: z.string().email().max(256).optional().describe("Optional sender email address for timeline headers."),
      toEmail: z.string().email().max(256).optional().describe("Optional recipient email address for timeline headers."),
      ownerId: objectId.optional().describe("Optional HubSpot owner ID."),
      contactId: objectId.optional().describe("Optional contact ID to associate with this email."),
      companyId: objectId.optional().describe("Optional company ID to associate with this email."),
      dealId: objectId.optional().describe("Optional deal ID to associate with this email."),
      properties: extraProperties,
    }).strict(),
  ),
  operation(
    "send_single_email",
    "Send HubSpot single-send email",
    "Send a HubSpot marketing single-send email template to a recipient via Marketing Single-Send v4 (requires marketing-email scope and Marketing Hub Enterprise or Transactional Email add-on).",
    "write",
    z.object({
      emailId: objectId.describe("Numeric HubSpot single-send marketing email template ID."),
      to: z.string().email().max(256).describe("Recipient email address."),
      from: z.string().max(256).optional().describe("Optional sender display name and/or email address."),
      replyTo: z.array(z.string().email().max(256)).max(10).optional().describe("Optional reply-to email addresses."),
      cc: z.array(z.string().email().max(256)).max(10).optional().describe("Optional CC email addresses."),
      bcc: z.array(z.string().email().max(256)).max(10).optional().describe("Optional BCC email addresses."),
      contactProperties: z.record(z.string().regex(/^[a-z0-9_]{1,100}$/), z.string().max(4096)).optional()
        .describe("Optional HubSpot contact properties to set or update for personalization."),
      customProperties: z.record(z.string().regex(/^[a-zA-Z0-9_]{1,100}$/), z.union([z.string().max(4096), z.number(), z.boolean()])).optional()
        .describe("Optional custom template token values."),
    }).strict(),
  ),
  operation(
    "list_marketing_emails",
    "List marketing emails",
    "List HubSpot marketing emails with optional post-send delivery, open, click, and bounce statistics.",
    "read",
    z.object({
      limit,
      after,
      includeStats: z.boolean().optional().describe("Include post-send performance stats (default: true)."),
      state: z.enum(["DRAFT", "PUBLISHED", "SCHEDULED", "AUTOMATED", "AB", "ARCHIVED"]).optional()
        .describe("Optional marketing email state filter."),
    }).strict(),
  ),
  operation(
    "get_email_statistics",
    "Get marketing email statistics",
    "Retrieve aggregated HubSpot marketing email delivery, open, click, and bounce metrics over a timeframe or email IDs.",
    "read",
    z.object({
      startTimestamp: z.string().max(64).optional().describe("Optional ISO-8601 start timestamp."),
      endTimestamp: z.string().max(64).optional().describe("Optional ISO-8601 end timestamp."),
      emailIds: z.array(objectId).max(100).optional().describe("Optional list of marketing email IDs to aggregate."),
    }).strict(),
  ),
  operation(
    "list_email_events",
    "List marketing email events",
    "List individual HubSpot marketing email events (CLICK, OPEN, SENT, DELIVERED, BOUNCE, etc.) including clicked URLs and recipient metadata.",
    "read",
    z.object({
      eventType: z.enum(["SENT", "DROPPED", "PROCESSED", "DELIVERED", "DEFERRED", "BOUNCE", "OPEN", "CLICK", "STATUSCHANGE", "SPAMREPORT", "SUPPRESSED"]).optional()
        .describe("Optional email event type filter (e.g. CLICK or OPEN)."),
      recipient: z.string().email().max(256).optional().describe("Optional recipient email address filter."),
      campaignId: objectId.optional().describe("Optional HubSpot email campaign ID filter."),
      startTimestamp: z.number().int().nonnegative().optional().describe("Optional start timestamp in Unix milliseconds."),
      endTimestamp: z.number().int().nonnegative().optional().describe("Optional end timestamp in Unix milliseconds."),
      limit: z.number().int().min(1).max(1000).optional().describe("Maximum events per page (1-1000, default 20)."),
      offset: z.string().max(512).optional().describe("Pagination offset token from a previous response."),
      excludeFilteredEvents: z.boolean().optional().describe("Exclude filtered/bot events when true."),
    }).strict(),
  ),
  operation(
    "list_events",
    "List behavioral and timeline events",
    "Query HubSpot Events API v3 for contact/company behavioral and custom events (requires business-intelligence scope / Marketing Hub Enterprise).",
    "read",
    z.object({
      objectType: z.string().regex(/^[a-z0-9_-]{1,64}$/).optional()
        .describe("CRM object type (e.g. contact, company, 0-1, 0-2)."),
      objectId: objectId.optional().describe("CRM record ID (requires objectType)."),
      eventType: z.string().min(1).max(256).optional().describe("Fully qualified HubSpot event type name."),
      occurredAfter: z.string().max(64).optional().describe("Optional ISO-8601 lower bound for event timestamp."),
      occurredBefore: z.string().max(64).optional().describe("Optional ISO-8601 upper bound for event timestamp."),
      limit,
      after,
    }).strict(),
  ),
];

export const HUBSPOT_TOOLS = hubspotOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function hubspotRisk(name: string): "read" | "write" | "destructive" {
  return hubspotOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(HUBSPOT_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, hubspotRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: hubspotRisk(tool.name),
}]));

export function isCurrentHubspotCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isHubspotConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "hubspot"
    && connection.config.connectionMethodKey === HUBSPOT_METHOD
    && (connection.config.url === HUBSPOT_API_URL || connection.config.url === `${HUBSPOT_API_URL}/`);
}
