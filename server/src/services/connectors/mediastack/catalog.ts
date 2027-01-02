import type { ToolRiskLevel } from "@paperclipai/shared";

export interface MediastackToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface MediastackOperation {
  tool: MediastackToolDefinition;
  risk: ToolRiskLevel;
}

export const MEDIASTACK_CATEGORIES = [
  "general",
  "business",
  "entertainment",
  "health",
  "science",
  "sports",
  "technology",
] as const;

export const MEDIASTACK_OPERATIONS: readonly MediastackOperation[] = [
  {
    risk: "read",
    tool: {
      name: "mediastack_search_news",
      title: "Search live and historical news",
      description:
        "Search live and historical global news articles from Mediastack with filters for keywords, sources, categories, countries, languages, date or date range, sort order, and offset pagination.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          keywords: {
            type: "string",
            minLength: 1,
            maxLength: 200,
            description: "Optional search keywords across article titles and descriptions.",
          },
          sources: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 1, maxLength: 65 },
            description: "Optional list of source codes to include or exclude (prefix with '-' to exclude, e.g. ['bbc', '-cnn']).",
          },
          categories: {
            type: "array",
            minItems: 1,
            maxItems: 7,
            items: { type: "string", enum: [...MEDIASTACK_CATEGORIES] },
            description: "Optional list of news categories.",
          },
          countries: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 2, maxLength: 2 },
            description: "Optional list of 2-letter ISO country codes (e.g. ['us', 'gb']).",
          },
          languages: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 2, maxLength: 2 },
            description: "Optional list of 2-letter ISO language codes (e.g. ['en', 'de']).",
          },
          date: {
            type: "string",
            description: "Optional publication date (YYYY-MM-DD) or inclusive range (YYYY-MM-DD,YYYY-MM-DD).",
          },
          sort: {
            type: "string",
            enum: ["published_desc", "published_asc", "popularity"],
            description: "Optional sort order (default 'published_desc').",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Optional maximum number of articles to return (1..100, default 25).",
          },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: 10000,
            description: "Optional 0-based pagination offset (default 0).",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "mediastack_list_sources",
      title: "List Mediastack news sources",
      description:
        "List supported Mediastack news sources with optional search, category, country, language, and offset pagination filters.",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          search: {
            type: "string",
            minLength: 1,
            maxLength: 100,
            description: "Optional search term matching source names or codes (e.g. 'bbc').",
          },
          categories: {
            type: "array",
            minItems: 1,
            maxItems: 7,
            items: { type: "string", enum: [...MEDIASTACK_CATEGORIES] },
            description: "Optional list of news categories.",
          },
          countries: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 2, maxLength: 2 },
            description: "Optional list of 2-letter ISO country codes.",
          },
          languages: {
            type: "array",
            minItems: 1,
            maxItems: 20,
            items: { type: "string", minLength: 2, maxLength: 2 },
            description: "Optional list of 2-letter ISO language codes.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Optional maximum number of sources to return (1..100, default 25).",
          },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: 10000,
            description: "Optional 0-based pagination offset (default 0).",
          },
        },
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
];

export const MEDIASTACK_TOOLS: MediastackToolDefinition[] = MEDIASTACK_OPERATIONS.map(
  (op) => op.tool,
);

const RISK_BY_NAME = new Map<string, ToolRiskLevel>(
  MEDIASTACK_OPERATIONS.map((op) => [op.tool.name, op.risk]),
);

export function mediastackRisk(name: string): ToolRiskLevel {
  return RISK_BY_NAME.get(name) ?? "write";
}
