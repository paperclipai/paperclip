import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PIXABAY_BASE_URL = "https://pixabay.com/api";
export const PIXABAY_METHOD = "api-key";

export type PixabayToolName =
  | "pixabay_search_images"
  | "pixabay_get_image"
  | "pixabay_search_videos"
  | "pixabay_get_video";

export interface PixabayToolDescriptor {
  name: PixabayToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

const PIXABAY_CATEGORIES = [
  "backgrounds",
  "fashion",
  "nature",
  "science",
  "education",
  "feelings",
  "health",
  "people",
  "religion",
  "places",
  "animals",
  "industry",
  "computer",
  "food",
  "sports",
  "transportation",
  "travel",
  "buildings",
  "business",
  "music",
];

export const PIXABAY_TOOLS: PixabayToolDescriptor[] = [
  {
    name: "pixabay_search_images",
    title: "Search Pixabay images",
    description: "Search royalty-free Pixabay photos, illustrations, and vectors by keyword and filters.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: {
          type: "string",
          maxLength: 100,
          description: "Search keywords (max 100 characters).",
        },
        lang: {
          type: "string",
          minLength: 2,
          maxLength: 2,
          description: "2-letter ISO language code (for example: en, de, fr, es).",
        },
        image_type: {
          type: "string",
          enum: ["all", "photo", "illustration", "vector"],
          description: "Filter by image type (default all).",
        },
        orientation: {
          type: "string",
          enum: ["all", "horizontal", "vertical"],
          description: "Filter by image orientation (default all).",
        },
        category: {
          type: "string",
          enum: PIXABAY_CATEGORIES,
          description: "Filter by Pixabay category.",
        },
        editors_choice: {
          type: "boolean",
          description: "Return only Editor's Choice images.",
        },
        safesearch: {
          type: "boolean",
          description: "Return only images suitable for all ages (default true).",
        },
        order: {
          type: "string",
          enum: ["popular", "latest"],
          description: "Result sort order (default popular).",
        },
        page: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "1-based page number (default 1).",
        },
        per_page: {
          type: "integer",
          minimum: 3,
          maximum: 200,
          description: "Number of results per page (3-200, default 10).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "pixabay_get_image",
    title: "Get Pixabay image by ID",
    description: "Retrieve a specific Pixabay image by its numeric ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: {
          type: "integer",
          minimum: 1,
          maximum: 999999999,
          description: "Numeric Pixabay image ID.",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "pixabay_search_videos",
    title: "Search Pixabay videos",
    description: "Search royalty-free Pixabay stock videos and animations by keyword and filters.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        q: {
          type: "string",
          maxLength: 100,
          description: "Search keywords (max 100 characters).",
        },
        lang: {
          type: "string",
          minLength: 2,
          maxLength: 2,
          description: "2-letter ISO language code (for example: en, de, fr, es).",
        },
        video_type: {
          type: "string",
          enum: ["all", "film", "animation"],
          description: "Filter by video type (default all).",
        },
        category: {
          type: "string",
          enum: PIXABAY_CATEGORIES,
          description: "Filter by Pixabay category.",
        },
        editors_choice: {
          type: "boolean",
          description: "Return only Editor's Choice videos.",
        },
        safesearch: {
          type: "boolean",
          description: "Return only videos suitable for all ages (default true).",
        },
        order: {
          type: "string",
          enum: ["popular", "latest"],
          description: "Result sort order (default popular).",
        },
        page: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "1-based page number (default 1).",
        },
        per_page: {
          type: "integer",
          minimum: 3,
          maximum: 200,
          description: "Number of results per page (3-200, default 10).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "pixabay_get_video",
    title: "Get Pixabay video by ID",
    description: "Retrieve a specific Pixabay video by its numeric ID.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: {
          type: "integer",
          minimum: 1,
          maximum: 999999999,
          description: "Numeric Pixabay video ID.",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const PIXABAY_TOOL_NAMES = new Set<string>(PIXABAY_TOOLS.map(tool => tool.name));

export function pixabayRisk(name: string): ToolRiskLevel {
  return PIXABAY_TOOL_NAMES.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  PIXABAY_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, pixabayRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: pixabayRisk(tool.name),
    },
  ]),
);

export function isCurrentPixabayCatalogEntry(entry: {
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

export function isPixabayConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "pixabay" &&
    connection.config.connectionMethodKey === PIXABAY_METHOD &&
    (connection.config.url === PIXABAY_BASE_URL ||
      connection.config.url === `${PIXABAY_BASE_URL}/`)
  );
}
