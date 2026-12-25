import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const OPENALEX_DEFAULT_URL = "https://api.openalex.org";
export const OPENALEX_METHOD = "rest-public";

const pageSchema = z.number().int().min(1).max(200).optional().describe("1-based page number (1-200, default 1).");
const perPageSchema = z.number().int().min(1).max(50).optional().describe("Results per page (1-50, default 10).");
const workIdSchema = z
  .string()
  .trim()
  .regex(/^W\d{1,20}$/, "Work ID must be an OpenAlex work ID such as W4407759090.");

function operation(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
) {
  return { name: `openalex_${name}`, title, description, risk: "read" as const, schema };
}

export const openalexOperations = [
  operation(
    "search_works",
    "Search scholarly works",
    "Search academic papers, books, and datasets in OpenAlex with optional filtering, sorting, and pagination.",
    z.object({
      search: z.string().trim().min(1, "Search query is required.").max(300).describe("Search query string."),
      publicationYear: z.number().int().min(1800).max(2100).optional().describe("Optional exact publication year filter."),
      openAccessOnly: z.boolean().optional().describe("Restrict results to open-access works."),
      sort: z.enum(["relevance_score:desc", "cited_by_count:desc", "publication_date:desc"]).optional().describe("Sort order."),
      page: pageSchema,
      perPage: perPageSchema,
    }).strict(),
  ),
  operation(
    "get_work",
    "Get scholarly work details",
    "Retrieve a metadata summary for a single OpenAlex work by its OpenAlex ID (e.g. W4407759090), including up to ten authors.",
    z.object({
      workId: workIdSchema.describe("OpenAlex work ID (e.g. W4407759090)."),
    }).strict(),
  ),
  operation(
    "search_authors",
    "Search academic authors",
    "Search researchers and authors in OpenAlex with citation counts, h-index, and affiliation summaries.",
    z.object({
      search: z.string().trim().min(1, "Search query is required.").max(200).describe("Author name query."),
      page: pageSchema,
      perPage: perPageSchema,
    }).strict(),
  ),
  operation(
    "search_institutions",
    "Search research institutions",
    "Search universities, labs, and research institutions in OpenAlex with optional country code filtering.",
    z.object({
      search: z.string().trim().min(1, "Search query is required.").max(200).describe("Institution name query."),
      countryCode: z.string().trim().toUpperCase().regex(/^[A-Z]{2}$/, "Country code must be a 2-letter ISO-3166 code (e.g. US, GB).").optional().describe("Optional 2-letter country code filter."),
      page: pageSchema,
      perPage: perPageSchema,
    }).strict(),
  ),
  operation(
    "search_topics",
    "Search research topics",
    "Search scholarly research topics, fields, and domains in OpenAlex.",
    z.object({
      search: z.string().trim().min(1, "Search query is required.").max(200).describe("Topic query string."),
      page: pageSchema,
      perPage: perPageSchema,
    }).strict(),
  ),
] as const;

export type OpenAlexOperationName = (typeof openalexOperations)[number]["name"];

export const openalexOperationByName = new Map<string, (typeof openalexOperations)[number]>(
  openalexOperations.map((op) => [op.name, op]),
);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const OPENALEX_TOOLS = openalexOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

export function openalexRisk(name: string): "read" {
  if (!openalexOperationByName.has(name)) {
    throw new Error(`Unknown OpenAlex tool: ${name}`);
  }
  return "read";
}

const HASHES = new Map(
  OPENALEX_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, "read"),
      schemaHash: stableHash(tool.inputSchema),
    },
  ]),
);

export function isCurrentOpenAlexCatalogEntry(entry: {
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
