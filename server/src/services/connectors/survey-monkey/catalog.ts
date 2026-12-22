import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SURVEY_MONKEY_API_URL = "https://api.surveymonkey.com/v3";
export const SURVEY_MONKEY_METHOD = "rest-api-key";

export const surveymonkeyNumericId = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[0-9]+$/, "Identifier must be a positive numeric SurveyMonkey ID.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `surveymonkey_${name}`, title, description, risk, schema };
}

export const surveyMonkeyOperations = [
  operation(
    "get_current_user",
    "Get current SurveyMonkey user",
    "Return the authenticated SurveyMonkey user profile, account type, granted scopes, and plan feature limits.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_surveys",
    "List SurveyMonkey surveys",
    "List surveys in the SurveyMonkey account with optional title filter, sorting, and pagination.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum surveys per page (1-100)."),
        title: z.string().min(1).max(200).optional().describe("Optional title search substring."),
        sortBy: z
          .enum(["title", "date_modified", "num_responses"])
          .optional()
          .describe("Field to sort surveys by."),
        sortOrder: z.enum(["ASC", "DESC"]).optional().describe("Sort direction (ASC or DESC)."),
      })
      .strict(),
  ),
  operation(
    "get_survey",
    "Get SurveyMonkey survey",
    "Fetch summary metadata for a specific SurveyMonkey survey by numeric survey ID.",
    "read",
    z
      .object({
        surveyId: surveymonkeyNumericId.describe("Numeric SurveyMonkey survey ID."),
      })
      .strict(),
  ),
  operation(
    "get_survey_details",
    "Get SurveyMonkey survey details",
    "Fetch full survey structure including pages and questions for a specific survey ID.",
    "read",
    z
      .object({
        surveyId: surveymonkeyNumericId.describe("Numeric SurveyMonkey survey ID."),
      })
      .strict(),
  ),
  operation(
    "list_collectors",
    "List SurveyMonkey collectors",
    "List response collectors (web links, email invitations) for a specific survey ID.",
    "read",
    z
      .object({
        surveyId: surveymonkeyNumericId.describe("Numeric SurveyMonkey survey ID."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum collectors per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "list_responses",
    "List SurveyMonkey responses",
    "List responses submitted to a specific survey ID with optional status filter and pagination.",
    "read",
    z
      .object({
        surveyId: surveymonkeyNumericId.describe("Numeric SurveyMonkey survey ID."),
        status: z
          .enum(["completed", "partial", "overquota", "disqualified"])
          .optional()
          .describe("Optional response status filter."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
        perPage: z.number().int().min(1).max(100).optional().describe("Maximum responses per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "create_survey",
    "Create SurveyMonkey survey",
    "Create a new draft survey in the SurveyMonkey account.",
    "write",
    z
      .object({
        title: z.string().min(1).max(255).describe("Title of the new survey."),
        nickname: z.string().min(1).max(255).optional().describe("Optional internal nickname."),
        language: z
          .string()
          .min(2)
          .max(10)
          .regex(/^[a-zA-Z_-]+$/, "Language must be a valid locale code (e.g. 'en').")
          .optional()
          .describe("Optional survey language code (e.g. 'en')."),
      })
      .strict(),
  ),
  operation(
    "create_collector",
    "Create SurveyMonkey collector",
    "Create a new weblink or email collector for an existing SurveyMonkey survey.",
    "write",
    z
      .object({
        surveyId: surveymonkeyNumericId.describe("Numeric SurveyMonkey survey ID."),
        type: z.enum(["weblink", "email"]).describe("Collector type ('weblink' or 'email')."),
        name: z.string().min(1).max(255).optional().describe("Optional collector display name."),
      })
      .strict(),
  ),
] as const;

export const SURVEY_MONKEY_TOOLS = surveyMonkeyOperations.map(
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

export const SURVEY_MONKEY_TOOL_BY_NAME = new Map<
  string,
  (typeof surveyMonkeyOperations)[number]
>(surveyMonkeyOperations.map((op) => [op.name, op]));

export function surveyMonkeyRisk(name: string): "read" | "write" | "destructive" {
  return SURVEY_MONKEY_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  SURVEY_MONKEY_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, surveyMonkeyRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: surveyMonkeyRisk(tool.name),
    },
  ]),
);

export function isCurrentSurveyMonkeyCatalogEntry(entry: {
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

export function isSurveyMonkeyConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "survey-monkey" &&
    connection.config.connectionMethodKey === SURVEY_MONKEY_METHOD &&
    (connection.config.url === SURVEY_MONKEY_API_URL ||
      connection.config.url === `${SURVEY_MONKEY_API_URL}/`)
  );
}
