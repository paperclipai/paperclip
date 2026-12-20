import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ZENODO_API_URL = "https://zenodo.org/api";
export const ZENODO_PUBLIC_METHOD = "rest-public";
export const ZENODO_API_KEY_METHOD = "rest-api-key";
export const ZENODO_METHODS = [ZENODO_PUBLIC_METHOD, ZENODO_API_KEY_METHOD] as const;

const NUMERIC_RECORD_ID_RE = /^[0-9]{1,20}$/;
const SAFE_COMMUNITY_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const recordIdSchema = z.string().trim().regex(
  NUMERIC_RECORD_ID_RE,
  "Record ID must be a numeric Zenodo record ID (e.g. '25143008').",
);

const communityIdSchema = z.string().trim().min(1).max(128).refine(
  (value) => SAFE_COMMUNITY_ID_RE.test(value) && !value.includes(".."),
  "Community ID must be a valid Zenodo community slug or UUID without path traversal.",
);

const optionalQuery = z.string().trim().min(1).max(500).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `zenodo_${name}`, title, description, risk, schema };
}

export const zenodoOperations = [
  operation(
    "search_records",
    "Search Zenodo records",
    "Search public Zenodo research records (publications, datasets, software, posters, presentations) by query with optional type, access right, community, sort, and pagination filters.",
    "read",
    z.object({
      q: optionalQuery.describe("Search query string (Lucene/Elastic syntax supported, e.g. 'transformer')."),
      size: z.number().int().min(1).max(100).optional().describe("Maximum records to return (1-100, default 10)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      sort: z.enum(["bestmatch", "mostrecent", "-mostrecent", "mostviewed", "-mostviewed"]).optional().describe("Sort order."),
      type: z.enum(["publication", "poster", "presentation", "dataset", "image", "video", "software", "lesson", "physicalobject", "other"]).optional().describe("Filter by resource type."),
      accessRight: z.enum(["open", "embargoed", "restricted", "closed"]).optional().describe("Filter by access right."),
      communities: communityIdSchema.optional().describe("Optional Zenodo community slug to restrict search."),
      allVersions: z.boolean().optional().describe("When true, include all versions of matching records."),
    }).strict(),
  ),
  operation(
    "get_record",
    "Get Zenodo record",
    "Retrieve full metadata, DOI, creators, license, files, and download/view statistics for a Zenodo record by numeric recordId.",
    "read",
    z.object({
      recordId: recordIdSchema.describe("Numeric Zenodo record ID (e.g. '25143008')."),
    }).strict(),
  ),
  operation(
    "search_communities",
    "Search Zenodo communities",
    "Search Zenodo research communities by keyword with optional sorting and pagination.",
    "read",
    z.object({
      q: optionalQuery.describe("Search query text (e.g. 'cern')."),
      size: z.number().int().min(1).max(100).optional().describe("Maximum communities to return (1-100, default 10)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      sort: z.enum(["bestmatch", "newest", "oldest"]).optional().describe("Sort order."),
    }).strict(),
  ),
  operation(
    "get_community",
    "Get Zenodo community",
    "Retrieve metadata and description for a Zenodo community by slug or UUID.",
    "read",
    z.object({
      communityId: communityIdSchema.describe("Zenodo community slug or UUID (e.g. 'zenodo')."),
    }).strict(),
  ),
  operation(
    "list_community_records",
    "List community records",
    "List or search published records belonging to a specific Zenodo community.",
    "read",
    z.object({
      communityId: communityIdSchema.describe("Zenodo community slug or UUID."),
      q: optionalQuery.describe("Optional search query within the community."),
      size: z.number().int().min(1).max(100).optional().describe("Maximum records to return (1-100, default 10)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
      sort: z.enum(["bestmatch", "mostrecent", "-mostrecent", "mostviewed", "-mostviewed"]).optional().describe("Sort order."),
    }).strict(),
  ),
  operation(
    "search_licenses",
    "Search Zenodo licenses",
    "Search Zenodo's open-access license vocabulary (SPDX IDs, titles, URLs).",
    "read",
    z.object({
      q: optionalQuery.describe("Optional license search query (e.g. 'mit', 'cc-by')."),
      size: z.number().int().min(1).max(100).optional().describe("Maximum licenses to return (1-100, default 20)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
    }).strict(),
  ),
];

export const ZENODO_TOOLS = zenodoOperations.map(({ name, title, description, risk, schema }) => ({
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

export function zenodoRisk(name: string): "read" | "write" | "destructive" {
  return zenodoOperations.find((operation) => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(ZENODO_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, zenodoRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: zenodoRisk(tool.name),
}]));

export function isCurrentZenodoCatalogEntry(entry: {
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

export function isZenodoConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "zenodo"
    && (methodKey === ZENODO_PUBLIC_METHOD || methodKey === ZENODO_API_KEY_METHOD)
    && (url === ZENODO_API_URL || url === `${ZENODO_API_URL}/`);
}
