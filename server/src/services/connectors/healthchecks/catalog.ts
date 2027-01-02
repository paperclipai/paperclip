import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HEALTHCHECKS_API_URL = "https://healthchecks.io/api/v3";
export const HEALTHCHECKS_METHOD = "rest-api-key";

const safeSegment = z.string().trim().regex(/^[A-Za-z0-9_-]{1,100}$/, "Identifier must be a single safe path segment.");
const nonEmptyText = z.string().trim().min(1).max(200);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `healthchecks_${key}`, title, description, risk, schema };
}

export const healthchecksOperations = [
  operation(
    "list_checks",
    "List Healthchecks monitors",
    "List cron job and heartbeat checks in the Healthchecks.io project, optionally filtered by tag or slug.",
    "read",
    z.object({
      tag: z.array(nonEmptyText).min(1).max(20).optional().describe("Optional tag names to filter checks."),
      slug: safeSegment.optional().describe("Optional check slug filter."),
    }).strict(),
  ),
  operation(
    "get_check",
    "Get Healthchecks monitor",
    "Retrieve full configuration and current status for a single Healthchecks.io check by UUID.",
    "read",
    z.object({
      uuid: safeSegment.describe("Healthchecks.io check UUID."),
    }).strict(),
  ),
  operation(
    "list_check_pings",
    "List Healthchecks check pings",
    "List recent ping history (timestamps, methods, types) for a specific Healthchecks.io check.",
    "read",
    z.object({
      uuid: safeSegment.describe("Healthchecks.io check UUID."),
    }).strict(),
  ),
  operation(
    "list_check_flips",
    "List Healthchecks status flips",
    "List up/down status transition events for a specific Healthchecks.io check.",
    "read",
    z.object({
      uuid: safeSegment.describe("Healthchecks.io check UUID."),
      seconds: z.number().int().min(1).max(31_536_000).optional().describe("Optional lookback window in seconds."),
      start: z.number().int().min(0).optional().describe("Optional Unix timestamp start filter."),
      end: z.number().int().min(0).optional().describe("Optional Unix timestamp end filter."),
    }).strict(),
  ),
  operation(
    "list_channels",
    "List Healthchecks notification channels",
    "List configured alert integrations (email, Slack, PagerDuty, webhooks) in the Healthchecks.io project.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_badges",
    "List Healthchecks status badges",
    "List status badge URLs (SVG, JSON, Shields.io) for all tags in the Healthchecks.io project.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_check",
    "Create Healthchecks monitor",
    "Create a new cron job or heartbeat monitor in the Healthchecks.io project.",
    "write",
    z.object({
      name: nonEmptyText.describe("Display name for the check."),
      slug: safeSegment.optional().describe("Optional URL-safe slug."),
      tags: z.string().trim().max(500).optional().describe("Space-separated tag labels."),
      desc: z.string().trim().max(1000).optional().describe("Optional check description."),
      timeout: z.number().int().min(60).max(31_536_000).optional().describe("Expected period between pings in seconds."),
      grace: z.number().int().min(60).max(31_536_000).optional().describe("Grace period in seconds before alerting."),
      schedule: z.string().trim().min(1).max(200).optional().describe("Optional cron expression schedule."),
      tz: z.string().trim().min(1).max(80).optional().describe("Optional IANA timezone for cron schedule (e.g. UTC)."),
      channels: z.string().trim().max(500).optional().describe("Comma-separated channel UUIDs or '*' for all channels."),
    }).strict(),
  ),
  operation(
    "pause_check",
    "Pause Healthchecks monitor",
    "Pause monitoring and alerting for a Healthchecks.io check by UUID.",
    "write",
    z.object({
      uuid: safeSegment.describe("Healthchecks.io check UUID."),
    }).strict(),
  ),
  operation(
    "resume_check",
    "Resume Healthchecks monitor",
    "Resume monitoring for a paused Healthchecks.io check by UUID.",
    "write",
    z.object({
      uuid: safeSegment.describe("Healthchecks.io check UUID."),
    }).strict(),
  ),
];

export const HEALTHCHECKS_TOOLS = healthchecksOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function healthchecksRisk(name: string): "read" | "write" | "destructive" {
  return healthchecksOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(HEALTHCHECKS_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, healthchecksRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: healthchecksRisk(tool.name),
}]));

export function isCurrentHealthchecksCatalogEntry(entry: {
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

export function isHealthchecksConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "healthchecks"
    && connection.config.connectionMethodKey === HEALTHCHECKS_METHOD
    && (connection.config.url === HEALTHCHECKS_API_URL || connection.config.url === `${HEALTHCHECKS_API_URL}/`);
}
