import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WIKIPEDIA_DEFAULT_URL = "https://en.wikipedia.org";
export const WIKIPEDIA_METHOD = "rest-public";

const pageTitleSchema = z
  .string()
  .trim()
  .min(1, "Page title is required.")
  .max(255, "Page title must be at most 255 characters.")
  .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), "Page title must not contain control characters.")
  .refine(
    (value) => value !== "." && value !== ".." && !value.includes("..") && !value.includes("/") && !value.includes("\\"),
    "Page title must not contain path traversal segments or slashes.",
  );

const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function operation(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
) {
  return { name: `wikipedia_${name}`, title, description, risk: "read" as const, schema };
}

export const wikipediaOperations = [
  operation(
    "search_pages",
    "Search Wikipedia pages",
    "Search English Wikipedia articles by keyword with offset pagination and plain-text snippets.",
    z.object({
      query: z.string().trim().min(1, "Search query is required.").max(300).describe("Search query string."),
      offset: z.number().int().min(0).max(10_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum results to return (1-50, default 10)."),
    }).strict(),
  ),
  operation(
    "get_page_summary",
    "Get Wikipedia page summary",
    "Retrieve the concise summary, short description, Wikidata ID, canonical URL, and thumbnail for an English Wikipedia page.",
    z.object({
      title: pageTitleSchema.describe("Wikipedia article title (e.g. Paper clip, OpenAI)."),
    }).strict(),
  ),
  operation(
    "get_page_extract",
    "Get Wikipedia plain-text extract",
    "Retrieve plain-text article content (or lead section) for an English Wikipedia page with automatic redirect resolution.",
    z.object({
      title: pageTitleSchema.describe("Wikipedia article title."),
      introOnly: z.boolean().optional().describe("Return only the lead introduction section (default false)."),
      maxChars: z.number().int().min(100).max(12_000).optional().describe("Maximum plain-text characters to return (100-12000, default 4000)."),
    }).strict(),
  ),
  operation(
    "get_on_this_day",
    "Get On This Day historical feed",
    "Retrieve historical events, births, deaths, holidays, or curated highlights for a calendar month and day from Wikipedia.",
    z.object({
      type: z.enum(["selected", "events", "births", "deaths", "holidays"]).optional().describe("Feed category (default selected)."),
      month: z.number().int().min(1).max(12).describe("Calendar month (1-12)."),
      day: z.number().int().min(1).max(31).describe("Calendar day of the month (1-31)."),
      offset: z.number().int().min(0).max(1_000).optional().describe("Pagination offset (default 0)."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum items to return (1-50, default 10)."),
    }).strict().refine(
      (data) => data.day <= (DAYS_IN_MONTH[data.month] ?? 0),
      "Day is out of range for the specified calendar month.",
    ),
  ),
] as const;

export type WikipediaOperationName = (typeof wikipediaOperations)[number]["name"];

export const wikipediaOperationByName = new Map<string, (typeof wikipediaOperations)[number]>(
  wikipediaOperations.map((op) => [op.name, op]),
);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const WIKIPEDIA_TOOLS = wikipediaOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

export function wikipediaRisk(name: string): "read" {
  if (!wikipediaOperationByName.has(name)) {
    throw new Error(`Unknown Wikipedia tool: ${name}`);
  }
  return "read";
}

const HASHES = new Map(
  WIKIPEDIA_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, "read"),
      schemaHash: stableHash(tool.inputSchema),
    },
  ]),
);

export function isCurrentWikipediaCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.riskLevel === "read" &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash
  );
}
