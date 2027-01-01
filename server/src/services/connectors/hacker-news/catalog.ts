import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const HACKER_NEWS_BASE_URL = "https://hn.algolia.com/api/v1";
export const HACKER_NEWS_METHOD = "public-api";

export interface HackerNewsTool {
  name: HackerNewsToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export type HackerNewsToolName =
  | "hacker_news_search"
  | "hacker_news_search_by_date"
  | "hacker_news_get_front_page"
  | "hacker_news_get_item"
  | "hacker_news_get_user";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

const READ_TOOL_NAMES = new Set<HackerNewsToolName>([
  "hacker_news_search",
  "hacker_news_search_by_date",
  "hacker_news_get_front_page",
  "hacker_news_get_item",
  "hacker_news_get_user",
]);

const SEARCH_SCHEMA: Record<string, unknown> = {
  type: "object",
  additionalProperties: false,
  properties: {
    query: { type: "string", maxLength: 200, description: "Full-text search query." },
    tags: {
      type: "string",
      maxLength: 120,
      description: "Optional Algolia HN tags filter (e.g. story, comment, show_hn, ask_hn, front_page, author_pg).",
    },
    numeric_filters: {
      type: "string",
      maxLength: 120,
      description: "Optional numeric filter expression (e.g. points>100,num_comments>20).",
    },
    page: { type: "integer", minimum: 0, maximum: 100, description: "0-based page number (default 0)." },
    hits_per_page: { type: "integer", minimum: 1, maximum: 100, description: "Results per page (default 20, max 100)." },
  },
};

export const HACKER_NEWS_TOOLS: HackerNewsTool[] = [
  {
    name: "hacker_news_search",
    title: "Search Hacker News by relevance",
    description: "Search Hacker News stories, Show HN posts, Ask HN posts, and comments ranked by relevance and points.",
    inputSchema: SEARCH_SCHEMA,
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "hacker_news_search_by_date",
    title: "Search Hacker News by date",
    description: "Search Hacker News stories and comments sorted newest-first for launch tracking and live sentiment.",
    inputSchema: SEARCH_SCHEMA,
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "hacker_news_get_front_page",
    title: "Get Hacker News front page",
    description: "Fetch current Hacker News front-page stories with points, author, URL, and comment counts.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        page: { type: "integer", minimum: 0, maximum: 20, description: "0-based page number (default 0)." },
        hits_per_page: { type: "integer", minimum: 1, maximum: 50, description: "Stories per page (default 20, max 50)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "hacker_news_get_item",
    title: "Get Hacker News item",
    description: "Fetch a Hacker News story or comment by numeric ID along with a bounded tree of child comments.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["item_id"],
      properties: {
        item_id: { type: "integer", minimum: 1, description: "Numeric Hacker News item ID." },
        max_depth: { type: "integer", minimum: 0, maximum: 5, description: "Maximum nested comment depth to return (default 2)." },
        max_children: { type: "integer", minimum: 0, maximum: 50, description: "Maximum child comments per node (default 20)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "hacker_news_get_user",
    title: "Get Hacker News user",
    description: "Fetch a Hacker News user profile by username, including karma and about bio.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["username"],
      properties: {
        username: { type: "string", minLength: 1, maxLength: 64, description: "Hacker News username." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
];

const TOOL_BY_NAME = new Map<string, HackerNewsTool>(HACKER_NEWS_TOOLS.map(tool => [tool.name, tool]));

export function hackerNewsRisk(name: string): ToolRiskLevel {
  return READ_TOOL_NAMES.has(name as HackerNewsToolName) ? "read" : "write";
}

export function isHackerNewsConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "hacker-news" || config.connectionMethodKey !== HACKER_NEWS_METHOD) {
    return false;
  }
  return config.url === HACKER_NEWS_BASE_URL || config.url === `${HACKER_NEWS_BASE_URL}/`;
}

export function isCurrentHackerNewsCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = hackerNewsRisk(tool.name);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}
