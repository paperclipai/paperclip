import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const REBRANDLY_API_URL = "https://api.rebrandly.com/v1";
export const REBRANDLY_METHOD = "rest-api-key";

const safeId = z.string().trim().regex(/^[a-zA-Z0-9_-]{4,64}$/, "Must be a valid Rebrandly identifier.");
const httpUrl = z.string().trim().url().max(2048).refine(
  (u) => u.startsWith("http://") || u.startsWith("https://"),
  "Destination URL must use http:// or https://.",
);
const domainName = z.string().trim().regex(/^[a-zA-Z0-9.-]{3,253}$/, "Must be a valid domain name.");
const slashtag = z.string().trim().regex(/^[a-zA-Z0-9._-]{1,64}$/, "Slashtag may contain letters, numbers, '.', '_', or '-'.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `rebrandly_${name}`, title, description, risk, schema };
}

export const rebrandlyOperations = [
  operation(
    "get_account",
    "Get Rebrandly account",
    "Return the authenticated Rebrandly account's ID, username, email, full name, and subscription summary.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_links",
    "List branded links",
    "List branded short links in Rebrandly with optional domain, slashtag, sort order, and cursor pagination.",
    "read",
    z.object({
      domainId: safeId.optional().describe("Filter by domain ID."),
      domainFullName: domainName.optional().describe("Filter by domain full name (e.g. 'rebrand.ly')."),
      slashtag: slashtag.optional().describe("Filter by exact slashtag."),
      orderBy: z.enum(["createdAt", "title", "slashtag"]).optional().describe("Sort field."),
      orderDir: z.enum(["asc", "desc"]).optional().describe("Sort direction."),
      last: safeId.optional().describe("Last link ID from previous page for cursor pagination."),
      limit: z.number().int().min(1).max(25).optional().describe("Maximum links to return (1–25, default 25)."),
    }).strict(),
  ),
  operation(
    "get_link",
    "Get branded link details",
    "Return full metadata (destination, short URL, slashtag, title, click count, domain, status) for a Rebrandly link by ID.",
    "read",
    z.object({
      linkId: safeId.describe("Rebrandly link ID."),
    }).strict(),
  ),
  operation(
    "count_links",
    "Count branded links",
    "Return the total number of branded links matching optional domain or favourite filters.",
    "read",
    z.object({
      domainId: safeId.optional().describe("Optional domain ID filter."),
      favourite: z.boolean().optional().describe("Filter by favourite flag."),
    }).strict(),
  ),
  operation(
    "list_domains",
    "List branded domains",
    "List available branded domains (including rebrand.ly and custom domains) in the Rebrandly account.",
    "read",
    z.object({
      active: z.boolean().optional().describe("Filter by active status."),
      last: safeId.optional().describe("Last domain ID from previous page."),
      limit: z.number().int().min(1).max(25).optional().describe("Maximum domains to return (1–25)."),
    }).strict(),
  ),
  operation(
    "list_workspaces",
    "List Rebrandly workspaces",
    "List workspaces accessible to the connected Rebrandly account with link, domain, and teammate counts.",
    "read",
    z.object({
      last: safeId.optional().describe("Last workspace ID from previous page."),
      limit: z.number().int().min(1).max(25).optional().describe("Maximum workspaces to return (1–25)."),
    }).strict(),
  ),
  operation(
    "create_link",
    "Create branded short link",
    "Create a new branded short link in Rebrandly pointing to a destination URL, with optional custom slashtag, title, and domain.",
    "write",
    z.object({
      destination: httpUrl.describe("Target destination URL (http:// or https://)."),
      title: z.string().trim().min(1).max(255).optional().describe("Human-readable link title."),
      slashtag: slashtag.optional().describe("Custom slashtag (auto-generated if omitted)."),
      domainId: safeId.optional().describe("Branded domain ID (defaults to rebrand.ly)."),
      domainFullName: domainName.optional().describe("Branded domain full name (e.g. 'rebrand.ly')."),
    }).strict(),
  ),
  operation(
    "update_link",
    "Update branded short link",
    "Update an existing Rebrandly link's title, destination URL, or favourite status.",
    "write",
    z.object({
      linkId: safeId.describe("Rebrandly link ID to update."),
      title: z.string().trim().min(1).max(255).optional().describe("Updated link title."),
      destination: httpUrl.optional().describe("Updated destination URL."),
      favourite: z.boolean().optional().describe("Mark or unmark link as favourite."),
    }).strict().refine(
      (d) => d.title !== undefined || d.destination !== undefined || d.favourite !== undefined,
      "Provide at least one field to update (title, destination, or favourite).",
    ),
  ),
];

export const REBRANDLY_TOOLS = rebrandlyOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", idempotentHint: risk === "read", openWorldHint: true },
}));

export function rebrandlyRisk(name: string): "read" | "write" | "destructive" {
  return rebrandlyOperations.find(operation => operation.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(REBRANDLY_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, rebrandlyRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: rebrandlyRisk(tool.name),
}]));

export function isCurrentRebrandlyCatalogEntry(entry: { toolName: string; versionHash: string; schemaHash: string | null; riskLevel: string }): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(current && current.versionHash === entry.versionHash && current.schemaHash === entry.schemaHash && current.riskLevel === entry.riskLevel);
}

export function isRebrandlyConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "rebrandly"
    && connection.config.connectionMethodKey === REBRANDLY_METHOD
    && (connection.config.url === REBRANDLY_API_URL || connection.config.url === `${REBRANDLY_API_URL}/`);
}
