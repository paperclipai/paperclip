import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ONESIGNAL_API_URL = "https://api.onesignal.com";
export const ONESIGNAL_METHOD = "rest-api-key";
export const onesignalAppIdSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/);
const safeId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/);
const outcomeName = z.string().trim().regex(/^[A-Za-z0-9_.-]{1,128}$/).refine((v) => v !== "." && v !== "..", "Invalid outcome name");
const localizedTextMap = z
  .record(z.string().trim().min(1).max(32), z.string().trim().min(1).max(4000))
  .refine((m) => Object.keys(m).length > 0, "At least one localized entry is required");
const httpsUrl = z
  .string()
  .trim()
  .url()
  .refine((value) => {
    try {
      return new URL(value).protocol === "https:";
    } catch {
      return false;
    }
  }, "Must be an HTTPS URL");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `onesignal_${name}`, title, description, risk, schema };
}

export const onesignalOperations = [
  operation(
    "get_app",
    "Get OneSignal app",
    "Retrieve metadata and subscriber counts for the configured OneSignal app without exposing push certificates or signing keys.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_notifications",
    "List OneSignal notifications",
    "List notifications sent or scheduled for the configured OneSignal app with offset pagination and optional kind filtering.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(50).optional().describe("Maximum number of notifications to return (1-50, default 20)."),
      offset: z.number().int().min(0).max(100000).optional().describe("Zero-based pagination offset (default 0)."),
      kind: z.union([z.literal(0), z.literal(1), z.literal(3)]).optional().describe("Optional kind: 0 (Dashboard), 1 (API), or 3 (Automated)."),
    }).strict(),
  ),
  operation(
    "get_notification",
    "Get OneSignal notification",
    "Retrieve delivery stats, targeting segments, and status for a single OneSignal notification by ID.",
    "read",
    z.object({
      notificationId: safeId.describe("OneSignal notification UUID."),
    }).strict(),
  ),
  operation(
    "list_segments",
    "List OneSignal segments",
    "List audience segments configured in the OneSignal app with offset pagination.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(300).optional().describe("Maximum number of segments to return (1-300, default 50)."),
      offset: z.number().int().min(0).max(100000).optional().describe("Zero-based pagination offset (default 0)."),
    }).strict(),
  ),
  operation(
    "list_templates",
    "List OneSignal templates",
    "List message templates in the configured OneSignal app with optional channel filtering and offset pagination.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(50).optional().describe("Maximum number of templates to return (1-50, default 20)."),
      offset: z.number().int().min(0).max(100000).optional().describe("Zero-based pagination offset (default 0)."),
      channel: z.enum(["push", "email", "sms"]).optional().describe("Optional template channel filter."),
    }).strict(),
  ),
  operation(
    "get_outcomes",
    "Get OneSignal outcomes",
    "Query aggregated outcome metrics (such as os__click.count) for the configured OneSignal app.",
    "read",
    z.object({
      outcomeNames: z.array(outcomeName).min(1).max(20).describe("Outcome metric names to query."),
      outcomeTimeRange: z.enum(["1h", "1d", "1mo"]).optional().describe("Optional time range window."),
      outcomePlatforms: z.array(z.number().int().min(0).max(14)).max(15).optional().describe("Optional platform IDs."),
    }).strict(),
  ),
  operation(
    "create_notification",
    "Create OneSignal notification",
    "Create and send or schedule a OneSignal notification targeted to one or more audience segments.",
    "write",
    z.object({
      includedSegments: z.array(z.string().trim().min(1).max(200)).min(1).max(20).describe("Audience segment names to target."),
      contents: localizedTextMap.describe("Localized notification body map (e.g. {\"en\": \"Hello\"})."),
      headings: localizedTextMap.optional().describe("Optional localized notification title map."),
      targetChannel: z.enum(["push", "email", "sms"]).optional().describe("Optional delivery channel (default \"push\")."),
      name: z.string().trim().min(1).max(200).optional().describe("Optional internal message name."),
      url: httpsUrl.optional().describe("Optional HTTPS URL to open when clicked."),
      sendAfter: z.string().trim().min(1).max(100).optional().describe("Optional ISO-8601 timestamp to schedule delivery."),
    }).strict(),
  ),
  operation(
    "cancel_notification",
    "Cancel OneSignal notification",
    "Cancel a scheduled or in-progress OneSignal notification by ID.",
    "write",
    z.object({
      notificationId: safeId.describe("OneSignal notification UUID to cancel."),
    }).strict(),
  ),
];

export const ONESIGNAL_TOOLS = onesignalOperations.map(({ name, title, description, risk, schema }) => ({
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

export function onesignalRisk(name: string): "read" | "write" | "destructive" {
  return onesignalOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  ONESIGNAL_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, onesignalRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: onesignalRisk(tool.name),
    },
  ]),
);

export function isCurrentOneSignalCatalogEntry(entry: {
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

export function isOneSignalConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "onesignal" &&
    connection.config.connectionMethodKey === ONESIGNAL_METHOD &&
    (connection.config.url === undefined ||
      connection.config.url === ONESIGNAL_API_URL ||
      connection.config.url === `${ONESIGNAL_API_URL}/`)
  );
}
