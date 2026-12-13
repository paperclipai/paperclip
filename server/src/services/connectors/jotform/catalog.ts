import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const JOTFORM_API_URL = "https://api.jotform.com";
export const JOTFORM_METHOD = "rest-api-key";

const NUMERIC_ID_RE = /^[0-9]{1,25}$/;
const QUESTION_KEY_RE = /^[A-Za-z0-9_]{1,64}$/;

const formIdSchema = z.string().trim().regex(
  NUMERIC_ID_RE,
  "Form ID must be a numeric Jotform form ID (e.g. '263460344095154').",
);

const submissionIdSchema = z.string().trim().regex(
  NUMERIC_ID_RE,
  "Submission ID must be a numeric Jotform submission ID.",
);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `jotform_${name}`, title, description, risk, schema };
}

export const jotformOperations = [
  operation(
    "get_user",
    "Get Jotform user profile",
    "Retrieve the authenticated Jotform user account profile, username, email, and plan tier.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_usage",
    "Get Jotform account usage",
    "Retrieve monthly submission, view, upload, form count, and API call usage for the connected Jotform account.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_forms",
    "List Jotform forms",
    "List forms owned by the connected Jotform account with optional offset, limit, and sort order.",
    "read",
    z.object({
      offset: z.number().int().min(0).max(10_000).optional().describe("Zero-based pagination offset (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum forms to return (1-100, default 20)."),
      orderby: z.enum(["id", "username", "title", "status", "created_at", "updated_at", "new", "count"]).optional().describe("Field to order forms by."),
    }).strict(),
  ),
  operation(
    "get_form",
    "Get Jotform form",
    "Retrieve metadata, status, submission count, and URL for a single Jotform form by numeric formId.",
    "read",
    z.object({
      formId: formIdSchema.describe("Numeric Jotform form ID."),
    }).strict(),
  ),
  operation(
    "list_form_questions",
    "List Jotform form questions",
    "Retrieve all questions and field definitions (question IDs, types, names, labels) for a Jotform form.",
    "read",
    z.object({
      formId: formIdSchema.describe("Numeric Jotform form ID."),
    }).strict(),
  ),
  operation(
    "list_form_submissions",
    "List Jotform form submissions",
    "List submissions for a specific Jotform form with optional offset, limit, and sort order.",
    "read",
    z.object({
      formId: formIdSchema.describe("Numeric Jotform form ID."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Zero-based pagination offset (default 0)."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum submissions to return (1-100, default 20)."),
      orderby: z.enum(["id", "created_at", "updated_at", "status"]).optional().describe("Field to order submissions by."),
    }).strict(),
  ),
  operation(
    "get_submission",
    "Get Jotform submission",
    "Retrieve full answers and metadata for a single Jotform submission by numeric submissionId.",
    "read",
    z.object({
      submissionId: submissionIdSchema.describe("Numeric Jotform submission ID."),
    }).strict(),
  ),
  operation(
    "create_form_submission",
    "Create Jotform form submission",
    "Submit answers to a Jotform form by numeric formId. Pass a map of question keys (e.g. '3' or '3_first') to string values.",
    "write",
    z.object({
      formId: formIdSchema.describe("Numeric Jotform form ID."),
      answers: z.record(
        z.string().regex(QUESTION_KEY_RE, "Answer keys must be valid Jotform question keys (e.g. '3' or '3_first')."),
        z.string().max(10_000),
      ).refine((obj) => Object.keys(obj).length > 0 && Object.keys(obj).length <= 100, {
        message: "Provide between 1 and 100 answer fields.",
      }).describe("Map of Jotform question keys to string answer values."),
    }).strict(),
  ),
];

export const JOTFORM_TOOLS = jotformOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function jotformRisk(name: string): "read" | "write" | "destructive" {
  return jotformOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(JOTFORM_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, jotformRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: jotformRisk(tool.name),
}]));

export function isCurrentJotformCatalogEntry(entry: {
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

export function isJotformConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "jotform"
    && methodKey === JOTFORM_METHOD
    && (url === JOTFORM_API_URL || url === `${JOTFORM_API_URL}/`);
}
