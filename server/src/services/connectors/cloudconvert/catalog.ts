import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CLOUDCONVERT_API_URL = "https://api.cloudconvert.com/v2";
export const CLOUDCONVERT_METHOD = "rest-api-key";

const uuidSchema = z
  .string()
  .trim()
  .uuid("Expected a valid CloudConvert UUID (e.g. 'f2ad94e6-cc92-4865-802f-e54a19a7c4f7').");

const formatSchema = z
  .string()
  .trim()
  .min(1)
  .max(24)
  .regex(/^[A-Za-z0-9._-]+$/, "Format must contain only letters, digits, dots, underscores, or hyphens.")
  .refine((v) => v !== "." && v !== "..", "Format cannot be '.' or '..'.");

const statusSchema = z.enum(["waiting", "processing", "finished", "error"]);

const pagination = {
  perPage: z.number().int().min(1).max(100).optional().describe("Items per page (1-100, default: 25)."),
  page: z.number().int().min(1).optional().describe("1-based page number (default: 1)."),
};

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `cloudconvert_${name}`, title, description, risk, schema };
}

export const cloudconvertOperations = [
  operation(
    "get_current_user",
    "Get CloudConvert user",
    "Return the authenticated CloudConvert user profile and remaining conversion credits.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_jobs",
    "List CloudConvert jobs",
    "List CloudConvert jobs with optional status or tag filters and pagination.",
    "read",
    z
      .object({
        status: statusSchema.optional().describe("Optional job status filter."),
        tag: z.string().trim().min(1).max(128).optional().describe("Optional job tag filter."),
        ...pagination,
      })
      .strict(),
  ),
  operation(
    "get_job",
    "Get CloudConvert job",
    "Inspect a single CloudConvert job by UUID, including its tasks and result metadata.",
    "read",
    z
      .object({
        jobId: uuidSchema.describe("CloudConvert job UUID."),
      })
      .strict(),
  ),
  operation(
    "list_tasks",
    "List CloudConvert tasks",
    "List CloudConvert tasks with optional jobId, status, or operation filters and pagination.",
    "read",
    z
      .object({
        jobId: uuidSchema.optional().describe("Filter tasks by parent job UUID."),
        status: statusSchema.optional().describe("Filter tasks by status."),
        operation: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(/^[a-z0-9/_-]+$/i, "Operation must contain only letters, digits, '/', '_', or '-'.")
          .optional()
          .describe("Filter tasks by operation name (e.g. 'convert', 'import/url', 'export/url')."),
        ...pagination,
      })
      .strict(),
  ),
  operation(
    "get_task",
    "Get CloudConvert task",
    "Inspect a single CloudConvert task by UUID, including status, credits used, and result files.",
    "read",
    z
      .object({
        taskId: uuidSchema.describe("CloudConvert task UUID."),
      })
      .strict(),
  ),
  operation(
    "list_convert_formats",
    "List supported conversion formats",
    "List supported CloudConvert input/output file format pairs and conversion engines.",
    "read",
    z
      .object({
        inputFormat: formatSchema.optional().describe("Filter by input file format (e.g. 'txt', 'docx', 'png')."),
        outputFormat: formatSchema.optional().describe("Filter by output file format (e.g. 'pdf', 'webp')."),
        engine: formatSchema.optional().describe("Filter by conversion engine name."),
      })
      .strict(),
  ),
  operation(
    "create_job",
    "Create CloudConvert job",
    "Create a new CloudConvert conversion job with a map of named tasks (each task must specify an 'operation') and an optional tag. Consumes conversion credits when executed.",
    "write",
    z
      .object({
        tasks: z
          .record(
            z.string().trim().min(1).max(64),
            z
              .object({
                operation: z.string().trim().min(1).max(64),
              })
              .passthrough(),
          )
          .refine((obj) => Object.keys(obj).length > 0, "Provide at least one named task.")
          .describe("Map of named task definitions (e.g. import-1, convert-1, export-1)."),
        tag: z.string().trim().min(1).max(128).optional().describe("Optional tag to label the job."),
      })
      .strict(),
  ),
  operation(
    "cancel_task",
    "Cancel CloudConvert task",
    "Cancel a waiting or processing CloudConvert task by UUID.",
    "write",
    z
      .object({
        taskId: uuidSchema.describe("CloudConvert task UUID to cancel."),
      })
      .strict(),
  ),
] as const;

export const CLOUDCONVERT_TOOLS = cloudconvertOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read" || op.name === "cloudconvert_cancel_task",
    openWorldHint: true,
  },
}));

const CLOUDCONVERT_RISKS = new Map(cloudconvertOperations.map((op) => [op.name, op.risk]));

export function cloudconvertRisk(name: string): "read" | "write" | "destructive" {
  return CLOUDCONVERT_RISKS.get(name) ?? "write";
}

const CLOUDCONVERT_HASHES = new Map(
  CLOUDCONVERT_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, cloudconvertRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentCloudconvertCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = CLOUDCONVERT_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === cloudconvertRisk(entry.toolName),
  );
}
