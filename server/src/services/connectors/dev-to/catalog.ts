import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DEV_TO_API_URL = "https://dev.to/api";
export const DEV_TO_PUBLIC_METHOD = "rest-public";
export const DEV_TO_API_KEY_METHOD = "rest-api-key";
export const DEV_TO_METHODS = [DEV_TO_PUBLIC_METHOD, DEV_TO_API_KEY_METHOD] as const;

const NUMERIC_ARTICLE_ID_RE = /^[0-9]{1,15}$/;
const SAFE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const articleIdSchema = z.string().trim().regex(
  NUMERIC_ARTICLE_ID_RE,
  "Article ID must be a numeric DEV.to article ID (e.g. '5234801').",
);

const usernameSchema = z.string().trim().regex(
  SAFE_SLUG_RE,
  "Username must be a valid DEV.to username (letters, digits, '_' or '-').",
);

const tagSchema = z.string().trim().regex(
  SAFE_SLUG_RE,
  "Tag must be a valid DEV.to tag slug (letters, digits, '_' or '-').",
);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `dev_to_${name}`, title, description, risk, schema };
}

export const devToOperations = [
  operation(
    "list_articles",
    "List DEV.to articles",
    "List published DEV.to articles, optionally filtered by tag, author username, freshness state, or top-N-days window.",
    "read",
    z.object({
      tag: tagSchema.optional().describe("Optional tag slug to filter articles (e.g. 'typescript', 'ai')."),
      username: usernameSchema.optional().describe("Optional DEV.to author username to filter articles."),
      state: z.enum(["fresh", "rising", "all"]).optional().describe("Optional freshness filter ('fresh', 'rising', or 'all')."),
      top: z.number().int().min(1).max(3650).optional().describe("Optional lookback window in days for most-popular articles (e.g. 7)."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(30).optional().describe("Number of articles per page (1-30, default 10)."),
    }).strict(),
  ),
  operation(
    "get_article",
    "Get DEV.to article",
    "Fetch a single DEV.to article by numeric articleId, including full markdown body, tags, reactions, comments count, and author metadata.",
    "read",
    z.object({
      articleId: articleIdSchema.describe("Numeric DEV.to article ID (e.g. '5234801')."),
    }).strict(),
  ),
  operation(
    "list_tags",
    "List DEV.to tags",
    "List popular DEV.to topic tags sorted by popularity, including tag IDs, names, colors, and short summaries.",
    "read",
    z.object({
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(50).optional().describe("Number of tags per page (1-50, default 10)."),
    }).strict(),
  ),
  operation(
    "get_user",
    "Get DEV.to user",
    "Fetch public profile metadata for a DEV.to user by username (name, bio summary, join date, website, GitHub/Twitter handles).",
    "read",
    z.object({
      username: usernameSchema.describe("DEV.to username (e.g. 'ben')."),
    }).strict(),
  ),
  operation(
    "list_article_comments",
    "List DEV.to article comments",
    "List top-level comments (and nested replies) for a DEV.to article by numeric articleId.",
    "read",
    z.object({
      articleId: articleIdSchema.describe("Numeric DEV.to article ID (e.g. '5234801')."),
    }).strict(),
  ),
  operation(
    "list_podcast_episodes",
    "List DEV.to podcast episodes",
    "List published DEV.to podcast episodes, optionally filtered by podcast username.",
    "read",
    z.object({
      username: usernameSchema.optional().describe("Optional podcast username to filter episodes (e.g. 'codenewbiepod')."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
      perPage: z.number().int().min(1).max(30).optional().describe("Number of podcast episodes per page (1-30, default 10)."),
    }).strict(),
  ),
];

export const DEV_TO_TOOLS = devToOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function devToRisk(name: string): "read" | "write" | "destructive" {
  return devToOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(DEV_TO_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, devToRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: devToRisk(tool.name),
}]));

export function isCurrentDevToCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
    && current.versionHash === entry.versionHash
    && current.schemaHash === entry.schemaHash
    && current.riskLevel === entry.riskLevel,
  );
}

export function isDevToConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "dev-to"
    && (methodKey === DEV_TO_PUBLIC_METHOD || methodKey === DEV_TO_API_KEY_METHOD)
    && (url === DEV_TO_API_URL || url === `${DEV_TO_API_URL}/`);
}
