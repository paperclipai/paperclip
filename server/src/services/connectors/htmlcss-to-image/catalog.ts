import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HCTI_API_URL = "https://hcti.io/v1";
export const HCTI_METHOD = "rest-api-key";

export interface HctiToolDefinition {
  name: string;
  title: string;
  description: string;
  riskLevel: "read" | "write" | "destructive";
  inputSchema: Record<string, unknown>;
}

const IMAGE_ID_SCHEMA = {
  type: "string",
  pattern: "^[a-fA-F0-9-]{8,64}$",
  description: "HCTI image identifier (UUID from the image URL path).",
};

export const HCTI_TOOLS: readonly HctiToolDefinition[] = [
  {
    name: "hcti_get_usage",
    title: "Get HCTI API usage",
    description: "Return hourly, daily, monthly, and billing-period image render counts for the connected HCTI account.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "hcti_list_templates",
    title: "List HCTI templates",
    description: "List reusable HTML/CSS image templates saved in the connected HCTI account.",
    riskLevel: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        pageStart: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Optional pagination cursor from a previous hcti_list_templates response.",
        },
      },
    },
  },
  {
    name: "hcti_create_image",
    title: "Render HTML/CSS or URL to image",
    description: "Render HTML and CSS markup (or a public http/https webpage URL) into a hosted PNG image via HCTI.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      anyOf: [{ required: ["html"] }, { required: ["url"] }],
      properties: {
        html: { type: "string", minLength: 1, description: "HTML markup to render (required unless url is provided)." },
        css: { type: "string", description: "Optional CSS stylesheet applied to html." },
        url: { type: "string", minLength: 8, description: "Public http:// or https:// URL to screenshot (required unless html is provided)." },
        googleFonts: { type: "string", minLength: 1, maxLength: 512, description: "Optional pipe-separated Google Fonts list (e.g. Roboto|Open Sans)." },
        selector: { type: "string", minLength: 1, maxLength: 256, description: "Optional CSS selector to crop the rendered image." },
        msDelay: { type: "integer", minimum: 0, maximum: 30000, description: "Optional delay in milliseconds before capture (0-30000)." },
        deviceScale: { type: "number", minimum: 1, maximum: 3, description: "Optional device pixel ratio (1-3)." },
        viewportWidth: { type: "integer", minimum: 100, maximum: 4096, description: "Optional viewport width in pixels (100-4096)." },
        viewportHeight: { type: "integer", minimum: 100, maximum: 4096, description: "Optional viewport height in pixels (100-4096)." },
        renderWhenReady: { type: "boolean", description: "Wait for window.renderWhenReady signal before capturing." },
      },
    },
  },
  {
    name: "hcti_create_template",
    title: "Create HCTI template",
    description: "Save a reusable HTML/CSS image template in HCTI.",
    riskLevel: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["html"],
      properties: {
        html: { type: "string", minLength: 1, description: "Template HTML markup." },
        css: { type: "string", description: "Optional template CSS stylesheet." },
        name: { type: "string", minLength: 1, maxLength: 128, description: "Optional human-readable template name." },
        googleFonts: { type: "string", minLength: 1, maxLength: 512, description: "Optional pipe-separated Google Fonts list." },
        selector: { type: "string", minLength: 1, maxLength: 256, description: "Optional CSS selector to crop renders." },
        msDelay: { type: "integer", minimum: 0, maximum: 30000, description: "Optional delay in milliseconds (0-30000)." },
        deviceScale: { type: "number", minimum: 1, maximum: 3, description: "Optional device pixel ratio (1-3)." },
        viewportWidth: { type: "integer", minimum: 100, maximum: 4096, description: "Optional viewport width in pixels." },
        viewportHeight: { type: "integer", minimum: 100, maximum: 4096, description: "Optional viewport height in pixels." },
      },
    },
  },
  {
    name: "hcti_delete_image",
    title: "Delete HCTI image",
    description: "Permanently delete a previously rendered image from HCTI by its image ID.",
    riskLevel: "destructive",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["imageId"],
      properties: {
        imageId: IMAGE_ID_SCHEMA,
      },
    },
  },
] as const;

export const HCTI_CATALOG_TOOLS = HCTI_TOOLS.map(({ name, title, description, riskLevel, inputSchema }) => ({
  name,
  title,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: riskLevel === "read",
    destructiveHint: riskLevel === "destructive",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, HctiToolDefinition>(HCTI_TOOLS.map((t) => [t.name, t]));
const HASH_BY_NAME = new Map<string, { schemaHash: string; versionHash: string; riskLevel: "read" | "write" | "destructive" }>(
  HCTI_CATALOG_TOOLS.map((t) => {
    const riskLevel = TOOL_BY_NAME.get(t.name)!.riskLevel;
    return [
      t.name,
      {
        schemaHash: stableHash(t.inputSchema),
        versionHash: descriptorHash(t, riskLevel),
        riskLevel,
      },
    ];
  }),
);

export function hctiRisk(name: string): "read" | "write" | "destructive" {
  return TOOL_BY_NAME.get(name)?.riskLevel ?? "destructive";
}

export function isHctiConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "htmlcss-to-image" &&
    connection.config.connectionMethodKey === HCTI_METHOD &&
    (connection.config.url === HCTI_API_URL || connection.config.url === `${HCTI_API_URL}/`)
  );
}

export function isCurrentHctiCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = HASH_BY_NAME.get(entry.toolName);
  if (!current) return false;
  return (
    entry.riskLevel === current.riskLevel &&
    entry.schemaHash === current.schemaHash &&
    entry.versionHash === current.versionHash
  );
}
