import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CRON_JOB_ORG_API_URL = "https://api.cron-job.org";
export const CRON_JOB_ORG_METHOD = "rest-api-key";
const jobIdSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const httpUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    try {
      const proto = new URL(value).protocol;
      return proto === "https:" || proto === "http:";
    } catch {
      return false;
    }
  }, "URL must use http: or https:");

const scheduleSchema = z
  .object({
    timezone: z.string().trim().min(1).max(100).optional(),
    hours: z.array(z.number().int().min(-1).max(23)).min(1).max(24).optional(),
    mdays: z.array(z.number().int().min(-1).max(31)).min(1).max(31).optional(),
    minutes: z.array(z.number().int().min(-1).max(59)).min(1).max(60).optional(),
    months: z.array(z.number().int().min(-1).max(12)).min(1).max(12).optional(),
    wdays: z.array(z.number().int().min(-1).max(6)).min(1).max(7).optional(),
    expiresAt: z.number().int().min(0).optional(),
  })
  .strict();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `cron_job_org_${name}`, title, description, risk, schema };
}

export const cronJobOrgOperations = [
  operation(
    "list_jobs",
    "List cron-job.org jobs",
    "List scheduled cron jobs in the authenticated cron-job.org account.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_job",
    "Get cron-job.org job",
    "Retrieve detailed schedule, status, and notification settings for a single cron job without exposing HTTP Basic credentials or custom headers.",
    "read",
    z.object({
      jobId: jobIdSchema.describe("Numeric cron-job.org job ID."),
    }).strict(),
  ),
  operation(
    "get_job_history",
    "Get cron-job.org job history",
    "Retrieve recent execution history and upcoming scheduled execution timestamps for a cron job.",
    "read",
    z.object({
      jobId: jobIdSchema.describe("Numeric cron-job.org job ID."),
    }).strict(),
  ),
  operation(
    "create_job",
    "Create cron-job.org job",
    "Create a new scheduled HTTP cron job (defaults to disabled unless enabled=true).",
    "write",
    z.object({
      url: httpUrl.describe("Target HTTP or HTTPS URL for the cron job."),
      title: z.string().trim().min(1).max(200).optional().describe("Optional display title for the job."),
      enabled: z.boolean().optional().describe("Whether the job is enabled immediately (default false)."),
      saveResponses: z.boolean().optional().describe("Whether to save execution responses (default false)."),
      requestMethod: z.number().int().min(0).max(8).optional().describe("HTTP method code: 0=GET, 1=POST, 2=OPTIONS, 3=HEAD, 4=PUT, 5=DELETE, 6=TRACE, 7=CONNECT, 8=PATCH."),
      requestTimeout: z.number().int().min(1).max(30).optional().describe("Request timeout in seconds (1-30)."),
      schedule: scheduleSchema.optional().describe("Optional cron schedule configuration."),
    }).strict(),
  ),
  operation(
    "update_job",
    "Update cron-job.org job",
    "Update URL, title, enabled state, timeout, method, or schedule for an existing cron job.",
    "write",
    z
      .object({
        jobId: jobIdSchema.describe("Numeric cron-job.org job ID to update."),
        url: httpUrl.optional().describe("Updated target HTTP or HTTPS URL."),
        title: z.string().trim().min(1).max(200).optional().describe("Updated display title."),
        enabled: z.boolean().optional().describe("Enable or disable the job."),
        saveResponses: z.boolean().optional().describe("Enable or disable saving execution responses."),
        requestMethod: z.number().int().min(0).max(8).optional().describe("Updated HTTP method code (0-8)."),
        requestTimeout: z.number().int().min(1).max(30).optional().describe("Updated timeout in seconds (1-30)."),
        schedule: scheduleSchema.optional().describe("Updated schedule configuration."),
      })
      .strict()
      .refine(
        (data) =>
          data.url !== undefined ||
          data.title !== undefined ||
          data.enabled !== undefined ||
          data.saveResponses !== undefined ||
          data.requestMethod !== undefined ||
          data.requestTimeout !== undefined ||
          data.schedule !== undefined,
        "At least one field to update must be provided",
      ),
  ),
  operation(
    "delete_job",
    "Delete cron-job.org job",
    "Delete an existing scheduled cron job by ID.",
    "destructive",
    z.object({
      jobId: jobIdSchema.describe("Numeric cron-job.org job ID to delete."),
    }).strict(),
  ),
];

export const CRON_JOB_ORG_TOOLS = cronJobOrgOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function cronJobOrgRisk(name: string): "read" | "write" | "destructive" {
  return cronJobOrgOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  CRON_JOB_ORG_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, cronJobOrgRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: cronJobOrgRisk(tool.name),
    },
  ]),
);

export function isCurrentCronJobOrgCatalogEntry(entry: {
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

export function isCronJobOrgConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "cron-job-org" &&
    connection.config.connectionMethodKey === CRON_JOB_ORG_METHOD &&
    (connection.config.url === undefined ||
      connection.config.url === CRON_JOB_ORG_API_URL ||
      connection.config.url === `${CRON_JOB_ORG_API_URL}/`)
  );
}
