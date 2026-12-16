import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TMDB_API_URL = "https://api.themoviedb.org/3";
export const TMDB_METHOD = "rest-api-key";

const positiveId = z.number().int().min(1).max(100_000_000);
const queryText = z.string().trim().min(1).max(256);
const languageCode = z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/, "BCP-47 language code (e.g. 'en-US').").optional();
const pageNumber = z.number().int().min(1).max(500).optional();
const yearParam = z.number().int().min(1870).max(2100).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `tmdb_${name}`, title, description, risk, schema };
}

export const tmdbOperations = [
  operation(
    "search_movies",
    "Search TMDB movies",
    "Search The Movie Database (TMDB) for movies by title with optional release year, language, and pagination.",
    "read",
    z.object({
      query: queryText.describe("Movie title search query."),
      year: yearParam.describe("Optional release year filter (e.g. 2010)."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
      includeAdult: z.boolean().optional().describe("Include adult titles (default false)."),
      page: pageNumber.describe("Result page number (1–500, default 1)."),
    }).strict(),
  ),
  operation(
    "search_tv",
    "Search TMDB TV shows",
    "Search The Movie Database (TMDB) for TV series by name with optional first air year, language, and pagination.",
    "read",
    z.object({
      query: queryText.describe("TV series search query."),
      firstAirDateYear: yearParam.describe("Optional first air year filter."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
      includeAdult: z.boolean().optional().describe("Include adult titles (default false)."),
      page: pageNumber.describe("Result page number (1–500, default 1)."),
    }).strict(),
  ),
  operation(
    "search_people",
    "Search TMDB people",
    "Search The Movie Database (TMDB) for actors, directors, and crew members by name.",
    "read",
    z.object({
      query: queryText.describe("Person name search query."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
      includeAdult: z.boolean().optional().describe("Include adult profiles (default false)."),
      page: pageNumber.describe("Result page number (1–500, default 1)."),
    }).strict(),
  ),
  operation(
    "get_movie",
    "Get TMDB movie details",
    "Return detailed metadata (title, overview, genres, runtime, budget, revenue, release date, ratings, IMDb ID) for a movie by TMDB ID.",
    "read",
    z.object({
      movieId: positiveId.describe("Numeric TMDB movie ID (e.g. 550)."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
    }).strict(),
  ),
  operation(
    "get_tv_show",
    "Get TMDB TV show details",
    "Return detailed metadata (name, overview, genres, seasons, episodes, networks, status, ratings) for a TV show by TMDB ID.",
    "read",
    z.object({
      tvId: positiveId.describe("Numeric TMDB TV show ID (e.g. 1399)."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
    }).strict(),
  ),
  operation(
    "get_person",
    "Get TMDB person details",
    "Return biographical metadata (name, department, biography, birthday, place of birth, IMDb ID) for a person by TMDB ID.",
    "read",
    z.object({
      personId: positiveId.describe("Numeric TMDB person ID."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
    }).strict(),
  ),
  operation(
    "get_trending",
    "Get trending movies, TV shows, or people",
    "Return daily or weekly trending movies, TV shows, people, or all media on TMDB.",
    "read",
    z.object({
      mediaType: z.enum(["all", "movie", "tv", "person"]).describe("Media category to retrieve."),
      timeWindow: z.enum(["day", "week"]).describe("Trending window ('day' or 'week')."),
      language: languageCode.describe("Optional BCP-47 language code (default: 'en-US')."),
      page: pageNumber.describe("Result page number (1–500, default 1)."),
    }).strict(),
  ),
];

export const TMDB_TOOLS = tmdbOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function tmdbRisk(name: string): "read" | "write" | "destructive" {
  return tmdbOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(TMDB_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, tmdbRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: tmdbRisk(tool.name),
}]));

export function isCurrentTmdbCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isTmdbConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "tmdb"
    && connection.config.connectionMethodKey === TMDB_METHOD
    && (connection.config.url === TMDB_API_URL || connection.config.url === `${TMDB_API_URL}/`);
}
