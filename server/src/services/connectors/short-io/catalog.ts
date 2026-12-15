import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SHORT_IO_API_URL = "https://api.short.io";
export const SHORT_IO_METHOD = "rest-api-key";

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const HTTP_URL_RE = /^https?:\/\/[^\s/$.?#].[^\s]*$/i;
const PATH_SLUG_RE = /^[A-Za-z0-9._~/-]{1,128}$/;
const LINK_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

const domainSchema = z.string().trim().regex(DOMAIN_RE, "Invalid Short.io domain hostname");
const httpUrlSchema = z.string().trim().max(2048).regex(HTTP_URL_RE, "URL must start with http:// or https://");
const linkIdSchema = z.string().trim().regex(LINK_ID_RE, "Invalid Short.io linkId");
const slugSchema = z
  .string()
  .trim()
  .regex(PATH_SLUG_RE, "Invalid link path slug")
  .refine((val) => !val.includes(".."), "Path slug must not contain '..'");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `short_io_${name}`, title, description, risk, schema };
}

export const shortIoOperations = [
  operation(
    "list_domains",
    "List Short.io domains",
    "List branded domains configured in the connected Short.io account, including domain IDs and hostnames.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_links",
    "List Short.io links",
    "List short links for a Short.io domain ID with optional page size and cursor pagination.",
    "read",
    z.object({
      domainId: z.number().int().positive().describe("Numeric Short.io domain ID from short_io_list_domains."),
      limit: z.number().int().min(1).max(150).optional().describe("Maximum links per page (1-150)."),
      pageToken: z.string().trim().min(1).max(512).optional().describe("Pagination cursor returned as nextPageToken from a previous call."),
    }).strict(),
  ),
  operation(
    "expand_link",
    "Expand Short.io link",
    "Resolve a branded Short.io domain and path slug to its full link metadata and destination URL.",
    "read",
    z.object({
      domain: domainSchema.describe("Branded Short.io domain hostname (for example, example.s.gy)."),
      path: slugSchema.describe("Short link path slug (without leading slash)."),
    }).strict(),
  ),
  operation(
    "get_link_by_original_url",
    "Find Short.io link by original URL",
    "Look up an existing Short.io link on a domain by its exact destination originalURL.",
    "read",
    z.object({
      domain: domainSchema.describe("Branded Short.io domain hostname."),
      originalURL: httpUrlSchema.describe("Exact destination URL to look up."),
    }).strict(),
  ),
  operation(
    "create_link",
    "Create Short.io link",
    "Create a new branded short link on a Short.io domain with an optional custom path, title, and tags.",
    "write",
    z.object({
      domain: domainSchema.describe("Branded Short.io domain hostname."),
      originalURL: httpUrlSchema.describe("Destination HTTP/HTTPS URL."),
      path: slugSchema.optional().describe("Optional custom short path slug."),
      title: z.string().trim().min(1).max(200).optional().describe("Optional link title."),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Optional tags for categorizing the link."),
      allowDuplicates: z.boolean().optional().describe("Allow creating a duplicate short link for the same originalURL (default false)."),
    }).strict(),
  ),
  operation(
    "update_link",
    "Update Short.io link",
    "Update an existing Short.io link's destination URL, custom path, title, tags, or archived state by linkId.",
    "write",
    z.object({
      linkId: linkIdSchema.describe("Short.io link ID (idString)."),
      originalURL: httpUrlSchema.optional().describe("Updated destination URL."),
      path: slugSchema.optional().describe("Updated short path slug."),
      title: z.string().trim().min(1).max(200).optional().describe("Updated link title."),
      tags: z.array(z.string().trim().min(1).max(64)).max(20).optional().describe("Updated tags list."),
      archived: z.boolean().optional().describe("Archive (true) or unarchive (false) the link."),
    }).strict(),
  ),
  operation(
    "archive_link",
    "Archive Short.io link",
    "Archive an existing Short.io link by linkId without permanently deleting it.",
    "write",
    z.object({
      linkId: linkIdSchema.describe("Short.io link ID (idString) to archive."),
    }).strict(),
  ),
];

export const SHORT_IO_TOOLS = shortIoOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function shortIoRisk(name: string): "read" | "write" | "destructive" {
  return shortIoOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  SHORT_IO_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, shortIoRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: shortIoRisk(tool.name),
    },
  ]),
);

export function isCurrentShortIoCatalogEntry(entry: {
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

export function isShortIoConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "short-io" &&
    connection.config.connectionMethodKey === SHORT_IO_METHOD &&
    (connection.config.url === SHORT_IO_API_URL || connection.config.url === `${SHORT_IO_API_URL}/`)
  );
}
