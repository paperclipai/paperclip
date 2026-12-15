import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const UNSPLASH_API_URL = "https://api.unsplash.com";
export const UNSPLASH_METHOD = "rest-api-key";

const nonEmptyText = z.string().trim().min(1).max(200);
const safeSegment = z.string().trim().regex(/^[A-Za-z0-9_-]{1,80}$/, "Identifier must be a single safe path segment.");
const pageParam = z.number().int().min(1).max(1000).optional();
const perPageParam = z.number().int().min(1).max(30).optional();
const orientationParam = z.enum(["landscape", "portrait", "squarish"]).optional();
const colorParam = z.enum([
  "black_and_white",
  "black",
  "white",
  "yellow",
  "orange",
  "red",
  "purple",
  "magenta",
  "green",
  "teal",
  "blue",
]).optional();

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `unsplash_${key}`, title, description, risk, schema };
}

export const unsplashOperations = [
  operation(
    "search_photos",
    "Search Unsplash photos",
    "Search Unsplash photos by keyword with optional orientation, color, sort order, and pagination.",
    "read",
    z.object({
      query: nonEmptyText.describe("Search terms."),
      page: pageParam.describe("Page number (default 1)."),
      perPage: perPageParam.describe("Photos per page (default 10, max 30)."),
      orderBy: z.enum(["relevant", "latest"]).optional().describe("Sort order (default relevant)."),
      orientation: orientationParam.describe("Filter by photo orientation."),
      color: colorParam.describe("Filter by dominant color."),
      contentFilter: z.enum(["low", "high"]).optional().describe("Content safety filter."),
    }).strict(),
  ),
  operation(
    "get_photo",
    "Get Unsplash photo",
    "Retrieve full metadata, image URLs, dimensions, and photographer attribution for a single Unsplash photo by ID.",
    "read",
    z.object({
      id: safeSegment.describe("Unsplash photo ID."),
    }).strict(),
  ),
  operation(
    "get_random_photo",
    "Get random Unsplash photo",
    "Fetch one or more random Unsplash photos optionally filtered by query, topics, collections, or orientation.",
    "read",
    z.object({
      query: nonEmptyText.optional().describe("Limit selection to photos matching a search term."),
      topics: nonEmptyText.optional().describe("Comma-separated topic IDs."),
      collections: nonEmptyText.optional().describe("Comma-separated collection IDs."),
      orientation: orientationParam.describe("Filter by photo orientation."),
      count: z.number().int().min(1).max(10).optional().describe("Number of random photos to return (default 1, max 10)."),
    }).strict(),
  ),
  operation(
    "list_photos",
    "List editorial Unsplash photos",
    "List photos from the Unsplash editorial feed ordered by latest, oldest, or popular.",
    "read",
    z.object({
      page: pageParam.describe("Page number (default 1)."),
      perPage: perPageParam.describe("Photos per page (default 10, max 30)."),
      orderBy: z.enum(["latest", "oldest", "popular"]).optional().describe("Feed ordering (default latest)."),
    }).strict(),
  ),
  operation(
    "search_collections",
    "Search Unsplash collections",
    "Search curated Unsplash photo collections by keyword.",
    "read",
    z.object({
      query: nonEmptyText.describe("Collection search terms."),
      page: pageParam.describe("Page number (default 1)."),
      perPage: perPageParam.describe("Collections per page (default 10, max 30)."),
    }).strict(),
  ),
  operation(
    "list_topics",
    "List Unsplash topics",
    "List curated Unsplash photography topics with photo counts and slugs.",
    "read",
    z.object({
      page: pageParam.describe("Page number (default 1)."),
      perPage: perPageParam.describe("Topics per page (default 10, max 30)."),
      orderBy: z.enum(["featured", "latest", "oldest", "position"]).optional().describe("Topic ordering (default position)."),
    }).strict(),
  ),
  operation(
    "get_user_photos",
    "List Unsplash user photos",
    "List public photos uploaded by a specific Unsplash photographer username.",
    "read",
    z.object({
      username: safeSegment.describe("Unsplash username (without leading @)."),
      page: pageParam.describe("Page number (default 1)."),
      perPage: perPageParam.describe("Photos per page (default 10, max 30)."),
      orderBy: z.enum(["latest", "oldest", "popular"]).optional().describe("Photo ordering (default latest)."),
      orientation: orientationParam.describe("Filter by photo orientation."),
    }).strict(),
  ),
];

export const UNSPLASH_TOOLS = unsplashOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function unsplashRisk(name: string): "read" | "write" | "destructive" {
  return unsplashOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(UNSPLASH_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, unsplashRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: unsplashRisk(tool.name),
}]));

export function isCurrentUnsplashCatalogEntry(entry: {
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

export function isUnsplashConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "unsplash"
    && connection.config.connectionMethodKey === UNSPLASH_METHOD
    && (connection.config.url === UNSPLASH_API_URL || connection.config.url === `${UNSPLASH_API_URL}/`);
}
