import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const UPTIMEROBOT_API_URL = "https://api.uptimerobot.com/v2";
export const UPTIMEROBOT_METHOD = "rest-api-key";

const monitorIdSchema = z.number().int().positive("Monitor ID must be a positive integer.");

const httpUrlSchema = z
  .string()
  .trim()
  .url("Expected a valid URL.")
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http:// or https://.");

const pagination = {
  limit: z.number().int().min(1).max(50).optional().describe("Maximum items to return (1-50, default: 50)."),
  offset: z.number().int().min(0).optional().describe("Pagination offset (default: 0)."),
};

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `uptimerobot_${name}`, title, description, risk, schema };
}

export const uptimerobotOperations = [
  operation(
    "get_account_details",
    "Get UptimeRobot account details",
    "Return authenticated UptimeRobot account details, monitor limits, and up/down/paused monitor counts.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_monitors",
    "List UptimeRobot monitors",
    "List UptimeRobot monitors with optional ID, search, status, or type filters and pagination.",
    "read",
    z
      .object({
        monitorIds: z
          .array(monitorIdSchema)
          .min(1)
          .max(50)
          .optional()
          .describe("Optional list of specific monitor IDs to fetch."),
        search: z.string().trim().min(1).max(200).optional().describe("Optional keyword search across friendly_name and url."),
        statuses: z
          .array(z.union([z.literal(0), z.literal(1), z.literal(2), z.literal(8), z.literal(9)]))
          .min(1)
          .max(5)
          .optional()
          .describe("Status filters: 0=paused, 1=not checked, 2=up, 8=seems down, 9=down."),
        types: z
          .array(z.union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)]))
          .min(1)
          .max(5)
          .optional()
          .describe("Monitor types: 1=HTTP(s), 2=Keyword, 3=Ping, 4=Port, 5=Heartbeat."),
        logs: z.boolean().optional().describe("Include recent monitor status logs when true."),
        ...pagination,
      })
      .strict(),
  ),
  operation(
    "list_alert_contacts",
    "List UptimeRobot alert contacts",
    "List configured alert contacts (email, webhook, Slack, etc.) in the UptimeRobot account.",
    "read",
    z.object({ ...pagination }).strict(),
  ),
  operation(
    "list_status_pages",
    "List UptimeRobot status pages",
    "List public status pages (PSPs) configured in the UptimeRobot account.",
    "read",
    z.object({ ...pagination }).strict(),
  ),
  operation(
    "create_monitor",
    "Create UptimeRobot monitor",
    "Create a new UptimeRobot monitor (HTTP/HTTPS, Keyword, Ping, Port, or Heartbeat).",
    "write",
    z
      .object({
        friendlyName: z.string().trim().min(1).max(255).describe("Display name for the monitor."),
        url: httpUrlSchema.describe("Target URL (http:// or https://) to monitor."),
        type: z
          .union([z.literal(1), z.literal(2), z.literal(3), z.literal(4), z.literal(5)])
          .default(1)
          .describe("Monitor type: 1=HTTP(s) (default), 2=Keyword, 3=Ping, 4=Port, 5=Heartbeat."),
        interval: z.number().int().min(60).max(86400).optional().describe("Check interval in seconds (default: 300)."),
        timeout: z.number().int().min(1).max(60).optional().describe("Request timeout in seconds (1-60)."),
      })
      .strict(),
  ),
  operation(
    "edit_monitor",
    "Edit UptimeRobot monitor",
    "Update an existing UptimeRobot monitor's name, URL, pause/resume status (0=paused, 1=active), interval, or timeout.",
    "write",
    z
      .object({
        id: monitorIdSchema.describe("Numeric UptimeRobot monitor ID."),
        friendlyName: z.string().trim().min(1).max(255).optional().describe("Updated display name."),
        url: httpUrlSchema.optional().describe("Updated target URL."),
        status: z.union([z.literal(0), z.literal(1)]).optional().describe("Set 0 to pause or 1 to resume the monitor."),
        interval: z.number().int().min(60).max(86400).optional().describe("Updated check interval in seconds."),
        timeout: z.number().int().min(1).max(60).optional().describe("Updated timeout in seconds (1-60)."),
      })
      .strict()
      .refine(
        (v) =>
          v.friendlyName !== undefined ||
          v.url !== undefined ||
          v.status !== undefined ||
          v.interval !== undefined ||
          v.timeout !== undefined,
        { message: "Provide at least one field to update." },
      ),
  ),
  operation(
    "delete_monitor",
    "Delete UptimeRobot monitor",
    "Permanently delete an UptimeRobot monitor by numeric ID.",
    "destructive",
    z
      .object({
        id: monitorIdSchema.describe("Numeric UptimeRobot monitor ID to delete."),
      })
      .strict(),
  ),
] as const;

export const UPTIMEROBOT_TOOLS = uptimerobotOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read" || op.name === "uptimerobot_edit_monitor",
    openWorldHint: true,
  },
}));

const UPTIMEROBOT_RISKS = new Map(uptimerobotOperations.map((op) => [op.name, op.risk]));

export function uptimerobotRisk(name: string): "read" | "write" | "destructive" {
  return UPTIMEROBOT_RISKS.get(name) ?? "write";
}

const UPTIMEROBOT_HASHES = new Map(
  UPTIMEROBOT_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, uptimerobotRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentUptimerobotCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = UPTIMEROBOT_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === uptimerobotRisk(entry.toolName),
  );
}
