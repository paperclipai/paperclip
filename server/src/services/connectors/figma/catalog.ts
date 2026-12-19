import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FIGMA_API_URL = "https://api.figma.com/v1";
export const FIGMA_METHOD = "rest-api-key";

const fileKey = z.string().regex(/^[A-Za-z0-9_-]{6,64}$/).describe("Figma file key from the file URL (e.g. figma.com/design/<fileKey>/...).");
const nodeId = z.string().regex(/^[0-9]+:[0-9]+$/).describe("Figma node ID (e.g. '0:1' or '12:34').");
const projectId = z.string().regex(/^\d{1,32}$/).describe("Numeric Figma project ID.");

function operation(name: string, title: string, description: string, risk: "read" | "write" | "destructive", schema: z.ZodType) {
  return { name: `figma_${name}`, title, description, risk, schema };
}

export const figmaOperations = [
  operation(
    "get_me",
    "Get current Figma user",
    "Return the authenticated Figma user's ID, handle, email, and avatar URL.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_file",
    "Get Figma file metadata and tree",
    "Fetch a Figma file's name, lastModified, version, and page/layer tree (use depth to limit tree size).",
    "read",
    z.object({
      fileKey,
      depth: z.number().int().min(1).max(6).optional().describe("Optional tree depth (1 = pages only, 2 = top-level frames). Defaults to 2."),
    }).strict(),
  ),
  operation(
    "get_file_nodes",
    "Get specific Figma nodes",
    "Fetch full details for specific node IDs inside a Figma file.",
    "read",
    z.object({
      fileKey,
      ids: z.array(nodeId).min(1).max(50).describe("Array of Figma node IDs to inspect."),
      depth: z.number().int().min(1).max(6).optional(),
    }).strict(),
  ),
  operation(
    "get_file_comments",
    "List Figma file comments",
    "List comments and replies on a Figma file.",
    "read",
    z.object({
      fileKey,
    }).strict(),
  ),
  operation(
    "post_comment",
    "Post comment on Figma file",
    "Post a new comment on a Figma file (optionally replying to an existing comment ID).",
    "write",
    z.object({
      fileKey,
      message: z.string().min(1).max(4000).describe("Comment message text."),
      commentId: z.string().regex(/^\d{1,32}$/).optional().describe("Optional parent comment ID when posting a reply."),
    }).strict(),
  ),
  operation(
    "get_file_versions",
    "List Figma file version history",
    "List saved version history entries for a Figma file.",
    "read",
    z.object({
      fileKey,
    }).strict(),
  ),
  operation(
    "get_images",
    "Render Figma nodes to image URLs",
    "Render one or more Figma nodes to PNG, JPG, SVG, or PDF download URLs.",
    "read",
    z.object({
      fileKey,
      ids: z.array(nodeId).min(1).max(25).describe("Node IDs to render."),
      format: z.enum(["png", "jpg", "svg", "pdf"]).optional().describe("Output image format (default: png)."),
      scale: z.number().min(0.5).max(4).optional().describe("Render scale factor (0.5 to 4, default: 1)."),
    }).strict(),
  ),
  operation(
    "get_project_files",
    "List files in a Figma project",
    "List all design and FigJam files in a Figma project by numeric project ID.",
    "read",
    z.object({
      projectId,
    }).strict(),
  ),
];

export const FIGMA_TOOLS = figmaOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function figmaRisk(name: string): "read" | "write" | "destructive" {
  return figmaOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(FIGMA_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, figmaRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: figmaRisk(tool.name),
}]));

export function isCurrentFigmaCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isFigmaConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "figma"
    && connection.config.connectionMethodKey === FIGMA_METHOD
    && (connection.config.url === FIGMA_API_URL || connection.config.url === `${FIGMA_API_URL}/`);
}
