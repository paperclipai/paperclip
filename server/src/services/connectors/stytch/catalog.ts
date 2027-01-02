import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const STYTCH_API_URL = "https://api.stytch.com";
export const STYTCH_TEST_API_URL = "https://test.stytch.com";
export const STYTCH_METHOD = "api-key";

export const stytchProjectIdSchema = z.string().trim().regex(
  /^project-(?:test|live)-[0-9a-f-]{8,64}$/i,
  "Stytch projectId must start with project-test- or project-live-.",
);

const safeIdSchema = z.string().trim().min(1).max(160).regex(
  /^[A-Za-z0-9._-]+$/,
  "Identifier must contain only letters, digits, dots, underscores, or hyphens.",
).refine(
  (value) => value !== "." && value !== "..",
  "Identifier cannot be '.' or '..'.",
);
const cursorSchema = z.string().trim().min(1).max(500);
const emailSchema = z.string().trim().email().max(254);
const domainSchema = z.string().trim().toLowerCase().regex(
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  "Domain must be a valid DNS domain name.",
);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `stytch_${key}`, title, description, risk, schema };
}

export const stytchOperations = [
  operation(
    "search_organizations",
    "Search Stytch B2B organizations",
    "Search or list B2B organizations in the Stytch project with optional cursor pagination and limit.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(100).optional().describe("Maximum organizations per page (default 20, max 100)."),
      cursor: cursorSchema.optional().describe("Optional pagination cursor from a previous search."),
    }).strict(),
  ),
  operation(
    "get_organization",
    "Get Stytch B2B organization",
    "Retrieve details and authentication settings for a single Stytch B2B organization by organization ID.",
    "read",
    z.object({
      organizationId: safeIdSchema.describe("Stytch B2B organization ID (e.g. organization-test-...)."),
    }).strict(),
  ),
  operation(
    "search_members",
    "Search Stytch organization members",
    "Search B2B members across one or more Stytch organization IDs with optional pagination cursor and limit.",
    "read",
    z.object({
      organizationIds: z.array(safeIdSchema).min(1).max(50).describe("One or more Stytch B2B organization IDs to search."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum members per page (default 20, max 100)."),
      cursor: cursorSchema.optional().describe("Optional pagination cursor from a previous search."),
    }).strict(),
  ),
  operation(
    "get_member",
    "Get Stytch organization member",
    "Retrieve profile metadata and roles for a single Stytch B2B organization member by organization ID and member ID.",
    "read",
    z.object({
      organizationId: safeIdSchema.describe("Stytch B2B organization ID."),
      memberId: safeIdSchema.describe("Stytch B2B member ID."),
    }).strict(),
  ),
  operation(
    "create_organization",
    "Create Stytch B2B organization",
    "Create a new B2B organization in the Stytch project.",
    "write",
    z.object({
      organizationName: z.string().trim().min(1).max(128).describe("Human-readable organization name."),
      organizationSlug: z.string().trim().min(2).max(128).regex(/^[a-z0-9._~-]+$/, "Slug must contain lowercase letters, digits, or . _ ~ - characters.").optional().describe("Optional unique URL-safe organization slug."),
      organizationExternalId: z.string().trim().min(1).max(128).optional().describe("Optional external identifier."),
      emailAllowedDomains: z.array(domainSchema).max(20).optional().describe("Optional allowed email domains for the organization."),
    }).strict(),
  ),
  operation(
    "create_member",
    "Create Stytch organization member",
    "Create a new B2B member inside an existing Stytch organization.",
    "write",
    z.object({
      organizationId: safeIdSchema.describe("Stytch B2B organization ID."),
      emailAddress: emailSchema.describe("Member email address."),
      name: z.string().trim().min(1).max(128).optional().describe("Optional member display name."),
      roles: z.array(safeIdSchema).max(20).optional().describe("Optional role IDs to assign."),
    }).strict(),
  ),
];

export const STYTCH_TOOLS = stytchOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function stytchRisk(name: string): "read" | "write" | "destructive" {
  return stytchOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(STYTCH_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, stytchRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: stytchRisk(tool.name),
}]));

export function isCurrentStytchCatalogEntry(entry: {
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

export function isStytchConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "stytch"
    && connection.config.connectionMethodKey === STYTCH_METHOD
    && (connection.config.url === STYTCH_API_URL || connection.config.url === `${STYTCH_API_URL}/`);
}
