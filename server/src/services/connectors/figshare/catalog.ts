import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const FIGSHARE_API_URL = "https://api.figshare.com/v2";
export const FIGSHARE_METHOD = "rest-public";

export const ORDER_FIELDS = [
  "published_date",
  "modified_date",
  "views",
  "shares",
  "downloads",
  "cites",
] as const;

export const ORDER_DIRECTIONS = ["asc", "desc"] as const;

export interface FigshareToolSpec {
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

export const FIGSHARE_TOOL_SPECS: readonly FigshareToolSpec[] = [
  {
    name: "figshare_search_articles",
    title: "Search Figshare articles",
    description: "Search public Figshare datasets, figures, preprints, and research articles by keyword, DOI, or item type.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      anyOf: [
        { required: ["searchFor"] },
        { required: ["doi"] },
        { required: ["itemType"] },
      ],
      properties: {
        searchFor: { type: "string", description: "Search query text (maps to search_for)." },
        doi: { type: "string", description: "Exact DOI filter (for example 10.6084/m9.figshare.35306878.v1)." },
        itemType: { type: "integer", minimum: 1, maximum: 50, description: "Optional Figshare item_type ID (e.g. 1=figure, 3=dataset, 9=software, 12=preprint)." },
        order: { type: "string", enum: [...ORDER_FIELDS], description: "Field to sort results by." },
        orderDirection: { type: "string", enum: [...ORDER_DIRECTIONS], description: "Sort direction (asc or desc)." },
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (1-indexed, default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 50, description: "Results per page (1-50, default 10)." },
      },
    },
  },
  {
    name: "figshare_list_articles",
    title: "List public Figshare articles",
    description: "List public Figshare articles ordered by publication date, views, downloads, or citations.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 50, description: "Results per page (1-50, default 10)." },
        order: { type: "string", enum: [...ORDER_FIELDS], description: "Sort field." },
        orderDirection: { type: "string", enum: [...ORDER_DIRECTIONS], description: "Sort direction (asc or desc)." },
        publishedSince: { type: "string", description: "Filter articles published on or after YYYY-MM-DD." },
      },
    },
  },
  {
    name: "figshare_get_article",
    title: "Get Figshare article details",
    description: "Fetch full metadata, authors, license, citation, tags, and file list for a single public Figshare article by numeric ID.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["articleId"],
      properties: {
        articleId: { type: "integer", minimum: 1, description: "Numeric Figshare article ID." },
      },
    },
  },
  {
    name: "figshare_list_collections",
    title: "List public Figshare collections",
    description: "List public curated Figshare collections.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 1, maximum: 1000, description: "Page number (default 1)." },
        pageSize: { type: "integer", minimum: 1, maximum: 50, description: "Results per page (1-50, default 10)." },
        order: { type: "string", enum: [...ORDER_FIELDS], description: "Sort field." },
        orderDirection: { type: "string", enum: [...ORDER_DIRECTIONS], description: "Sort direction (asc or desc)." },
      },
    },
  },
  {
    name: "figshare_get_collection",
    title: "Get Figshare collection details",
    description: "Fetch full metadata, authors, categories, and article count for a single public Figshare collection by numeric ID.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["collectionId"],
      properties: {
        collectionId: { type: "integer", minimum: 1, description: "Numeric Figshare collection ID." },
      },
    },
  },
  {
    name: "figshare_list_categories",
    title: "List Figshare subject categories",
    description: "List Figshare subject taxonomy categories, optionally filtered by a case-insensitive title substring.",
    risk: "read",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        search: { type: "string", description: "Optional case-insensitive substring to filter category titles." },
      },
    },
  },
];

export const FIGSHARE_TOOLS = FIGSHARE_TOOL_SPECS.map((spec) => ({
  name: spec.name,
  title: spec.title,
  description: spec.description,
  inputSchema: spec.inputSchema,
  annotations: READ_ANNOTATIONS,
}));

const SPEC_BY_NAME = new Map(FIGSHARE_TOOL_SPECS.map((spec) => [spec.name, spec]));

export function figshareRisk(toolName: string): ToolRiskLevel {
  return SPEC_BY_NAME.get(toolName)?.risk ?? "write";
}

const currentContracts = new Map(
  FIGSHARE_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, figshareRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: figshareRisk(tool.name),
    },
  ]),
);

export function isCurrentFigshareCatalogEntry(entry: {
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

export function isFigshareConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "figshare") return false;
  const methodKey = config.connectionMethodKey ?? config.methodKey;
  return methodKey === undefined || methodKey === FIGSHARE_METHOD;
}
