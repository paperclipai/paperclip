import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FOLK_API_URL = "https://api.folk.app/v1";
export const FOLK_METHOD = "rest-api-key";

const safeId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/, "Must be a valid Folk record ID.");
const cursorSchema = z.string().trim().min(1).max(1024);

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `folk_${name}`, title, description, risk, schema };
}

export const folkOperations = [
  operation(
    "get_current_user",
    "Get current Folk user",
    "Return the authenticated Folk CRM user's ID, full name, and email.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_groups",
    "List Folk groups",
    "List CRM groups (pipelines/lists) in the Folk workspace with cursor pagination.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      cursor: cursorSchema.optional().describe("Pagination cursor from a previous list_groups response."),
    }).strict(),
  ),
  operation(
    "list_people",
    "List Folk people",
    "List contacts (people) in the Folk CRM workspace with optional pagination cursor.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      cursor: cursorSchema.optional().describe("Pagination cursor from a previous list_people response."),
    }).strict(),
  ),
  operation(
    "get_person",
    "Get Folk person by ID",
    "Return full profile details for a specific person in Folk CRM.",
    "read",
    z.object({
      personId: safeId.describe("Folk person ID (e.g. per_...)."),
    }).strict(),
  ),
  operation(
    "list_companies",
    "List Folk companies",
    "List companies in the Folk CRM workspace with optional pagination cursor.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      cursor: cursorSchema.optional().describe("Pagination cursor from a previous list_companies response."),
    }).strict(),
  ),
  operation(
    "get_company",
    "Get Folk company by ID",
    "Return full profile details for a specific company in Folk CRM.",
    "read",
    z.object({
      companyId: safeId.describe("Folk company ID (e.g. com_...)."),
    }).strict(),
  ),
  operation(
    "list_notes",
    "List Folk notes",
    "List CRM notes across people and companies in Folk with optional pagination cursor.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      cursor: cursorSchema.optional().describe("Pagination cursor from a previous list_notes response."),
    }).strict(),
  ),
  operation(
    "create_person",
    "Create Folk person",
    "Create a new person (contact) record in Folk CRM.",
    "write",
    z.object({
      firstName: z.string().trim().min(1).max(200).optional().describe("Contact first name."),
      lastName: z.string().trim().min(1).max(200).optional().describe("Contact last name."),
      jobTitle: z.string().trim().max(200).optional().describe("Contact job title."),
      description: z.string().trim().max(4000).optional().describe("Optional contact bio or notes."),
      emails: z.array(z.string().trim().email().max(320)).max(20).optional().describe("Optional list of email addresses."),
      phones: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Optional list of phone numbers."),
      groupIds: z.array(safeId).max(20).optional().describe("Optional Folk group IDs to add this contact to."),
    }).strict().refine(
      (data) => Boolean(data.firstName || data.lastName || (data.emails && data.emails.length > 0)),
      "Provide at least firstName, lastName, or an email address.",
    ),
  ),
  operation(
    "create_note",
    "Create Folk note",
    "Attach a new note to a person or company in Folk CRM.",
    "write",
    z.object({
      entityId: safeId.describe("Target Folk person (per_...) or company (com_...) ID."),
      content: z.string().trim().min(1).max(10000).describe("Note text content."),
      visibility: z.enum(["public", "private"]).optional().describe("Optional note visibility (default: public)."),
    }).strict(),
  ),
];

export const FOLK_TOOLS = folkOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function folkRisk(name: string): "read" | "write" | "destructive" {
  return folkOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(FOLK_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, folkRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: folkRisk(tool.name),
}]));

export function isCurrentFolkCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isFolkConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "folk"
    && connection.config.connectionMethodKey === FOLK_METHOD
    && (connection.config.url === FOLK_API_URL || connection.config.url === `${FOLK_API_URL}/`);
}
