import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const STORYBLOK_API_URL = "https://mapi.storyblok.com/v1";
export const STORYBLOK_METHOD = "rest-api-key";

export interface StoryblokToolSpec {
  name: string;
  title: string;
  description: string;
  risk: ToolRiskLevel;
  inputSchema: Record<string, unknown>;
}

const READ_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const WRITE_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

export const STORYBLOK_TOOL_SPECS: readonly StoryblokToolSpec[] = [
  {
    name: "storyblok_list_spaces",
    title: "List Storyblok spaces",
    description: "List all Storyblok spaces accessible to the authenticated Personal Access Token.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: "storyblok_list_stories",
    title: "List Storyblok stories",
    description: "List stories and folders in a Storyblok space with optional search, path prefix, tag, and pagination filters.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["spaceId"],
      properties: {
        spaceId: { type: "integer", minimum: 1, description: "Numeric Storyblok space ID." },
        search: { type: "string", description: "Optional search text matching story name or slug." },
        startsWith: { type: "string", description: "Optional full_slug prefix filter (e.g. blog/)." },
        withTag: { type: "string", description: "Optional tag name filter." },
        folderOnly: { type: "boolean", description: "If true, return only folders." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        perPage: { type: "integer", minimum: 1, maximum: 100, description: "Results per page (1-100, default 25)." },
      },
    },
  },
  {
    name: "storyblok_get_story",
    title: "Get Storyblok story details",
    description: "Fetch the full JSON content, metadata, tags, and publish status of a single Storyblok story by ID.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["spaceId", "storyId"],
      properties: {
        spaceId: { type: "integer", minimum: 1, description: "Numeric Storyblok space ID." },
        storyId: { type: "integer", minimum: 1, description: "Numeric Storyblok story ID." },
      },
    },
  },
  {
    name: "storyblok_list_components",
    title: "List Storyblok components",
    description: "List content-type and nestable component schemas configured in a Storyblok space.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["spaceId"],
      properties: {
        spaceId: { type: "integer", minimum: 1, description: "Numeric Storyblok space ID." },
        search: { type: "string", description: "Optional component name search filter." },
      },
    },
  },
  {
    name: "storyblok_list_assets",
    title: "List Storyblok assets",
    description: "List uploaded media assets in a Storyblok space with optional search and pagination filters.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["spaceId"],
      properties: {
        spaceId: { type: "integer", minimum: 1, description: "Numeric Storyblok space ID." },
        search: { type: "string", description: "Optional asset filename or alt-text search filter." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        perPage: { type: "integer", minimum: 1, maximum: 100, description: "Results per page (1-100, default 25)." },
      },
    },
  },
  {
    name: "storyblok_create_story",
    title: "Create Storyblok story",
    description: "Create a new draft (or optionally published) story or folder in a Storyblok space.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["spaceId", "name", "slug"],
      properties: {
        spaceId: { type: "integer", minimum: 1, description: "Numeric Storyblok space ID." },
        name: { type: "string", description: "Display name of the story or folder." },
        slug: { type: "string", description: "URL slug of the story (e.g. hello-world)." },
        parentId: { type: "integer", minimum: 0, description: "Optional parent folder story ID (0 for root)." },
        isFolder: { type: "boolean", description: "Set true to create a folder instead of a content story." },
        content: { type: "object", description: "Optional Storyblok content object (must include component name for content stories)." },
        publish: { type: "boolean", description: "Set true to publish immediately; defaults to draft (false)." },
      },
    },
  },
  {
    name: "storyblok_update_story",
    title: "Update Storyblok story",
    description: "Update a Storyblok story's name, slug, or content object, optionally publishing the update.",
    risk: "write",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["spaceId", "storyId"],
      anyOf: [
        { required: ["name"] },
        { required: ["slug"] },
        { required: ["content"] },
      ],
      properties: {
        spaceId: { type: "integer", minimum: 1, description: "Numeric Storyblok space ID." },
        storyId: { type: "integer", minimum: 1, description: "Numeric Storyblok story ID." },
        name: { type: "string", description: "Updated display name." },
        slug: { type: "string", description: "Updated URL slug." },
        content: { type: "object", description: "Updated Storyblok content object." },
        publish: { type: "boolean", description: "Set true to publish immediately; defaults to saving draft." },
      },
    },
  },
];

export const STORYBLOK_TOOLS = STORYBLOK_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: spec.inputSchema,
  annotations: spec.risk === "read" ? READ_ANNOTATIONS : WRITE_ANNOTATIONS,
}));

const SPEC_BY_NAME = new Map(STORYBLOK_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function storyblokRisk(toolName: string): ToolRiskLevel {
  return SPEC_BY_NAME.get(toolName)?.risk ?? "write";
}

const TOOL_HASHES = new Map(
  STORYBLOK_TOOLS.map((tool) => {
    const riskLevel = storyblokRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isStoryblokConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "storyblok") return false;
  return config.methodKey === undefined || config.methodKey === STORYBLOK_METHOD;
}

export function isCurrentStoryblokCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = TOOL_HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
