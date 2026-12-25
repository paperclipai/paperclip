import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MUX_API_URL = "https://api.mux.com";
export const MUX_METHOD = "rest-api-key";

const safeId = z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/, "Must be a valid Mux identifier.");
const httpUrl = z.string().trim().min(8).max(2048).refine(
  (raw) => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  },
  "Must be a valid http:// or https:// URL.",
);
const playbackPolicyEnum = z.enum(["public", "signed"]);

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `mux_${name}`, title, description, risk, schema };
}

export const muxOperations = [
  operation(
    "list_assets",
    "List Mux video assets",
    "List video assets in the Mux environment with cursor pagination.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      cursor: z.string().trim().min(1).max(512).optional().describe("Pagination cursor from a previous list_assets response."),
    }).strict(),
  ),
  operation(
    "get_asset",
    "Get Mux video asset",
    "Return detailed metadata, status, duration, and playback IDs for a Mux video asset.",
    "read",
    z.object({
      assetId: safeId.describe("Mux asset ID."),
    }).strict(),
  ),
  operation(
    "list_live_streams",
    "List Mux live streams",
    "List live streams in the Mux environment (stream keys are omitted for safety).",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
    }).strict(),
  ),
  operation(
    "list_uploads",
    "List Mux direct uploads",
    "List direct upload metadata and statuses in the Mux environment (signed upload URLs are omitted for safety).",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Items per page (default 25, max 100)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
    }).strict(),
  ),
  operation(
    "list_data_filters",
    "List Mux Data analytics filters",
    "Return available basic and advanced filter dimensions for Mux Data playback analytics.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_data_errors",
    "List Mux Data playback errors",
    "List recent video playback error summaries recorded by Mux Data.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_asset",
    "Create Mux video asset",
    "Ingest a new Mux video asset from a public HTTP(S) media URL.",
    "write",
    z.object({
      inputUrl: httpUrl.describe("Public http:// or https:// URL of the media file to ingest."),
      playbackPolicy: z.array(playbackPolicyEnum).min(1).max(2).optional().describe("Playback policies (default: [\"public\"])."),
      passthrough: z.string().trim().max(255).optional().describe("Optional arbitrary metadata string stored on the asset."),
    }).strict(),
  ),
  operation(
    "create_live_stream",
    "Create Mux live stream",
    "Create a new Mux live stream with configured playback policy and latency mode.",
    "write",
    z.object({
      playbackPolicy: z.array(playbackPolicyEnum).min(1).max(2).optional().describe("Playback policies (default: [\"public\"])."),
      latencyMode: z.enum(["low", "reduced", "standard"]).optional().describe("Stream latency mode (default: standard)."),
      passthrough: z.string().trim().max(255).optional().describe("Optional arbitrary metadata string stored on the live stream."),
    }).strict(),
  ),
];

export const MUX_TOOLS = muxOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function muxRisk(name: string): "read" | "write" | "destructive" {
  return muxOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(MUX_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, muxRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: muxRisk(tool.name),
}]));

export function isCurrentMuxCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isMuxConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "mux"
    && connection.config.connectionMethodKey === MUX_METHOD
    && (connection.config.url === MUX_API_URL || connection.config.url === `${MUX_API_URL}/`);
}
