import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CROWDIN_API_URL = "https://api.crowdin.com/api/v2";
export const CROWDIN_METHOD = "rest-api-key";

const positiveInt = z.number().int().positive();
const limitParam = z.number().int().min(1).max(100).optional();
const offsetParam = z.number().int().min(0).optional();
const languageId = z.string().trim().regex(/^[a-zA-Z0-9-]{2,20}$/);

export interface CrowdinOperation {
  name: string;
  title: string;
  description: string;
  risk: "read" | "write";
  schema: z.ZodTypeAny;
}

const op = (
  name: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: z.ZodTypeAny,
): CrowdinOperation => ({ name, title, description, risk, schema });

export const crowdinOperations: CrowdinOperation[] = [
  op(
    "crowdin_get_user",
    "Get Authenticated User",
    "Return the authenticated Crowdin user profile.",
    "read",
    z.object({}).strict(),
  ),
  op(
    "crowdin_list_projects",
    "List Projects",
    "List Crowdin localization projects accessible to the authenticated token.",
    "read",
    z.object({
      limit: limitParam,
      offset: offsetParam,
    }).strict(),
  ),
  op(
    "crowdin_get_project",
    "Get Project",
    "Get full details and target languages for a Crowdin project by numeric ID.",
    "read",
    z.object({
      projectId: positiveInt,
    }).strict(),
  ),
  op(
    "crowdin_get_language_progress",
    "Get Language Progress",
    "Get translation and approval progress percentages per target language in a project.",
    "read",
    z.object({
      projectId: positiveInt,
      limit: limitParam,
      offset: offsetParam,
    }).strict(),
  ),
  op(
    "crowdin_list_files",
    "List Project Files",
    "List source localization files in a Crowdin project.",
    "read",
    z.object({
      projectId: positiveInt,
      limit: limitParam,
      offset: offsetParam,
    }).strict(),
  ),
  op(
    "crowdin_list_strings",
    "List Source Strings",
    "List source strings in a Crowdin project with optional text filter.",
    "read",
    z.object({
      projectId: positiveInt,
      filter: z.string().trim().min(1).max(200).optional(),
      limit: limitParam,
      offset: offsetParam,
    }).strict(),
  ),
  op(
    "crowdin_list_translations",
    "List String Translations",
    "List translations for a specific source string and target language in a project.",
    "read",
    z.object({
      projectId: positiveInt,
      stringId: positiveInt,
      languageId,
      limit: limitParam,
      offset: offsetParam,
    }).strict(),
  ),
  op(
    "crowdin_add_string",
    "Add Source String",
    "Add a new source string to a Crowdin project.",
    "write",
    z.object({
      projectId: positiveInt,
      text: z.string().min(1).max(10000),
      identifier: z.string().trim().min(1).max(512).optional(),
      context: z.string().max(4000).optional(),
      fileId: positiveInt.optional(),
      maxLength: z.number().int().min(0).max(10000).optional(),
    }).strict(),
  ),
  op(
    "crowdin_add_translation",
    "Add String Translation",
    "Submit a translation for a source string in a target language.",
    "write",
    z.object({
      projectId: positiveInt,
      stringId: positiveInt,
      languageId,
      text: z.string().min(1).max(10000),
    }).strict(),
  ),
  op(
    "crowdin_add_comment",
    "Add String Comment",
    "Add a comment or translation issue on a Crowdin source string.",
    "write",
    z.object({
      projectId: positiveInt,
      stringId: positiveInt,
      targetLanguageId: languageId,
      text: z.string().min(1).max(4000),
      type: z.enum(["comment", "issue"]).optional(),
      issueType: z.enum(["general_question", "translation_mistake", "context_request", "source_mistake"]).optional(),
    }).strict(),
  ),
];

export const CROWDIN_TOOLS = crowdinOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: false, openWorldHint: true },
}));

export function crowdinRisk(name: string): "read" | "write" | "destructive" {
  return crowdinOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(CROWDIN_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, crowdinRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: crowdinRisk(tool.name),
}]));

export function isCurrentCrowdinCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isCrowdinConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "crowdin"
    && methodKey === CROWDIN_METHOD
    && (connection.config.url === CROWDIN_API_URL || connection.config.url === `${CROWDIN_API_URL}/`);
}
