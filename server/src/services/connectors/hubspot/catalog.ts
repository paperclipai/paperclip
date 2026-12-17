import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HUBSPOT_API_URL = "https://api.hubapi.com";
export const HUBSPOT_METHOD = "rest-api-key";

const objectId = z.string().regex(/^\d{1,32}$/).describe("Numeric HubSpot CRM object ID.");
const limit = z.number().int().min(1).max(100).optional().describe("Maximum results per page (1-100, default 20).");
const after = z.string().max(256).optional().describe("Pagination cursor returned by a previous list call.");
const extraProperties = z.record(z.string().regex(/^[a-z0-9_]{1,100}$/), z.union([z.string().max(4096), z.number(), z.boolean(), z.null()])).optional()
  .describe("Optional additional HubSpot property key-value pairs.");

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
