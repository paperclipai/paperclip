import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BETTER_STACK_API_URL = "https://uptime.betterstack.com/api/v2";
export const BETTER_STACK_METHOD = "rest-api-key";

const NUMERIC_ID_RE = /^[0-9]{1,25}$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(Z|([+-])(\d{2}):(\d{2})))?$/;

function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return false;
  }
  if (match[4] !== undefined) {
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (hour > 23 || minute > 59 || second > 59) return false;
    if (match[9] !== undefined) {
      const tzHour = Number(match[9]);
      const tzMinute = Number(match[10]);
      if (tzHour > 23 || tzMinute > 59) return false;
    }
  }
  return true;
}

const monitorIdSchema = z.string().trim().regex(
  NUMERIC_ID_RE,
  "Monitor ID must be a numeric Better Stack monitor ID (e.g. '5412093').",
);

const incidentIdSchema = z.string().trim().regex(
  NUMERIC_ID_RE,
  "Incident ID must be a numeric Better Stack incident ID.",
);

const isoDateSchema = z.string().trim().refine(
  isValidIsoDate,
  "Date must be a valid calendar YYYY-MM-DD or ISO-8601 timestamp.",
);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `better_stack_${name}`, title, description, risk, schema };
}

export const betterStackOperations = [
  operation(
    "list_monitors",
    "List Better Stack monitors",
    "List Better Stack Uptime monitors with optional URL, name, and pagination filters.",
    "read",
    z.object({
      url: z.string().trim().min(1).max(500).optional().describe("Optional URL substring filter."),
      pronounceableName: z.string().trim().min(1).max(200).optional().describe("Optional monitor name filter."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(250).optional().describe("Items per page (1-250, default 50)."),
    }).strict(),
  ),
  operation(
    "get_monitor",
    "Get Better Stack monitor",
    "Fetch full configuration and current status for a Better Stack monitor by numeric monitorId.",
    "read",
    z.object({
      monitorId: monitorIdSchema.describe("Numeric Better Stack monitor ID."),
    }).strict(),
  ),
  operation(
    "get_monitor_sla",
    "Get Better Stack monitor SLA",
    "Fetch availability percentage, downtime duration, and incident counts for a Better Stack monitor.",
    "read",
    z.object({
      monitorId: monitorIdSchema.describe("Numeric Better Stack monitor ID."),
      from: isoDateSchema.optional().describe("Optional start date (YYYY-MM-DD or ISO-8601)."),
      to: isoDateSchema.optional().describe("Optional end date (YYYY-MM-DD or ISO-8601)."),
    }).strict(),
  ),
  operation(
    "list_incidents",
    "List Better Stack incidents",
    "List Better Stack Uptime incidents with optional date range, acknowledged/resolved status, and pagination filters.",
    "read",
    z.object({
      from: isoDateSchema.optional().describe("Optional start date (YYYY-MM-DD or ISO-8601)."),
      to: isoDateSchema.optional().describe("Optional end date (YYYY-MM-DD or ISO-8601)."),
      acknowledged: z.boolean().optional().describe("Optional filter by acknowledged status."),
      resolved: z.boolean().optional().describe("Optional filter by resolved status."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(250).optional().describe("Items per page (1-250, default 50)."),
    }).strict(),
  ),
  operation(
    "get_incident",
    "Get Better Stack incident",
    "Fetch full details, cause, timeline timestamps, and status for a Better Stack incident by numeric incidentId.",
    "read",
    z.object({
      incidentId: incidentIdSchema.describe("Numeric Better Stack incident ID."),
    }).strict(),
  ),
  operation(
    "list_status_pages",
    "List Better Stack status pages",
    "List public or private Better Stack status pages configured for the team.",
    "read",
    z.object({
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(250).optional().describe("Items per page (1-250, default 50)."),
    }).strict(),
  ),
  operation(
    "acknowledge_incident",
    "Acknowledge Better Stack incident",
    "Acknowledge an active Better Stack Uptime incident by numeric incidentId.",
    "write",
    z.object({
      incidentId: incidentIdSchema.describe("Numeric Better Stack incident ID to acknowledge."),
      acknowledgedBy: z.string().trim().min(1).max(200).optional().describe("Optional email or name of the person acknowledging the incident."),
    }).strict(),
  ),
  operation(
    "resolve_incident",
    "Resolve Better Stack incident",
    "Mark an active Better Stack Uptime incident as resolved by numeric incidentId.",
    "write",
    z.object({
      incidentId: incidentIdSchema.describe("Numeric Better Stack incident ID to resolve."),
      resolvedBy: z.string().trim().min(1).max(200).optional().describe("Optional email or name of the person resolving the incident."),
    }).strict(),
  ),
];

export const BETTER_STACK_TOOLS = betterStackOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function betterStackRisk(name: string): "read" | "write" | "destructive" {
  return betterStackOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(BETTER_STACK_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, betterStackRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: betterStackRisk(tool.name),
}]));

export function isCurrentBetterStackCatalogEntry(entry: {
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

export function isBetterStackConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "better-stack"
    && methodKey === BETTER_STACK_METHOD
    && (url === BETTER_STACK_API_URL || url === `${BETTER_STACK_API_URL}/`);
}
