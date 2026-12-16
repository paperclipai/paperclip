import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const GIPHY_API_URL = "https://api.giphy.com/v1";
export const GIPHY_METHOD = "rest-api-key";

const limitSchema = z.number().int().min(1).max(50).optional().describe("Maximum results to return (1-50).");
const offsetSchema = z.number().int().min(0).max(4999).optional().describe("Pagination offset (0-4999).");
const ratingSchema = z.enum(["g", "pg", "pg-13", "r"]).optional().describe("Content rating filter (g, pg, pg-13, r).");
const langSchema = z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/).optional().describe("Optional ISO 639-1 language code (for example en).");
const gifIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).describe("GIPHY GIF identifier.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `giphy_${name}`, title, description, risk, schema };
}

export const giphyOperations = [
  operation(
    "search_gifs",
    "Search GIFs",
    "Search GIPHY's GIF library by keyword with optional rating, language, limit, and offset.",
    "read",
    z.object({
      q: z.string().min(1).max(200).describe("Search query string."),
      limit: limitSchema,
      offset: offsetSchema,
      rating: ratingSchema,
      lang: langSchema,
    }).strict(),
  ),
  operation(
    "trending_gifs",
    "Get trending GIFs",
    "List currently trending GIFs on GIPHY with optional rating, limit, and offset.",
    "read",
    z.object({
      limit: limitSchema,
      offset: offsetSchema,
      rating: ratingSchema,
    }).strict(),
  ),
  operation(
    "get_gif",
    "Get GIF by ID",
    "Fetch metadata and media URLs for a specific GIPHY GIF by its ID.",
    "read",
    z.object({
      gifId: gifIdSchema,
    }).strict(),
  ),
  operation(
    "search_stickers",
    "Search stickers",
    "Search GIPHY's sticker library by keyword with optional rating, language, limit, and offset.",
    "read",
    z.object({
      q: z.string().min(1).max(200).describe("Search query string."),
      limit: limitSchema,
      offset: offsetSchema,
      rating: ratingSchema,
      lang: langSchema,
    }).strict(),
  ),
  operation(
    "trending_stickers",
    "Get trending stickers",
    "List currently trending stickers on GIPHY with optional rating, limit, and offset.",
    "read",
    z.object({
      limit: limitSchema,
      offset: offsetSchema,
      rating: ratingSchema,
    }).strict(),
  ),
  operation(
    "trending_searches",
    "Get trending search terms",
    "Return the current list of trending search terms on GIPHY.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_categories",
    "List GIF categories",
    "List GIPHY's top-level GIF categories and subcategories.",
    "read",
    z.object({}).strict(),
  ),
];

export const GIPHY_TOOLS = giphyOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function giphyRisk(name: string): "read" | "write" | "destructive" {
  return giphyOperations.find(entry => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(GIPHY_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, giphyRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: giphyRisk(tool.name),
}]));

export function isCurrentGiphyCatalogEntry(entry: {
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

export function isGiphyConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "giphy"
    && connection.config.connectionMethodKey === GIPHY_METHOD
    && (connection.config.url === GIPHY_API_URL || connection.config.url === `${GIPHY_API_URL}/`);
}
