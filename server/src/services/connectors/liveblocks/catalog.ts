import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const LIVEBLOCKS_DEFAULT_URL = "https://api.liveblocks.io/v2";
export const LIVEBLOCKS_METHOD = "rest-api-key";

const roomIdSchema = z.string().trim().min(1).max(128)
  .regex(/^[a-zA-Z0-9._:@-]+$/, "Room ID may contain only letters, digits, '.', '_', ':', '@', or '-'.")
  .refine((value) => value !== "." && value !== ".." && !value.includes(".."), "Room ID must not be '.' or '..' or contain '..'.");

const roomAccessSchema = z.enum(["room:read", "room:presence:write", "room:write"]);
const metadataValueSchema = z.union([z.string().max(256), z.array(z.string().max(256)).max(20)]);
const metadataSchema = z.record(z.string().trim().min(1).max(64), metadataValueSchema)
  .refine((obj) => Object.keys(obj).length <= 20, "Metadata may contain at most 20 keys.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `liveblocks_${name}`, title, description, risk, schema };
}

export const liveblocksOperations = [
  operation(
    "list_rooms",
    "List Liveblocks rooms",
    "List realtime rooms in the connected Liveblocks project with optional pagination and query filtering.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum rooms to return (1-100, default 20)."),
      startingAfter: z.string().trim().min(1).max(256).optional().describe("Pagination cursor from a previous list response."),
      query: z.string().trim().min(1).max(256).optional().describe("Liveblocks room query filter expression."),
    }).strict(),
  ),
  operation(
    "get_room",
    "Get Liveblocks room",
    "Retrieve metadata, timestamps, and access settings for a Liveblocks room by ID.",
    "read",
    z.object({
      roomId: roomIdSchema.describe("Liveblocks room ID."),
    }).strict(),
  ),
  operation(
    "list_threads",
    "List room comment threads",
    "List comment threads and replies in a Liveblocks room.",
    "read",
    z.object({
      roomId: roomIdSchema.describe("Liveblocks room ID."),
    }).strict(),
  ),
  operation(
    "list_active_users",
    "List active users in room",
    "List currently connected active users in a Liveblocks room.",
    "read",
    z.object({
      roomId: roomIdSchema.describe("Liveblocks room ID."),
    }).strict(),
  ),
  operation(
    "create_room",
    "Create Liveblocks room",
    "Create a new Liveblocks room with default access permissions and optional metadata.",
    "write",
    z.object({
      id: roomIdSchema.describe("Unique room ID to create."),
      defaultAccesses: z.array(roomAccessSchema).max(3).describe("Default room permissions (e.g. ['room:write'] or [])."),
      metadata: metadataSchema.optional().describe("Optional room metadata key-value pairs."),
    }).strict(),
  ),
  operation(
    "update_room",
    "Update Liveblocks room",
    "Update default access permissions or metadata on an existing Liveblocks room.",
    "write",
    z.object({
      roomId: roomIdSchema.describe("Existing Liveblocks room ID."),
      defaultAccesses: z.array(roomAccessSchema).max(3).optional().describe("Updated default room permissions."),
      metadata: metadataSchema.optional().describe("Updated room metadata key-value pairs."),
    }).strict().refine(
      (input) => input.defaultAccesses !== undefined || input.metadata !== undefined,
      "Provide at least one of defaultAccesses or metadata.",
    ),
  ),
] as const;

const operationMap = new Map<string, (typeof liveblocksOperations)[number]>(
  liveblocksOperations.map((op) => [op.name, op]),
);

const toInputSchema = (schema: z.ZodType) => {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return jsonSchema;
};

export const LIVEBLOCKS_TOOLS = liveblocksOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toInputSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read",
    openWorldHint: true,
  },
}));

const currentDescriptors = new Map(
  LIVEBLOCKS_TOOLS.map((tool) => {
    const risk = operationMap.get(tool.name)?.risk ?? "write";
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export const liveblocksRisk = (name: string) => operationMap.get(name)?.risk ?? "write";

export function isCurrentLiveblocksCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentDescriptors.get(entry.toolName);
  return Boolean(
    current
    && entry.versionHash === current.versionHash
    && entry.schemaHash === current.schemaHash
    && entry.riskLevel === current.risk,
  );
}

export function isLiveblocksConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "liveblocks"
    && connection.config.connectionMethodKey === LIVEBLOCKS_METHOD
    && (connection.config.url === LIVEBLOCKS_DEFAULT_URL || connection.config.url === `${LIVEBLOCKS_DEFAULT_URL}/`);
}
