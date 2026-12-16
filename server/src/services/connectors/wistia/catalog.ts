import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WISTIA_API_URL = "https://api.wistia.com/v1";
export const WISTIA_METHOD = "rest-api-key";

const wistiaHashedId = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9]{6,32}$/, "Expected an alphanumeric Wistia hashed ID (e.g. 'klwltaylxd').");

const pagination = {
  page: z.number().int().min(1).optional().describe("1-based page number (default: 1)."),
  perPage: z.number().int().min(1).max(100).optional().describe("Items per page (1-100, default: 25)."),
};

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `wistia_${name}`, title, description, risk, schema };
}

export const wistiaOperations = [
  operation(
    "get_account",
    "Get Wistia account",
    "Return the authenticated Wistia account summary (id, name, URL, media and project counts).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_projects",
    "List Wistia projects",
    "List Wistia projects (folders) in the account with optional sorting and pagination.",
    "read",
    z
      .object({
        sortBy: z.enum(["name", "created", "updated", "mediaCount"]).optional().describe("Sort field."),
        sortDirection: z.union([z.literal(0), z.literal(1)]).optional().describe("Sort direction: 0 (desc) or 1 (asc)."),
        ...pagination,
      })
      .strict(),
  ),
  operation(
    "get_project",
    "Get Wistia project",
    "Inspect a single Wistia project (folder) by hashed ID, including its medias list.",
    "read",
    z
      .object({
        projectId: wistiaHashedId.describe("Wistia project hashed ID (e.g. 'mk5dl9ia7t')."),
      })
      .strict(),
  ),
  operation(
    "list_medias",
    "List Wistia medias",
    "List videos and audio medias in Wistia with optional project, name, or type filters and pagination.",
    "read",
    z
      .object({
        projectId: wistiaHashedId.optional().describe("Filter medias by project hashed ID."),
        name: z.string().trim().min(1).max(200).optional().describe("Filter medias by exact name."),
        type: z.enum(["Video", "Audio", "Image", "PdfDocument", "MicrosoftOfficeDocument", "Swf", "UnknownType"]).optional(),
        sortBy: z.enum(["name", "created", "updated", "position"]).optional().describe("Sort field."),
        sortDirection: z.union([z.literal(0), z.literal(1)]).optional().describe("Sort direction: 0 (desc) or 1 (asc)."),
        ...pagination,
      })
      .strict(),
  ),
  operation(
    "get_media",
    "Get Wistia media",
    "Inspect a single Wistia media (video/audio) by hashed ID, including duration, status, thumbnail, and assets.",
    "read",
    z
      .object({
        hashedId: wistiaHashedId.describe("Wistia media hashed ID (e.g. 'klwltaylxd')."),
      })
      .strict(),
  ),
  operation(
    "get_account_stats",
    "Get Wistia account stats",
    "Return account-wide Wistia engagement statistics (load_count, play_count, hours_watched).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_project",
    "Create Wistia project",
    "Create a new Wistia project (folder) with a name and optional visibility/upload flags.",
    "write",
    z
      .object({
        name: z.string().trim().min(1).max(255).describe("Name of the new Wistia project."),
        public: z.boolean().optional().describe("Whether the project is publicly accessible."),
        anonymousCanUpload: z.boolean().optional().describe("Whether anonymous visitors can upload media."),
        anonymousCanDownload: z.boolean().optional().describe("Whether anonymous visitors can download media."),
      })
      .strict(),
  ),
  operation(
    "update_media",
    "Update Wistia media",
    "Update a Wistia media's name or description by hashed ID.",
    "write",
    z
      .object({
        hashedId: wistiaHashedId.describe("Wistia media hashed ID to update."),
        name: z.string().trim().min(1).max(255).optional().describe("Updated media title."),
        description: z.string().max(4000).optional().describe("Updated media description."),
      })
      .strict()
      .refine((v) => v.name !== undefined || v.description !== undefined, {
        message: "Provide at least one of 'name' or 'description' to update.",
      }),
  ),
] as const;

export const WISTIA_TOOLS = wistiaOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read" || op.name === "wistia_update_media",
    openWorldHint: true,
  },
}));

const WISTIA_RISKS = new Map(wistiaOperations.map((op) => [op.name, op.risk]));

export function wistiaRisk(name: string): "read" | "write" | "destructive" {
  return WISTIA_RISKS.get(name) ?? "write";
}

const WISTIA_HASHES = new Map(
  WISTIA_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, wistiaRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentWistiaCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = WISTIA_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === wistiaRisk(entry.toolName),
  );
}
