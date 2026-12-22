import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NTFY_API_URL = "https://ntfy.sh";
export const NTFY_METHOD = "public-rest";

const topicSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/);
const sinceSchema = z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/);
const priorityFilterSchema = z
  .string()
  .trim()
  .regex(/^(?:[1-5]|min|low|default|high|urgent|max)(?:,(?:[1-5]|min|low|default|high|urgent|max))*$/i);
const httpUrlSchema = z
  .string()
  .trim()
  .max(2048)
  .refine((value) => {
    try {
      const parsed = new URL(value);
      return parsed.protocol === "https:" || parsed.protocol === "http:";
    } catch {
      return false;
    }
  });

export interface NtfyOperation {
  name: string;
  description: string;
  risk: "read" | "write";
  schema: z.ZodTypeAny;
  inputSchema: Record<string, unknown>;
}

export const ntfyOperations: NtfyOperation[] = [
  {
    name: "ntfy_check_health",
    description: "Check whether the ntfy.sh push notification service is healthy and active.",
    risk: "read",
    schema: z.object({}).strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "ntfy_poll_messages",
    description: "Poll cached notifications from an ntfy topic without streaming, with optional since, filter, and offset pagination.",
    risk: "read",
    schema: z
      .object({
        topic: topicSchema,
        since: sinceSchema.optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
        title: z.string().trim().min(1).max(200).optional(),
        tags: z.string().trim().min(1).max(200).optional(),
        priority: priorityFilterSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["topic"],
      properties: {
        topic: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "ntfy topic name." },
        since: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "Cached window ('all', duration like '1h', timestamp, or message ID)." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max messages to return (default 20)." },
        offset: { type: "integer", minimum: 0, description: "Zero-based pagination offset (default 0)." },
        title: { type: "string", minLength: 1, maxLength: 200, description: "Optional exact title filter." },
        tags: { type: "string", minLength: 1, maxLength: 200, description: "Optional comma-separated tag filter." },
        priority: { type: "string", description: "Optional comma-separated priority filter (1-5 or min/low/default/high/urgent/max)." },
      },
    },
  },
  {
    name: "ntfy_publish_message",
    description: "Publish a push notification message to an ntfy topic with optional title, priority, tags, click URL, delay, or Markdown formatting.",
    risk: "write",
    schema: z
      .object({
        topic: topicSchema,
        message: z.string().trim().min(1).max(4096),
        title: z.string().trim().min(1).max(256).optional(),
        priority: z.number().int().min(1).max(5).optional(),
        tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
        click: httpUrlSchema.optional(),
        delay: z.string().trim().min(1).max(64).optional(),
        markdown: z.boolean().optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["topic", "message"],
      properties: {
        topic: { type: "string", pattern: "^[A-Za-z0-9_-]{1,64}$", description: "Target ntfy topic name." },
        message: { type: "string", minLength: 1, maxLength: 4096, description: "Notification body text." },
        title: { type: "string", minLength: 1, maxLength: 256, description: "Optional notification title." },
        priority: { type: "integer", minimum: 1, maximum: 5, description: "Message priority from 1 (min) to 5 (max/urgent)." },
        tags: { type: "array", maxItems: 20, items: { type: "string", minLength: 1, maxLength: 64 }, description: "Optional emoji/text tags." },
        click: { type: "string", format: "uri", maxLength: 2048, description: "Optional http/https URL opened when notification is clicked." },
        delay: { type: "string", minLength: 1, maxLength: 64, description: "Optional scheduled delivery delay (e.g. '30m', 'tomorrow, 9am')." },
        markdown: { type: "boolean", description: "Render message body as Markdown." },
      },
    },
  },
];

export const NTFY_TOOLS = ntfyOperations.map((operation) => ({
  name: operation.name,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: operation.risk === "read",
    destructiveHint: false,
  },
}));

const riskByName = new Map(ntfyOperations.map((operation) => [operation.name, operation.risk]));
const expectedByName = new Map(
  NTFY_TOOLS.map((tool) => {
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

export function ntfyRisk(name: string): "read" | "write" | "destructive" {
  return riskByName.get(name) ?? "destructive";
}

export function isCurrentNtfyCatalogEntry(entry: {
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

export function isNtfyConnection(connection: { transport: string; config?: unknown }): boolean {
  if (connection.transport !== "rest_api") return false;
  if (!connection.config || typeof connection.config !== "object" || Array.isArray(connection.config)) return false;
  const config = connection.config as Record<string, unknown>;
  if (config.sourceTemplateKey !== "ntfy" || config.connectionMethodKey !== NTFY_METHOD) return false;
  if (typeof config.url !== "string") return false;
  try {
    const parsed = new URL(config.url);
    return parsed.origin === NTFY_API_URL && (parsed.pathname === "/" || parsed.pathname === "");
  } catch {
    return false;
  }
}
