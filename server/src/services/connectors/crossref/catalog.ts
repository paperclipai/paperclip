import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export interface CrossrefToolDescriptor {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations: { readonly readOnlyHint: boolean; readonly destructiveHint: boolean };
}

export const CROSSREF_BASE_URL = "https://api.crossref.org";
export const CROSSREF_MAX_OFFSET = 10_000;

export const CROSSREF_SORT_VALUES = [
  "relevance",
  "published",
  "is-referenced-by-count",
  "created",
  "updated",
] as const;

export const CROSSREF_ORDER_VALUES = ["asc", "desc"] as const;

export interface CrossrefOperation {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly risk: "read";
  readonly schema: z.ZodTypeAny;
  readonly inputSchema: Record<string, unknown>;
}

const searchWorksSchema = z.object({
  query: z.string().trim().min(1).max(300),
  rows: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(CROSSREF_MAX_OFFSET).optional(),
  filter: z.string().trim().min(1).max(300).optional(),
  sort: z.enum(CROSSREF_SORT_VALUES).optional(),
  order: z.enum(CROSSREF_ORDER_VALUES).optional(),
}).strict();

const getWorkSchema = z.object({
  doi: z.string().trim().min(5).max(200),
}).strict();

const searchJournalsSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  rows: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(CROSSREF_MAX_OFFSET).optional(),
}).strict();

const searchFundersSchema = z.object({
  query: z.string().trim().min(1).max(200).optional(),
  rows: z.number().int().min(1).max(50).optional(),
  offset: z.number().int().min(0).max(CROSSREF_MAX_OFFSET).optional(),
}).strict();

export const CROSSREF_OPERATIONS: readonly CrossrefOperation[] = [
  {
    name: "crossref_search_works",
    title: "Search Crossref works",
    description: "Search scholarly articles, books, preprints, and datasets indexed in Crossref by keyword, with optional filters and sorting.",
    risk: "read",
    schema: searchWorksSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          description: "Bibliographic search query (title, topic, author, or keywords).",
        },
        rows: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Number of works to return (1-50, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: CROSSREF_MAX_OFFSET,
          description: "Result offset for pagination (0-10000).",
        },
        filter: {
          type: "string",
          minLength: 1,
          maxLength: 300,
          description: "Comma-separated Crossref filter expressions, e.g. type:journal-article,from-pub-date:2024.",
        },
        sort: {
          type: "string",
          enum: [...CROSSREF_SORT_VALUES],
          description: "Sort field (relevance, published, is-referenced-by-count, created, updated).",
        },
        order: {
          type: "string",
          enum: [...CROSSREF_ORDER_VALUES],
          description: "Sort direction (asc or desc).",
        },
      },
    },
  },
  {
    name: "crossref_get_work",
    title: "Get Crossref work by DOI",
    description: "Retrieve detailed bibliographic metadata, authors, publication date, citation count, and abstract for a single scholarly work by DOI.",
    risk: "read",
    schema: getWorkSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["doi"],
      properties: {
        doi: {
          type: "string",
          minLength: 5,
          maxLength: 200,
          description: "Digital Object Identifier, e.g. 10.1038/nature14539 or https://doi.org/10.1038/nature14539.",
        },
      },
    },
  },
  {
    name: "crossref_search_journals",
    title: "Search Crossref journals",
    description: "Search academic journals indexed in Crossref by title or keyword, returning publishers, ISSNs, and indexed DOI counts.",
    risk: "read",
    schema: searchJournalsSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Optional journal title or keyword query.",
        },
        rows: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Number of journals to return (1-50, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: CROSSREF_MAX_OFFSET,
          description: "Result offset for pagination (0-10000).",
        },
      },
    },
  },
  {
    name: "crossref_search_funders",
    title: "Search Crossref funders",
    description: "Search research funding organizations in the Open Funder Registry by name or keyword.",
    risk: "read",
    schema: searchFundersSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          description: "Optional funder name or keyword query.",
        },
        rows: {
          type: "integer",
          minimum: 1,
          maximum: 50,
          description: "Number of funders to return (1-50, default 10).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: CROSSREF_MAX_OFFSET,
          description: "Result offset for pagination (0-10000).",
        },
      },
    },
  },
];

export const CROSSREF_OPERATIONS_BY_NAME: ReadonlyMap<string, CrossrefOperation> = new Map(
  CROSSREF_OPERATIONS.map((op) => [op.name, op]),
);

export function buildCrossrefToolDescriptors(): CrossrefToolDescriptor[] {
  return CROSSREF_OPERATIONS.map((operation) => ({
    name: operation.name,
    title: operation.title,
    description: operation.description,
    inputSchema: operation.inputSchema,
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
    },
  }));
}

export const CROSSREF_TOOLS = buildCrossrefToolDescriptors();

const currentContracts = new Map(
  CROSSREF_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, "read"),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: "read",
    },
  ]),
);

export function isCurrentCrossrefCatalogEntry(entry: {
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
