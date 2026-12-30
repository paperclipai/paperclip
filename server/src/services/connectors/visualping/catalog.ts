import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const VISUALPING_API_URL = "https://job.api.visualping.io/v2";
export const VISUALPING_METHOD = "rest-api-key";

const JOB_ID_RE = /^\d{1,18}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;

const jobIdSchema = z.string().trim().regex(JOB_ID_RE, "Visualping jobId must be a numeric ID");
const workspaceIdSchema = z.string().trim().regex(WORKSPACE_ID_RE, "Invalid workspaceId");
const httpUrlSchema = z.string().trim().max(2048).regex(HTTP_URL_RE, "URL must start with http:// or https://");
const monitorModeSchema = z.enum(["VISUAL", "TEXT", "WEB", "ALL"]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `visualping_${name}`, title, description, risk, schema };
}

export const visualpingOperations = [
  operation(
    "list_jobs",
    "List Visualping monitors",
    "List website monitoring jobs configured in your Visualping account or workspace with optional pagination.",
    "read",
    z.object({
      pageIndex: z.number().int().min(0).max(10_000).optional().describe("Zero-based page index (default 0)."),
      pageSize: z.number().int().min(1).max(100).optional().describe("Number of monitors per page (1-100)."),
      workspaceId: workspaceIdSchema.optional().describe("Optional Visualping workspace ID for Business accounts."),
    }).strict(),
  ),
  operation(
    "get_job",
    "Get Visualping monitor details",
    "Retrieve full configuration, schedule, notification settings, and recent check history for a specific Visualping monitor by numeric jobId.",
    "read",
    z.object({
      jobId: jobIdSchema.describe("Numeric Visualping job ID."),
    }).strict(),
  ),
  operation(
    "get_report_page",
    "Get Visualping change report feed",
    "Retrieve a reverse-chronological feed of change summaries and check outcomes across Visualping monitors.",
    "read",
    z.object({
      pageIndex: z.number().int().min(0).max(10_000).optional().describe("Zero-based page index (default 0)."),
      pageSize: z.number().int().min(1).max(100).optional().describe("Number of report entries per page (1-100)."),
      workspaceId: workspaceIdSchema.optional().describe("Optional Visualping workspace ID."),
    }).strict(),
  ),
  operation(
    "create_job",
    "Create Visualping monitor",
    "Create a new website monitoring job in Visualping for a target URL, check interval (minutes), and monitoring mode.",
    "write",
    z.object({
      url: httpUrlSchema.describe("Target webpage URL to monitor (http:// or https://)."),
      description: z.string().trim().min(1).max(200).optional().describe("Human-readable label for the monitor."),
      interval: z.number().int().min(5).max(43_200).optional().describe("Check frequency in minutes (e.g. 60 for hourly, 1440 for daily)."),
      mode: monitorModeSchema.optional().describe("Comparison mode: VISUAL, TEXT, WEB, or ALL."),
      notificationThreshold: z.number().min(0).max(100).optional().describe("Minimum percent change threshold to trigger alerts (0-100)."),
      xpath: z.string().trim().min(1).max(500).optional().describe("Optional CSS or XPath selector to restrict monitoring."),
      workspaceId: workspaceIdSchema.optional().describe("Optional Visualping workspace ID."),
    }).strict(),
  ),
  operation(
    "update_job",
    "Update Visualping monitor",
    "Update an existing Visualping monitor's description, active state, interval, mode, URL, or notification threshold.",
    "write",
    z.object({
      jobId: jobIdSchema.describe("Numeric Visualping job ID to update."),
      url: httpUrlSchema.optional().describe("Updated webpage URL to monitor."),
      description: z.string().trim().min(1).max(200).optional().describe("Updated monitor label."),
      interval: z.number().int().min(5).max(43_200).optional().describe("Updated check interval in minutes."),
      mode: monitorModeSchema.optional().describe("Updated comparison mode: VISUAL, TEXT, WEB, or ALL."),
      active: z.boolean().optional().describe("Pause (false) or resume (true) monitoring."),
      notificationThreshold: z.number().min(0).max(100).optional().describe("Updated percent change threshold (0-100)."),
    }).strict(),
  ),
  operation(
    "launch_job",
    "Run Visualping monitor check now",
    "Trigger an immediate on-demand check of an existing Visualping monitor (consumes 1 check from your monthly quota).",
    "write",
    z.object({
      jobId: jobIdSchema.describe("Numeric Visualping job ID to check now."),
    }).strict(),
  ),
];

export const VISUALPING_TOOLS = visualpingOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function visualpingRisk(name: string): "read" | "write" | "destructive" {
  return visualpingOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  VISUALPING_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, visualpingRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: visualpingRisk(tool.name),
    },
  ]),
);

export function isCurrentVisualpingCatalogEntry(entry: {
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

export function isVisualpingConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "visualping" &&
    connection.config.connectionMethodKey === VISUALPING_METHOD &&
    (connection.config.url === VISUALPING_API_URL || connection.config.url === `${VISUALPING_API_URL}/`)
  );
}
