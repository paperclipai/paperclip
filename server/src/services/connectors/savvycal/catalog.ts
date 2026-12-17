import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SAVVYCAL_API_URL = "https://api.savvycal.com";
export const SAVVYCAL_METHOD = "api-key";

const safeIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

const cursorSchema = z.string().trim().min(1).max(256);

const isoDatetimeSchema = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)) && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value), "Must be an ISO-8601 datetime.");

export interface SavvyCalOperation {
  name: string;
  description: string;
  risk: "read" | "write";
  schema: z.ZodTypeAny;
  inputSchema: Record<string, unknown>;
}

export const savvyCalOperations: SavvyCalOperation[] = [
  {
    name: "savvycal_get_me",
    description: "Get the authenticated SavvyCal user profile, plan, and timezone.",
    risk: "read",
    schema: z.object({}).strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "savvycal_list_links",
    description: "List SavvyCal scheduling links with optional cursor pagination.",
    risk: "read",
    schema: z
      .object({
        limit: z.number().int().min(1).max(100).optional(),
        after: cursorSchema.optional(),
        before: cursorSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max links per page (default 20)." },
        after: { type: "string", description: "Forward pagination cursor from metadata.after." },
        before: { type: "string", description: "Backward pagination cursor from metadata.before." },
      },
    },
  },
  {
    name: "savvycal_get_link",
    description: "Get details for a specific SavvyCal scheduling link by its link ID.",
    risk: "read",
    schema: z.object({ linkId: safeIdSchema }).strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["linkId"],
      properties: {
        linkId: { type: "string", description: "SavvyCal link ID (e.g. 'link_...')." },
      },
    },
  },
  {
    name: "savvycal_list_events",
    description: "List scheduled SavvyCal events with optional status filter and cursor pagination.",
    risk: "read",
    schema: z
      .object({
        limit: z.number().int().min(1).max(100).optional(),
        after: cursorSchema.optional(),
        before: cursorSchema.optional(),
        status: z.enum(["confirmed", "cancelled"]).optional(),
        scopeId: safeIdSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max events per page (default 20)." },
        after: { type: "string", description: "Forward pagination cursor." },
        before: { type: "string", description: "Backward pagination cursor." },
        status: { type: "string", enum: ["confirmed", "cancelled"], description: "Optional event status filter." },
        scopeId: { type: "string", description: "Optional scope ID filter." },
      },
    },
  },
  {
    name: "savvycal_create_event",
    description: "Schedule a new meeting event on a SavvyCal scheduling link.",
    risk: "write",
    schema: z
      .object({
        linkId: safeIdSchema,
        startAt: isoDatetimeSchema,
        duration: z.number().int().min(5).max(480),
        timeZone: z.string().trim().min(1).max(100),
        displayName: z.string().trim().min(1).max(200),
        email: z.string().trim().email().max(320),
        summary: z.string().trim().min(1).max(256).optional(),
        description: z.string().trim().min(1).max(2000).optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["linkId", "startAt", "duration", "timeZone", "displayName", "email"],
      properties: {
        linkId: { type: "string", description: "Target SavvyCal scheduling link ID." },
        startAt: { type: "string", description: "Event start timestamp in ISO-8601 format." },
        duration: { type: "integer", minimum: 5, maximum: 480, description: "Meeting duration in minutes." },
        timeZone: { type: "string", description: "IANA timezone identifier (e.g. 'America/Chicago')." },
        displayName: { type: "string", description: "Invitee display name." },
        email: { type: "string", format: "email", description: "Invitee email address." },
        summary: { type: "string", description: "Optional event summary/title." },
        description: { type: "string", description: "Optional event description/notes." },
      },
    },
  },
];

export const SAVVYCAL_TOOLS = savvyCalOperations.map((operation) => ({
  name: operation.name,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: operation.risk === "read",
    destructiveHint: false,
  },
}));

const riskByName = new Map(savvyCalOperations.map((operation) => [operation.name, operation.risk]));
const expectedByName = new Map(
  SAVVYCAL_TOOLS.map((tool) => {
    const risk = riskByName.get(tool.name) ?? "destructive";
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      },
    ];
  }),
);

export function savvyCalRisk(name: string): "read" | "write" | "destructive" {
  return riskByName.get(name) ?? "destructive";
}

export function isCurrentSavvyCalCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string;
  riskLevel: string;
}): boolean {
  const expected = expectedByName.get(entry.toolName);
  return Boolean(
    expected &&
      expected.versionHash === entry.versionHash &&
      expected.schemaHash === entry.schemaHash &&
      expected.riskLevel === entry.riskLevel,
  );
}

export function isSavvyCalConnection(connection: { transport: string; config?: unknown }): boolean {
  if (connection.transport !== "rest_api") return false;
  if (!connection.config || typeof connection.config !== "object" || Array.isArray(connection.config)) return false;
  const config = connection.config as Record<string, unknown>;
  if (config.sourceTemplateKey !== "savvycal" || config.connectionMethodKey !== SAVVYCAL_METHOD) return false;
  if (typeof config.url !== "string") return false;
  try {
    const parsed = new URL(config.url);
    return parsed.origin === SAVVYCAL_API_URL && (parsed.pathname === "/" || parsed.pathname === "");
  } catch {
    return false;
  }
}
