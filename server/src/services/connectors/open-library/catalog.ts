import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const OPEN_LIBRARY_API_URL = "https://openlibrary.org";
export const OPEN_LIBRARY_METHOD = "public-rest";

const nonEmptyText = z.string().trim().min(1).max(200);
const workIdSchema = z.string().trim().regex(/^OL[0-9]{1,20}W$/, "Work ID must match OL<digits>W (e.g. OL893414W).");
const authorIdSchema = z.string().trim().regex(/^OL[0-9]{1,20}A$/, "Author ID must match OL<digits>A (e.g. OL79034A).");
const subjectSchema = z.string().trim().regex(/^[a-z0-9_]{1,80}$/, "Subject must be lowercase letters, digits, or underscores (e.g. science_fiction).");
const isbnSchema = z.string().trim().regex(
  /^[0-9Xx\s-]{10,20}$/,
  "ISBN must be a valid 10- or 13-digit ISBN (hyphens or spaces allowed).",
).refine(
  (value) => /^(?:[0-9]{9}[0-9Xx]|[0-9]{13})$/.test(value.replace(/[-\s]/g, "")),
  "ISBN must contain exactly 10 or 13 valid ISBN digits.",
);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `open_library_${key}`, title, description, risk, schema };
}

export const openLibraryOperations = [
  operation(
    "search_books",
    "Search Open Library books",
    "Search the Open Library catalog by query, title, author, or subject with pagination and sorting.",
    "read",
    z.object({
      query: nonEmptyText.optional().describe("General search query."),
      title: nonEmptyText.optional().describe("Title filter."),
      author: nonEmptyText.optional().describe("Author name filter."),
      subject: nonEmptyText.optional().describe("Subject filter."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      limit: z.number().int().min(1).max(50).optional().describe("Results per page (default 10, max 50)."),
      sort: z.enum(["new", "old", "rating", "editions"]).optional().describe("Optional sort order."),
    }).strict().refine(
      (value) => Boolean(value.query || value.title || value.author || value.subject),
      { message: "Provide at least one of query, title, author, or subject." },
    ),
  ),
  operation(
    "search_authors",
    "Search Open Library authors",
    "Search Open Library author records by name to find author keys, birth/death dates, and top works.",
    "read",
    z.object({
      query: nonEmptyText.describe("Author search query."),
      offset: z.number().int().min(0).max(10000).optional().describe("Result offset (default 0)."),
      limit: z.number().int().min(1).max(50).optional().describe("Results per page (default 10, max 50)."),
    }).strict(),
  ),
  operation(
    "get_work",
    "Get Open Library work",
    "Retrieve full metadata, description, and subjects for a single Open Library work by work ID (e.g. OL893414W).",
    "read",
    z.object({
      workId: workIdSchema.describe("Open Library work ID (e.g. OL893414W)."),
    }).strict(),
  ),
  operation(
    "get_author",
    "Get Open Library author",
    "Retrieve biography, dates, and links for an Open Library author by author ID (e.g. OL79034A).",
    "read",
    z.object({
      authorId: authorIdSchema.describe("Open Library author ID (e.g. OL79034A)."),
    }).strict(),
  ),
  operation(
    "list_author_works",
    "List Open Library author works",
    "List works written by an Open Library author by author ID with pagination.",
    "read",
    z.object({
      authorId: authorIdSchema.describe("Open Library author ID (e.g. OL79034A)."),
      limit: z.number().int().min(1).max(50).optional().describe("Works per page (default 20, max 50)."),
      offset: z.number().int().min(0).max(10000).optional().describe("Result offset (default 0)."),
    }).strict(),
  ),
  operation(
    "lookup_isbn",
    "Look up book by ISBN",
    "Look up bibliographic details, authors, publisher, page count, and publish date for a 10- or 13-digit ISBN.",
    "read",
    z.object({
      isbn: isbnSchema.describe("10- or 13-digit ISBN (hyphens allowed)."),
    }).strict(),
  ),
  operation(
    "get_subject",
    "Browse Open Library subject",
    "List works and work counts under an Open Library subject slug (e.g. science_fiction).",
    "read",
    z.object({
      subject: subjectSchema.describe("Lowercase subject slug (e.g. science_fiction)."),
      limit: z.number().int().min(1).max(50).optional().describe("Works per page (default 12, max 50)."),
      offset: z.number().int().min(0).max(10000).optional().describe("Result offset (default 0)."),
    }).strict(),
  ),
];

export const OPEN_LIBRARY_TOOLS = openLibraryOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function openLibraryRisk(name: string): "read" | "write" | "destructive" {
  return openLibraryOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(OPEN_LIBRARY_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, openLibraryRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: openLibraryRisk(tool.name),
}]));

export function isCurrentOpenLibraryCatalogEntry(entry: {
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

export function isOpenLibraryConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "open-library"
    && connection.config.connectionMethodKey === OPEN_LIBRARY_METHOD
    && (connection.config.url === OPEN_LIBRARY_API_URL || connection.config.url === `${OPEN_LIBRARY_API_URL}/`);
}
