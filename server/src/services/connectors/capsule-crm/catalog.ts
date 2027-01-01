import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CAPSULE_CRM_API_URL = "https://api.capsulecrm.com/api/v2";
export const CAPSULE_CRM_METHOD = "rest-api-key";

export const capsuleCrmNumericId = z
  .string()
  .min(1)
  .max(20)
  .regex(/^[0-9]+$/, "Identifier must be a positive numeric Capsule CRM ID.");

export function isValidCalendarDate(raw: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const calendarDate = z
  .string()
  .length(10)
  .refine((value) => isValidCalendarDate(value), {
    message: "Date must be a valid calendar date in YYYY-MM-DD format.",
  });

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `capsule_crm_${name}`, title, description, risk, schema };
}

export const capsuleCrmOperations = [
  operation(
    "get_current_user",
    "Get current Capsule CRM user",
    "Return the authenticated Capsule CRM user profile, username, timezone, and currency.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_parties",
    "List Capsule CRM parties",
    "List contacts (people) and organisations in Capsule CRM with pagination.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum parties per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "search_parties",
    "Search Capsule CRM parties",
    "Search Capsule CRM contacts and organisations by name, email, or keyword.",
    "read",
    z
      .object({
        query: z.string().min(1).max(200).describe("Search query string."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum parties per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "get_party",
    "Get Capsule CRM party",
    "Fetch detailed contact or organisation information by numeric party ID.",
    "read",
    z
      .object({
        partyId: capsuleCrmNumericId.describe("Numeric Capsule CRM party ID."),
      })
      .strict(),
  ),
  operation(
    "list_opportunities",
    "List Capsule CRM opportunities",
    "List sales opportunities in Capsule CRM with pagination.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum opportunities per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "list_tasks",
    "List Capsule CRM tasks",
    "List follow-up tasks in Capsule CRM with optional status filter and pagination.",
    "read",
    z
      .object({
        status: z.enum(["open", "completed", "pending"]).optional().describe("Optional task status filter."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum tasks per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "list_projects",
    "List Capsule CRM projects",
    "List projects (cases/kases) in Capsule CRM with pagination.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum projects per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "create_party",
    "Create Capsule CRM party",
    "Create a new person contact or organisation in Capsule CRM.",
    "write",
    z
      .object({
        type: z.enum(["person", "organisation"]).describe("Party type: 'person' or 'organisation'."),
        firstName: z.string().min(1).max(120).optional().describe("First name (for person parties)."),
        lastName: z.string().min(1).max(120).optional().describe("Last name (for person parties)."),
        name: z.string().min(1).max(200).optional().describe("Organisation name (required for organisation parties)."),
        jobTitle: z.string().min(1).max(120).optional().describe("Optional job title for a person."),
        about: z.string().min(1).max(2000).optional().describe("Optional background notes."),
        email: z.string().email().max(254).optional().describe("Optional primary email address."),
        phone: z.string().min(1).max(64).optional().describe("Optional primary phone number."),
      })
      .strict(),
  ),
  operation(
    "create_task",
    "Create Capsule CRM task",
    "Create a follow-up task in Capsule CRM, optionally linked to a party, opportunity, or project.",
    "write",
    z
      .object({
        description: z.string().min(1).max(255).describe("Task summary/description."),
        detail: z.string().min(1).max(4000).optional().describe("Optional extended task notes."),
        dueOn: calendarDate.optional().describe("Optional due date in YYYY-MM-DD format."),
        partyId: capsuleCrmNumericId.optional().describe("Optional numeric party ID to link."),
        opportunityId: capsuleCrmNumericId.optional().describe("Optional numeric opportunity ID to link."),
        projectId: capsuleCrmNumericId.optional().describe("Optional numeric project (kase) ID to link."),
      })
      .strict(),
  ),
] as const;

export const CAPSULE_CRM_TOOLS = capsuleCrmOperations.map(
  ({ name, title, description, risk, schema }) => ({
    name,
    title,
    description,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    annotations: {
      readOnlyHint: risk === "read",
      destructiveHint: risk === "destructive",
      idempotentHint: risk === "read",
      openWorldHint: true,
    },
  }),
);

export const CAPSULE_CRM_TOOL_BY_NAME = new Map<
  string,
  (typeof capsuleCrmOperations)[number]
>(capsuleCrmOperations.map((op) => [op.name, op]));

export function capsuleCrmRisk(name: string): "read" | "write" | "destructive" {
  return CAPSULE_CRM_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  CAPSULE_CRM_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, capsuleCrmRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: capsuleCrmRisk(tool.name),
    },
  ]),
);

export function isCurrentCapsuleCrmCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isCapsuleCrmConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "capsule-crm" &&
    connection.config.connectionMethodKey === CAPSULE_CRM_METHOD &&
    (connection.config.url === CAPSULE_CRM_API_URL ||
      connection.config.url === `${CAPSULE_CRM_API_URL}/`)
  );
}
