import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SURVICATE_API_URL = "https://data-api.survicate.com/v2";
export const SURVICATE_METHOD = "rest-api-key";

const survicateIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Must be a valid Survicate resource ID.")
  .refine((v) => v !== "." && v !== "..", "Must be a valid Survicate resource ID.");

const itemsPerPageSchema = z.number().int().min(1).max(100).optional();

function isRealIsoTimestampOrDate(value: string): boolean {
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]);
    const d = Number(dateOnly[3]);
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/.exec(value);
  if (!iso) return false;
  const y = Number(iso[1]);
  const m = Number(iso[2]);
  const d = Number(iso[3]);
  const dt = new Date(value);
  return !Number.isNaN(dt.getTime()) && dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

const dateFilterSchema = z
  .string()
  .trim()
  .refine(isRealIsoTimestampOrDate, "Must be a valid YYYY-MM-DD date or ISO-8601 UTC timestamp.");

const nextUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .refine((raw) => {
    try {
      const u = new URL(raw);
      return u.origin === "https://data-api.survicate.com" && u.pathname.startsWith("/v2/");
    } catch {
      return false;
    }
  }, "nextUrl must be a valid https://data-api.survicate.com/v2/ pagination URL.")
  .optional();

function operation<T extends z.ZodType>(key: string, title: string, description: string, schema: T) {
  return { name: `survicate_${key}`, title, description, risk: "read" as const, schema };
}

export const survicateOperations = [
  operation(
    "list_surveys",
    "List Survicate surveys",
    "List surveys in the authenticated Survicate workspace with pagination support.",
    z
      .object({
        itemsPerPage: itemsPerPageSchema.describe("Number of surveys per page (1-100)."),
        nextUrl: nextUrlSchema.describe("Pagination nextUrl returned by a previous list_surveys call."),
      })
      .strict(),
  ),
  operation(
    "get_survey",
    "Get Survicate survey",
    "Retrieve full metadata for a single Survicate survey by ID.",
    z
      .object({
        surveyId: survicateIdSchema.describe("Survicate survey ID."),
      })
      .strict(),
  ),
  operation(
    "list_survey_questions",
    "List Survicate survey questions",
    "List all questions configured in a Survicate survey.",
    z
      .object({
        surveyId: survicateIdSchema.describe("Survicate survey ID."),
        itemsPerPage: itemsPerPageSchema.describe("Number of questions per page (1-100)."),
        nextUrl: nextUrlSchema.describe("Pagination nextUrl returned by a previous list_survey_questions call."),
      })
      .strict(),
  ),
  operation(
    "list_survey_responses",
    "List Survicate survey responses",
    "List responses submitted to a Survicate survey with optional start/end date filters and pagination.",
    z
      .object({
        surveyId: survicateIdSchema.describe("Survicate survey ID."),
        start: dateFilterSchema.optional().describe("Filter responses starting at this date/timestamp."),
        end: dateFilterSchema.optional().describe("Filter responses ending at this date/timestamp."),
        itemsPerPage: itemsPerPageSchema.describe("Number of responses per page (1-100)."),
        nextUrl: nextUrlSchema.describe("Pagination nextUrl returned by a previous list_survey_responses call."),
      })
      .strict(),
  ),
  operation(
    "get_respondent_attributes",
    "Get Survicate respondent attributes",
    "Retrieve custom attributes recorded for a Survicate respondent by UUID.",
    z
      .object({
        respondentUuid: survicateIdSchema.describe("Survicate respondent UUID."),
      })
      .strict(),
  ),
  operation(
    "list_respondent_responses",
    "List Survicate respondent responses",
    "List all survey responses submitted by a specific Survicate respondent UUID.",
    z
      .object({
        respondentUuid: survicateIdSchema.describe("Survicate respondent UUID."),
        itemsPerPage: itemsPerPageSchema.describe("Number of responses per page (1-100)."),
        nextUrl: nextUrlSchema.describe("Pagination nextUrl returned by a previous list_respondent_responses call."),
      })
      .strict(),
  ),
] as const;

export const SURVICATE_TOOLS = survicateOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const SURVICATE_RISKS = new Map(survicateOperations.map((op) => [op.name, op.risk]));

export function survicateRisk(name: string): "read" | "write" {
  return SURVICATE_RISKS.get(name) ?? "write";
}

const SURVICATE_HASHES = new Map(
  SURVICATE_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, survicateRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentSurvicateCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = SURVICATE_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === survicateRisk(entry.toolName),
  );
}
