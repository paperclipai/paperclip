import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SCREENSHOTONE_BASE_URL = "https://api.screenshotone.com";
export const SCREENSHOTONE_METHOD = "api-key";

export type ScreenshotOneToolName =
  | "screenshotone_get_usage"
  | "screenshotone_take"
  | "screenshotone_extract_md";

export interface ScreenshotOneToolDescriptor {
  name: ScreenshotOneToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export const SCREENSHOTONE_TOOLS: ScreenshotOneToolDescriptor[] = [
  {
    name: "screenshotone_get_usage",
    title: "Get ScreenshotOne usage",
    description: "Get ScreenshotOne account screenshot quota (total, available, used) and concurrency limits.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "screenshotone_take",
    title: "Capture website screenshot",
    description: "Capture a screenshot (PNG, JPG, WebP, or PDF) and optional page metadata for a public http/https URL.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: {
          type: "string",
          description: "Public http:// or https:// URL to capture.",
        },
        format: {
          type: "string",
          enum: ["png", "jpg", "webp", "pdf"],
          description: "Output format (default png).",
        },
        full_page: {
          type: "boolean",
          description: "Capture the full scrollable page.",
        },
        viewport_width: {
          type: "integer",
          minimum: 100,
          maximum: 4096,
          description: "Viewport width in pixels (100-4096).",
        },
        viewport_height: {
          type: "integer",
          minimum: 100,
          maximum: 4096,
          description: "Viewport height in pixels (100-4096).",
        },
        device_scale_factor: {
          type: "integer",
          minimum: 1,
          maximum: 3,
          description: "Device pixel ratio (1-3).",
        },
        dark_mode: {
          type: "boolean",
          description: "Emulate dark color scheme.",
        },
        block_ads: {
          type: "boolean",
          description: "Block advertisements before capturing.",
        },
        block_cookie_banners: {
          type: "boolean",
          description: "Block cookie consent banners before capturing.",
        },
        delay: {
          type: "integer",
          minimum: 0,
          maximum: 15,
          description: "Delay in seconds after page load before capture (0-15).",
        },
        metadata_image_size: {
          type: "boolean",
          description: "Include output image dimensions in metadata (default true).",
        },
        metadata_page_title: {
          type: "boolean",
          description: "Include page title in metadata (default true).",
        },
        metadata_open_graph: {
          type: "boolean",
          description: "Include Open Graph tags in metadata.",
        },
        metadata_icon: {
          type: "boolean",
          description: "Include page favicon URL in metadata.",
        },
        metadata_fonts: {
          type: "boolean",
          description: "Include detected font families in metadata.",
        },
        metadata_content: {
          type: "boolean",
          description: "Include a temporary hosted HTML content URL in the response.",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "screenshotone_extract_md",
    title: "Extract page as Markdown",
    description: "Render a public http/https web page and return a hosted Markdown file URL plus optional page metadata.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: {
          type: "string",
          description: "Public http:// or https:// URL to render as Markdown.",
        },
        block_ads: {
          type: "boolean",
          description: "Block advertisements before rendering.",
        },
        block_cookie_banners: {
          type: "boolean",
          description: "Block cookie consent banners before rendering.",
        },
        delay: {
          type: "integer",
          minimum: 0,
          maximum: 15,
          description: "Delay in seconds after page load before extraction (0-15).",
        },
        metadata_page_title: {
          type: "boolean",
          description: "Include page title in metadata (default true).",
        },
        metadata_open_graph: {
          type: "boolean",
          description: "Include Open Graph tags in metadata.",
        },
        metadata_icon: {
          type: "boolean",
          description: "Include page favicon URL in metadata.",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const SCREENSHOTONE_TOOL_NAMES = new Set<string>(SCREENSHOTONE_TOOLS.map(tool => tool.name));

export function screenshotOneRisk(name: string): ToolRiskLevel {
  return SCREENSHOTONE_TOOL_NAMES.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  SCREENSHOTONE_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, screenshotOneRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: screenshotOneRisk(tool.name),
    },
  ]),
);

export function isCurrentScreenshotOneCatalogEntry(entry: {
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

export function isScreenshotOneConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "screenshotone" &&
    connection.config.connectionMethodKey === SCREENSHOTONE_METHOD &&
    (connection.config.url === SCREENSHOTONE_BASE_URL ||
      connection.config.url === `${SCREENSHOTONE_BASE_URL}/`)
  );
}
