import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ORSHOT_API_URL = "https://api.orshot.com/v1";
export const ORSHOT_METHOD = "rest-api-key";

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const TAG_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const TEMPLATE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `orshot_${name}`, title, description, risk, schema };
}

export const orshotOperations = [
  operation(
    "get_account",
    "Get Orshot account and credits",
    "Retrieve the connected Orshot user profile, workspaces, plan tier, and remaining render and AI credit balances.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_brand_colors",
    "List Orshot brand colors",
    "List saved hex brand color assets in the connected Orshot workspace, optionally filtered by tag.",
    "read",
    z.object({
      tag: z.string().trim().regex(TAG_RE, "Invalid tag").optional().describe("Optional tag to filter brand colors."),
    }).strict(),
  ),
  operation(
    "list_brand_images",
    "List Orshot brand images",
    "List saved brand image assets in the connected Orshot workspace, optionally filtered by tag.",
    "read",
    z.object({
      tag: z.string().trim().regex(TAG_RE, "Invalid tag").optional().describe("Optional tag to filter brand images."),
    }).strict(),
  ),
  operation(
    "list_studio_templates",
    "List Orshot Studio templates",
    "List custom Studio templates available in the connected Orshot workspace.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_brand_color",
    "Create Orshot brand color",
    "Save a new hex color asset in the connected Orshot workspace with optional tags.",
    "write",
    z.object({
      value: z.string().trim().regex(HEX_COLOR_RE, "Color value must be a 6-digit hex code like #1F6FEB").describe("Hex color value (for example, #1F6FEB)."),
      tags: z.array(z.string().trim().regex(TAG_RE, "Invalid tag")).max(20).optional().describe("Optional tags for organizing the brand color."),
    }).strict(),
  ),
  operation(
    "render_studio_template",
    "Render Orshot Studio template",
    "Render an Orshot Studio template into an image or PDF URL using dynamic modifications (consumes 1 render credit).",
    "write",
    z.object({
      templateId: z.string().trim().regex(TEMPLATE_ID_RE, "Invalid templateId").describe("Orshot Studio template ID."),
      format: z.enum(["png", "jpg", "webp", "pdf"]).default("png").describe("Output format: png, jpg, webp, or pdf (default png)."),
      responseType: z.enum(["url", "base64"]).default("url").describe("Response delivery type: url or base64 (default url)."),
      modifications: z.record(z.string(), z.unknown()).optional().describe("Optional key-value template layer modifications."),
    }).strict(),
  ),
];

export const ORSHOT_TOOLS = orshotOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function orshotRisk(name: string): "read" | "write" | "destructive" {
  return orshotOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  ORSHOT_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, orshotRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: orshotRisk(tool.name),
    },
  ]),
);

export function isCurrentOrshotCatalogEntry(entry: {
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

export function isOrshotConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "orshot" &&
    connection.config.connectionMethodKey === ORSHOT_METHOD &&
    (connection.config.url === ORSHOT_API_URL || connection.config.url === `${ORSHOT_API_URL}/`)
  );
}
