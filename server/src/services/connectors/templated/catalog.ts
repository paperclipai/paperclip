import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TEMPLATED_API_URL = "https://api.templated.io/v1";
export const TEMPLATED_METHOD = "rest-api-key";

export const templatedSafeId = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Identifier must contain only letters, digits, hyphens, or underscores.");

const layerOverrideValue = z
  .object({
    text: z.string().max(4000).optional(),
    color: z.string().max(64).optional(),
    background: z.string().max(64).optional(),
    image_url: z.string().url().max(2048).optional(),
    hide: z.boolean().optional(),
  })
  .strict();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `templated_${name}`, title, description, risk, schema };
}

export const templatedOperations = [
  operation(
    "get_account",
    "Get Templated account",
    "Return Templated account metadata, plan, API usage, and remaining credit quota.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_templates",
    "List Templated templates",
    "List visual templates in the Templated workspace with optional search, dimensions, and pagination.",
    "read",
    z
      .object({
        query: z.string().min(1).max(200).optional().describe("Optional search query filter."),
        page: z.number().int().min(1).optional().describe("1-based page number."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum templates per page (1-100)."),
        width: z.number().int().min(1).max(10000).optional().describe("Optional exact width filter in pixels."),
        height: z.number().int().min(1).max(10000).optional().describe("Optional exact height filter in pixels."),
        includeLayers: z.boolean().optional().describe("Include layer definitions in each returned template."),
      })
      .strict(),
  ),
  operation(
    "get_template",
    "Get Templated template",
    "Fetch metadata and configuration for a single Templated template by ID.",
    "read",
    z
      .object({
        templateId: templatedSafeId.describe("Templated template ID."),
      })
      .strict(),
  ),
  operation(
    "list_template_layers",
    "List Templated template layers",
    "List editable layers defined inside a Templated template.",
    "read",
    z
      .object({
        templateId: templatedSafeId.describe("Templated template ID."),
        includeLockedLayers: z.boolean().optional().describe("Include locked layers in the response."),
      })
      .strict(),
  ),
  operation(
    "list_renders",
    "List Templated renders",
    "List generated image, PDF, or video renders in the Templated workspace.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum renders per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "list_folders",
    "List Templated folders",
    "List folders organizing templates and renders in the Templated workspace.",
    "read",
    z
      .object({
        page: z.number().int().min(1).optional().describe("1-based page number."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum folders per page (1-100)."),
      })
      .strict(),
  ),
  operation(
    "create_render",
    "Create Templated render",
    "Generate an image or PDF render from a template and layer overrides (consumes API credits).",
    "write",
    z
      .object({
        templateId: templatedSafeId.describe("Templated template ID to render."),
        layers: z
          .record(z.string().min(1).max(128), layerOverrideValue)
          .describe("Map of layer names to property overrides (text, color, background, image_url, hide)."),
        format: z.enum(["jpg", "png", "webp", "pdf"]).optional().describe("Optional output format."),
        transparent: z.boolean().optional().describe("Render with a transparent background when supported."),
        async: z.boolean().optional().describe("Run rendering asynchronously."),
        name: z.string().min(1).max(200).optional().describe("Optional name for the render."),
      })
      .strict(),
  ),
  operation(
    "delete_template",
    "Delete Templated template",
    "Permanently delete a template from the Templated workspace by ID.",
    "destructive",
    z
      .object({
        templateId: templatedSafeId.describe("Templated template ID to delete."),
      })
      .strict(),
  ),
] as const;

export const TEMPLATED_TOOLS = templatedOperations.map(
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

export const TEMPLATED_TOOL_BY_NAME = new Map<
  string,
  (typeof templatedOperations)[number]
>(templatedOperations.map((op) => [op.name, op]));

export function templatedRisk(name: string): "read" | "write" | "destructive" {
  return TEMPLATED_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  TEMPLATED_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, templatedRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: templatedRisk(tool.name),
    },
  ]),
);

export function isCurrentTemplatedCatalogEntry(entry: {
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

export function isTemplatedConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "templated" &&
    connection.config.connectionMethodKey === TEMPLATED_METHOD &&
    (connection.config.url === TEMPLATED_API_URL ||
      connection.config.url === `${TEMPLATED_API_URL}/`)
  );
}
