import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CHECKLY_API_URL = "https://api.checklyhq.com/v1";
export const CHECKLY_METHOD = "rest-api-key";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const LOCATION_RE = /^[a-z]{2}-[a-z]+-\d+$/;

export const checklyAccountIdSchema = z
  .string()
  .trim()
  .regex(UUID_RE, "Checkly Account ID must be a valid UUID");

const checkIdSchema = z
  .string()
  .trim()
  .regex(UUID_RE, "Checkly checkId must be a valid UUID");

const httpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .regex(HTTP_URL_RE, "URL must start with http:// or https://");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `checkly_${name}`, title, description, risk, schema };
}

export const checklyOperations = [
  operation(
    "list_checks",
    "List Checkly checks",
    "List synthetic API, browser, and multistep checks in the connected Checkly account with optional pagination.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum checks per page (1-100)."),
      page: z.number().int().min(1).max(10_000).optional().describe("One-based page number."),
    }).strict(),
  ),
  operation(
    "get_check",
    "Get Checkly check details",
    "Retrieve full configuration, schedule, locations, tags, and alert settings for a specific Checkly check by UUID.",
    "read",
    z.object({
      checkId: checkIdSchema.describe("UUID of the Checkly check."),
    }).strict(),
  ),
  operation(
    "list_check_results",
    "List Checkly check results",
    "Retrieve recent run results and response timings for a specific Checkly check by UUID.",
    "read",
    z.object({
      checkId: checkIdSchema.describe("UUID of the Checkly check."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum results to return (1-100)."),
      page: z.number().int().min(1).max(10_000).optional().describe("One-based page number."),
      hasFailures: z.boolean().optional().describe("Filter to only failed runs (true) or passing runs (false)."),
    }).strict(),
  ),
  operation(
    "list_check_groups",
    "List Checkly check groups",
    "List check groups configured in the connected Checkly account.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum groups per page (1-100)."),
      page: z.number().int().min(1).max(10_000).optional().describe("One-based page number."),
    }).strict(),
  ),
  operation(
    "list_alert_channels",
    "List Checkly alert channels",
    "List alert channels (email, Slack, webhook, PagerDuty, etc.) configured in the connected Checkly account.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum alert channels per page (1-100)."),
      page: z.number().int().min(1).max(10_000).optional().describe("One-based page number."),
    }).strict(),
  ),
  operation(
    "list_dashboards",
    "List Checkly status dashboards",
    "List public or private status dashboards configured in the connected Checkly account.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum dashboards per page (1-100)."),
      page: z.number().int().min(1).max(10_000).optional().describe("One-based page number."),
    }).strict(),
  ),
  operation(
    "create_api_check",
    "Create Checkly API check",
    "Create a new Checkly synthetic API check for a target HTTP/HTTPS URL, method, frequency, and region locations.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(200).describe("Human-readable name for the API check."),
      url: httpUrlSchema.describe("Target HTTP or HTTPS URL to monitor."),
      method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]).default("GET").describe("HTTP method (default GET)."),
      frequency: z.number().int().min(1).max(1440).optional().describe("Check interval in minutes (e.g. 1, 5, 10, 60, 1440)."),
      locations: z.array(z.string().trim().regex(LOCATION_RE, "Invalid Checkly region code")).min(1).max(20).optional().describe("AWS region codes (e.g. ['us-east-1', 'eu-west-1'])."),
      activated: z.boolean().optional().describe("Whether the check starts active (default true)."),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Optional tags for organizing checks."),
    }).strict(),
  ),
  operation(
    "update_check",
    "Update Checkly check",
    "Update an existing Checkly check's name, activated state, muted state, frequency, or tags.",
    "write",
    z.object({
      checkId: checkIdSchema.describe("UUID of the Checkly check to update."),
      name: z.string().trim().min(1).max(200).optional().describe("Updated check name."),
      activated: z.boolean().optional().describe("Pause (false) or activate (true) the check."),
      muted: z.boolean().optional().describe("Mute (true) or unmute (false) alerts."),
      frequency: z.number().int().min(1).max(1440).optional().describe("Updated check interval in minutes."),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Updated tags list."),
    }).strict(),
  ),
];

export const CHECKLY_TOOLS = checklyOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function checklyRisk(name: string): "read" | "write" | "destructive" {
  return checklyOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  CHECKLY_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, checklyRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: checklyRisk(tool.name),
    },
  ]),
);

export function isCurrentChecklyCatalogEntry(entry: {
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

export function isChecklyConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "checkly" &&
    connection.config.connectionMethodKey === CHECKLY_METHOD &&
    (connection.config.url === CHECKLY_API_URL || connection.config.url === `${CHECKLY_API_URL}/`)
  );
}
