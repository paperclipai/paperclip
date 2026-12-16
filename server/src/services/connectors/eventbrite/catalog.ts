import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const EVENTBRITE_API_URL = "https://www.eventbriteapi.com/v3";
export const EVENTBRITE_METHOD = "rest-api-key";

export const eventbriteNumericId = z
  .string()
  .min(1)
  .max(32)
  .regex(/^[0-9]+$/, "Identifier must be a numeric Eventbrite ID.");

const numericId = eventbriteNumericId;

const currencyCode = z
  .string()
  .length(3)
  .regex(/^[A-Z]{3}$/, "Currency must be a 3-letter uppercase ISO-4217 code (e.g. USD).");

export function parseEventbriteUtcTimestamp(raw: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z$/.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  return ms;
}

const isoUtcTimestamp = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/, "Must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:MM:SSZ).")
  .refine((v) => parseEventbriteUtcTimestamp(v) !== null, "Must be a valid calendar date and UTC time.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `eventbrite_${name}`, title, description, risk, schema };
}

export const eventbriteOperations = [
  operation(
    "get_current_user",
    "Get Eventbrite current user",
    "Return profile and primary email metadata for the authenticated Eventbrite user.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_organizations",
    "List Eventbrite organizations",
    "List Eventbrite organizations accessible to the authenticated user.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_events",
    "List Eventbrite events",
    "List events belonging to an Eventbrite organization, optionally filtered by status.",
    "read",
    z
      .object({
        organizationId: numericId.describe("Numeric Eventbrite organization ID."),
        status: z
          .enum(["draft", "live", "started", "ended", "completed", "canceled", "all"])
          .optional()
          .describe("Optional event status filter."),
        pageSize: z.number().int().min(1).max(50).optional().describe("Maximum events per page (1-50)."),
        continuation: z.string().min(1).max(512).optional().describe("Pagination continuation token."),
      })
      .strict(),
  ),
  operation(
    "get_event",
    "Get Eventbrite event",
    "Return details for a single Eventbrite event by event ID.",
    "read",
    z
      .object({
        eventId: numericId.describe("Numeric Eventbrite event ID."),
      })
      .strict(),
  ),
  operation(
    "list_event_orders",
    "List Eventbrite event orders",
    "List ticket orders for an Eventbrite event.",
    "read",
    z
      .object({
        eventId: numericId.describe("Numeric Eventbrite event ID."),
        status: z.enum(["active", "inactive", "both"]).optional().describe("Optional order status filter."),
        continuation: z.string().min(1).max(512).optional().describe("Pagination continuation token."),
      })
      .strict(),
  ),
  operation(
    "list_event_attendees",
    "List Eventbrite event attendees",
    "List registered attendees for an Eventbrite event.",
    "read",
    z
      .object({
        eventId: numericId.describe("Numeric Eventbrite event ID."),
        status: z.enum(["attending", "not_attending", "unpaid"]).optional().describe("Optional attendee status filter."),
        continuation: z.string().min(1).max(512).optional().describe("Pagination continuation token."),
      })
      .strict(),
  ),
  operation(
    "list_venues",
    "List Eventbrite venues",
    "List venues configured for an Eventbrite organization.",
    "read",
    z
      .object({
        organizationId: numericId.describe("Numeric Eventbrite organization ID."),
        continuation: z.string().min(1).max(512).optional().describe("Pagination continuation token."),
      })
      .strict(),
  ),
  operation(
    "create_event",
    "Create Eventbrite draft event",
    "Create a new draft event inside an Eventbrite organization.",
    "write",
    z
      .object({
        organizationId: numericId.describe("Numeric Eventbrite organization ID."),
        name: z.string().min(1).max(256).describe("Event title."),
        startUtc: isoUtcTimestamp.describe("Event start time in UTC (YYYY-MM-DDTHH:MM:SSZ)."),
        endUtc: isoUtcTimestamp.describe("Event end time in UTC (YYYY-MM-DDTHH:MM:SSZ)."),
        timezone: z.string().min(1).max(64).describe("IANA timezone (e.g. 'America/Los_Angeles', 'UTC')."),
        currency: currencyCode.describe("3-letter uppercase ISO-4217 currency code (e.g. 'USD')."),
        onlineEvent: z.boolean().optional().describe("Whether the event is online-only (default false)."),
        listed: z.boolean().optional().describe("Whether the event is publicly listed (default false)."),
        summary: z.string().max(140).optional().describe("Optional short event summary (max 140 chars)."),
      })
      .strict(),
  ),
  operation(
    "publish_event",
    "Publish Eventbrite event",
    "Publish an existing draft Eventbrite event so attendees can view and register.",
    "write",
    z
      .object({
        eventId: numericId.describe("Numeric Eventbrite event ID."),
      })
      .strict(),
  ),
] as const;

export const EVENTBRITE_TOOLS = eventbriteOperations.map(
  ({ name, title, description, risk, schema }) => ({
    name,
    title,
    description,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    annotations: {
      readOnlyHint: risk === "read",
      destructiveHint: risk === "destructive",
      idempotentHint: risk === "read",
      openWorldHint: true,
    },
  }),
);

export const EVENTBRITE_TOOL_BY_NAME = new Map<
  string,
  (typeof eventbriteOperations)[number]
>(eventbriteOperations.map((op) => [op.name, op]));

export function eventbriteRisk(name: string): "read" | "write" | "destructive" {
  return EVENTBRITE_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  EVENTBRITE_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, eventbriteRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: eventbriteRisk(tool.name),
    },
  ]),
);

export function isCurrentEventbriteCatalogEntry(entry: {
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

export function isEventbriteConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "eventbrite" &&
    connection.config.connectionMethodKey === EVENTBRITE_METHOD &&
    (connection.config.url === EVENTBRITE_API_URL ||
      connection.config.url === `${EVENTBRITE_API_URL}/`)
  );
}
