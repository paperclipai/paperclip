import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PUSHER_DEFAULT_URL = "https://api.pusher.com";
export const PUSHER_METHOD = "api-key";

export type PusherToolName =
  | "pusher_list_channels"
  | "pusher_get_channel"
  | "pusher_get_channel_users"
  | "pusher_trigger_event"
  | "pusher_trigger_batch";

export interface PusherToolDescriptor {
  name: PusherToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export const PUSHER_TOOLS: PusherToolDescriptor[] = [
  {
    name: "pusher_list_channels",
    title: "List occupied Pusher channels",
    description: "List currently occupied Pusher channels with optional prefix filter and occupancy attributes.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        filter_by_prefix: {
          type: "string",
          maxLength: 200,
          description: "Optional channel name prefix filter (for example: presence- or private-).",
        },
        info: {
          type: "array",
          items: { type: "string", enum: ["user_count", "subscription_count"] },
          minItems: 1,
          maxItems: 2,
          description: "Optional attributes to include per channel (user_count requires presence- prefix).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "pusher_get_channel",
    title: "Get Pusher channel info",
    description: "Inspect a single Pusher channel's occupancy and optional user/subscription counts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channel_name"],
      properties: {
        channel_name: {
          type: "string",
          maxLength: 200,
          description: "Pusher channel name.",
        },
        info: {
          type: "array",
          items: { type: "string", enum: ["user_count", "subscription_count"] },
          minItems: 1,
          maxItems: 2,
          description: "Optional attributes to include (user_count for presence channels, subscription_count if enabled).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "pusher_get_channel_users",
    title: "List Pusher presence channel users",
    description: "List user IDs currently subscribed to a presence- Pusher channel.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channel_name"],
      properties: {
        channel_name: {
          type: "string",
          maxLength: 200,
          description: "Presence channel name (must start with presence-).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "pusher_trigger_event",
    title: "Trigger Pusher event",
    description: "Broadcast a realtime event to 1 to 10 Pusher channels.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["channels", "name", "data"],
      properties: {
        channels: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: { type: "string", maxLength: 200 },
          description: "List of 1 to 10 target Pusher channel names.",
        },
        name: {
          type: "string",
          maxLength: 200,
          description: "Event name to trigger.",
        },
        data: {
          description: "Event payload (string or JSON value; serialized size max 10 KiB).",
        },
        socket_id: {
          type: "string",
          maxLength: 64,
          description: "Optional socket_id to exclude from receiving the event.",
        },
        info: {
          type: "array",
          items: { type: "string", enum: ["user_count", "subscription_count"] },
          minItems: 1,
          maxItems: 2,
          description: "Optional channel attributes to return in the response.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "pusher_trigger_batch",
    title: "Trigger Pusher batch events",
    description: "Broadcast up to 10 realtime events across channels in a single batch request.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["batch"],
      properties: {
        batch: {
          type: "array",
          minItems: 1,
          maxItems: 10,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["channel", "name", "data"],
            properties: {
              channel: { type: "string", maxLength: 200 },
              name: { type: "string", maxLength: 200 },
              data: {},
              socket_id: { type: "string", maxLength: 64 },
              info: {
                type: "array",
                items: { type: "string", enum: ["user_count", "subscription_count"] },
                minItems: 1,
                maxItems: 2,
              },
            },
          },
          description: "List of 1 to 10 events to publish in one batch.",
        },
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
];

const READ_TOOLS = new Set<string>([
  "pusher_list_channels",
  "pusher_get_channel",
  "pusher_get_channel_users",
]);

export function pusherRisk(name: string): ToolRiskLevel {
  return READ_TOOLS.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  PUSHER_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, pusherRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: pusherRisk(tool.name),
    },
  ]),
);

export function isCurrentPusherCatalogEntry(entry: {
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

export function isPusherConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "pusher" &&
    connection.config.connectionMethodKey === PUSHER_METHOD &&
    (connection.config.url === PUSHER_DEFAULT_URL ||
      connection.config.url === `${PUSHER_DEFAULT_URL}/`)
  );
}
