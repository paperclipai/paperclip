import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TYPEFORM_API_URL = "https://api.typeform.com";
export const TYPEFORM_METHOD = "rest-api-key";

const safeId = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{1,64}$/)
  .refine((value) => !value.includes(".."), "Path traversal is not allowed.");

const formId = safeId.describe("Typeform form ID (e.g. fZ9sZFcA).");
const workspaceId = safeId.describe("Typeform workspace ID (e.g. s2qBKr).");
const page = z.number().int().min(1).max(1000).optional().describe("1-based page number.");
const pageSize = z.number().int().min(1).max(200).optional().describe("Maximum results per page (default 20).");
const isoTimestamp = z.string().min(4).max(64).describe("ISO 8601 timestamp (e.g. 2026-01-01T00:00:00Z).");

const formField = z
  .object({
    title: z.string().min(1).max(500).describe("Question title shown to respondents."),
    type: z
      .enum([
        "short_text",
        "long_text",
        "email",
        "number",
        "yes_no",
        "multiple_choice",
        "rating",
        "opinion_scale",
        "date",
        "website",
        "statement",
      ])
      .describe("Typeform field type."),
    ref: safeId.optional().describe("Optional stable field reference."),
    required: z.boolean().optional().describe("Whether an answer is required."),
    choices: z
      .array(z.string().min(1).max(255))
      .min(1)
      .max(50)
      .optional()
      .describe("Choice labels (required when type is multiple_choice)."),
  })
  .strict()
  .refine((field) => field.type !== "multiple_choice" || (Array.isArray(field.choices) && field.choices.length > 0), {
    message: "multiple_choice fields require at least one choice.",
  });

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `typeform_${name}`, title, description, risk, schema };
}

export const typeformOperations = [
  operation(
    "get_account",
    "Get Typeform account",
    "Return the connected Typeform user profile (user_id, email, alias, language).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_workspaces",
    "List Typeform workspaces",
    "List workspaces in the connected Typeform account.",
    "read",
    z
      .object({
        search: z.string().min(1).max(256).optional().describe("Optional workspace name filter."),
        page,
        pageSize,
      })
      .strict(),
  ),
  operation(
    "list_forms",
    "List Typeform forms",
    "List forms across the account or within a specific workspace.",
    "read",
    z
      .object({
        search: z.string().min(1).max(256).optional().describe("Optional form title search string."),
        workspaceId: workspaceId.optional(),
        page,
        pageSize,
      })
      .strict(),
  ),
  operation(
    "get_form",
    "Get Typeform form",
    "Retrieve full form definition including title, settings, fields, and display URL.",
    "read",
    z.object({ formId }).strict(),
  ),
  operation(
    "list_responses",
    "List form responses",
    "Retrieve submitted responses for a Typeform form with optional date, completion, and cursor filters.",
    "read",
    z
      .object({
        formId,
        pageSize: z.number().int().min(1).max(1000).optional().describe("Maximum responses to return (default 25)."),
        since: isoTimestamp.optional(),
        until: isoTimestamp.optional(),
        after: z.string().max(256).optional().describe("Pagination token to fetch responses after."),
        before: z.string().max(256).optional().describe("Pagination token to fetch responses before."),
        completed: z.boolean().optional().describe("Filter by completed status."),
        query: z.string().min(1).max(256).optional().describe("Optional search string across answer values."),
      })
      .strict(),
  ),
  operation(
    "list_webhooks",
    "List form webhooks",
    "List webhooks configured on a Typeform form.",
    "read",
    z.object({ formId }).strict(),
  ),
  operation(
    "create_form",
    "Create Typeform form",
    "Create a new Typeform form with a title, optional workspace ID, and optional initial question fields.",
    "write",
    z
      .object({
        title: z.string().min(1).max(255).describe("Form title."),
        type: z.enum(["form", "quiz"]).optional().describe("Form type (default form)."),
        workspaceId: workspaceId.optional().describe("Optional workspace ID to create the form inside."),
        fields: z.array(formField).max(50).optional().describe("Optional list of initial question fields."),
      })
      .strict(),
  ),
  operation(
    "update_form_title",
    "Update Typeform form title",
    "Rename an existing Typeform form using JSON Patch.",
    "write",
    z
      .object({
        formId,
        title: z.string().min(1).max(255).describe("New form title."),
      })
      .strict(),
  ),
  operation(
    "create_workspace",
    "Create Typeform workspace",
    "Create a new workspace in the connected Typeform account.",
    "write",
    z
      .object({
        name: z.string().min(1).max(255).describe("Workspace name."),
      })
      .strict(),
  ),
] as const;

export const TYPEFORM_TOOLS = typeformOperations.map((item) => ({
  name: item.name,
  title: item.title,
  description: item.description,
  inputSchema: z.toJSONSchema(item.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: item.risk === "read",
    destructiveHint: item.risk === "destructive",
    idempotentHint: item.risk === "read",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, (typeof TYPEFORM_TOOLS)[number]>(TYPEFORM_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(typeformOperations.map((item) => [item.name, item.risk]));

export function typeformRisk(name: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(name) ?? "write";
}

export function isCurrentTypeformCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = typeformRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}

export function isTypeformConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const source = connection.config?.sourceTemplateKey;
  const method = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api" && source === "typeform" && (method === undefined || method === TYPEFORM_METHOD);
}
