import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const INNGEST_API_URL = "https://api.inngest.com/v1";
export const INNGEST_METHOD = "rest-api-key";

export const inngestSafeId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Identifier must contain only letters, digits, hyphens, or underscores.");

export function parseInngestUtcTimestamp(raw: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const ms = m[7] ? Number(m[7].padEnd(3, "0")) : 0;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second
  ) {
    return null;
  }
  return date.getTime();
}

const utcTimestamp = z
  .string()
  .min(20)
  .max(24)
  .refine((value) => parseInngestUtcTimestamp(value) !== null, {
    message: "Timestamp must be a valid calendar UTC ISO-8601 string (e.g. '2026-12-13T07:00:00Z').",
  });

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `inngest_${name}`, title, description, risk, schema };
}

export const inngestOperations = [
  operation(
    "list_events",
    "List Inngest events",
    "List events received in the Inngest environment with optional name, time window, cursor, and limit filters.",
    "read",
    z
      .object({
        name: z.string().min(1).max(200).optional().describe("Optional exact event name filter (e.g. 'app/user.created')."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum events to return (1-100)."),
        cursor: z.string().min(1).max(256).optional().describe("Optional pagination cursor."),
        receivedAfter: utcTimestamp.optional().describe("Return events received after this UTC ISO-8601 timestamp."),
        receivedBefore: utcTimestamp.optional().describe("Return events received before this UTC ISO-8601 timestamp."),
      })
      .strict(),
  ),
  operation(
    "get_event",
    "Get Inngest event",
    "Fetch details and payload metadata for a specific Inngest event by ID.",
    "read",
    z
      .object({
        eventId: inngestSafeId.describe("Inngest event ID (e.g. '01M9Q3KRTERJZNJ7M63KRHGS3K')."),
      })
      .strict(),
  ),
  operation(
    "list_event_runs",
    "List runs for Inngest event",
    "List function runs triggered by a specific Inngest event ID.",
    "read",
    z
      .object({
        eventId: inngestSafeId.describe("Inngest event ID whose triggered runs to list."),
      })
      .strict(),
  ),
  operation(
    "get_run",
    "Get Inngest function run",
    "Fetch status, timestamps, and output metadata for a specific Inngest function run ID.",
    "read",
    z
      .object({
        runId: inngestSafeId.describe("Inngest function run ID."),
      })
      .strict(),
  ),
  operation(
    "list_cancellations",
    "List Inngest cancellations",
    "List active and historical bulk cancellations configured in the Inngest environment.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_cancellation",
    "Create Inngest bulk cancellation",
    "Cancel queued or running function runs matching an app, function ID, UTC start window, and optional CEL expression.",
    "destructive",
    z
      .object({
        appId: z.string().min(1).max(200).describe("Inngest application ID (slug)."),
        functionId: z.string().min(1).max(200).describe("Inngest function ID (slug)."),
        startedAfter: utcTimestamp.describe("UTC ISO-8601 start of the cancellation window."),
        startedBefore: utcTimestamp.describe("UTC ISO-8601 end of the cancellation window (must be after startedAfter)."),
        ifExpression: z.string().min(1).max(1000).optional().describe("Optional CEL expression to match specific event data."),
      })
      .strict(),
  ),
  operation(
    "cancel_run",
    "Cancel Inngest function run",
    "Cancel a specific running or queued Inngest function run by ID.",
    "destructive",
    z
      .object({
        runId: inngestSafeId.describe("Inngest function run ID to cancel."),
      })
      .strict(),
  ),
  operation(
    "delete_cancellation",
    "Delete Inngest cancellation",
    "Delete a bulk cancellation record by ID.",
    "destructive",
    z
      .object({
        cancellationId: inngestSafeId.describe("Inngest cancellation ID to delete."),
      })
      .strict(),
  ),
] as const;

export const INNGEST_TOOLS = inngestOperations.map(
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

export const INNGEST_TOOL_BY_NAME = new Map<
  string,
  (typeof inngestOperations)[number]
>(inngestOperations.map((op) => [op.name, op]));

export function inngestRisk(name: string): "read" | "write" | "destructive" {
  return INNGEST_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  INNGEST_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, inngestRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: inngestRisk(tool.name),
    },
  ]),
);

export function isCurrentInngestCatalogEntry(entry: {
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

export function isInngestConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "inngest" &&
    connection.config.connectionMethodKey === INNGEST_METHOD &&
    (connection.config.url === INNGEST_API_URL ||
      connection.config.url === `${INNGEST_API_URL}/`)
  );
}
