import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WORKOS_API_URL = "https://api.workos.com";
export const WORKOS_METHOD = "rest-api-key";

const safeId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "Identifier must be alphanumeric with underscores or hyphens.");

const limit = z.number().int().min(1).max(100).optional().describe("Maximum records to return (1-100, default 20).");
const cursor = z.string().min(1).max(256).optional();
const order = z.enum(["asc", "desc"]).optional().describe("Sort order (asc or desc).");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodTypeAny,
) {
  return { name: `workos_${name}`, title, description, risk, schema };
}

export const workosOperations = [
  operation(
    "list_organizations",
    "List WorkOS organizations",
    "List organizations in the connected WorkOS environment with optional domain filter and cursor pagination.",
    "read",
    z
      .object({
        domains: z.array(z.string().min(1).max(255)).max(10).optional().describe("Optional domain filter list."),
        limit,
        before: cursor.describe("Pagination cursor for previous page."),
        after: cursor.describe("Pagination cursor for next page."),
        order,
      })
      .strict(),
  ),
  operation(
    "get_organization",
    "Get WorkOS organization",
    "Retrieve details, domains, and metadata for a WorkOS organization by ID.",
    "read",
    z.object({ organizationId: safeId.describe("WorkOS organization ID (e.g. org_...).") }).strict(),
  ),
  operation(
    "list_users",
    "List WorkOS users",
    "List AuthKit / User Management users with optional email or organization filter and cursor pagination.",
    "read",
    z
      .object({
        email: z.string().email().max(255).optional().describe("Optional exact email filter."),
        organizationId: safeId.optional().describe("Optional organization ID filter."),
        limit,
        before: cursor.describe("Pagination cursor for previous page."),
        after: cursor.describe("Pagination cursor for next page."),
        order,
      })
      .strict(),
  ),
  operation(
    "get_user",
    "Get WorkOS user",
    "Retrieve profile details and verification status for a WorkOS user by ID.",
    "read",
    z.object({ userId: safeId.describe("WorkOS user ID (e.g. user_...).") }).strict(),
  ),
  operation(
    "list_connections",
    "List WorkOS SSO connections",
    "List Enterprise SSO connections with optional organization, domain, or connection type filters.",
    "read",
    z
      .object({
        organizationId: safeId.optional().describe("Optional organization ID filter."),
        domain: z.string().min(1).max(255).optional().describe("Optional domain filter."),
        connectionType: z.string().min(1).max(64).optional().describe("Optional SSO connection type filter."),
        limit,
        before: cursor.describe("Pagination cursor for previous page."),
        after: cursor.describe("Pagination cursor for next page."),
        order,
      })
      .strict(),
  ),
  operation(
    "list_directories",
    "List WorkOS directories",
    "List Directory Sync (SCIM/HRIS) directories with optional organization or domain filters.",
    "read",
    z
      .object({
        organizationId: safeId.optional().describe("Optional organization ID filter."),
        domain: z.string().min(1).max(255).optional().describe("Optional domain filter."),
        search: z.string().min(1).max(255).optional().describe("Optional directory search query."),
        limit,
        before: cursor.describe("Pagination cursor for previous page."),
        after: cursor.describe("Pagination cursor for next page."),
        order,
      })
      .strict(),
  ),
  operation(
    "create_organization",
    "Create WorkOS organization",
    "Create a new organization in WorkOS with a name and optional domain data or external ID.",
    "write",
    z
      .object({
        name: z.string().min(1).max(255).describe("Organization display name."),
        domainData: z
          .array(
            z
              .object({
                domain: z.string().min(1).max(255),
                state: z.enum(["verified", "pending"]).optional(),
              })
              .strict(),
          )
          .max(20)
          .optional()
          .describe("Optional organization domains."),
        externalId: z.string().min(1).max(255).optional().describe("Optional external identifier."),
      })
      .strict(),
  ),
  operation(
    "update_organization",
    "Update WorkOS organization",
    "Update an existing WorkOS organization's name, domains, or external ID.",
    "write",
    z
      .object({
        organizationId: safeId.describe("WorkOS organization ID (e.g. org_...)."),
        name: z.string().min(1).max(255).optional().describe("Updated organization display name."),
        domainData: z
          .array(
            z
              .object({
                domain: z.string().min(1).max(255),
                state: z.enum(["verified", "pending"]).optional(),
              })
              .strict(),
          )
          .max(20)
          .optional()
          .describe("Updated organization domains."),
        externalId: z.string().min(1).max(255).optional().describe("Updated external identifier."),
      })
      .strict()
      .refine((v) => v.name !== undefined || v.domainData !== undefined || v.externalId !== undefined, {
        message: "Provide at least one field to update (name, domainData, or externalId).",
      }),
  ),
  operation(
    "send_invitation",
    "Send WorkOS user invitation",
    "Send a User Management email invitation, optionally scoped to an organization and role.",
    "write",
    z
      .object({
        email: z.string().email().max(255).describe("Invitee email address."),
        organizationId: safeId.optional().describe("Optional organization ID to invite the user into."),
        roleSlug: z.string().min(1).max(64).optional().describe("Optional role slug to assign."),
        expiresInDays: z.number().int().min(1).max(30).optional().describe("Invitation expiry in days (1-30)."),
      })
      .strict(),
  ),
] as const;

export const WORKOS_TOOLS = workosOperations.map((item) => ({
  name: item.name,
  title: item.title,
  description: item.description,
  inputSchema: z.toJSONSchema(item.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: item.risk === "read",
    destructiveHint: item.risk === "destructive",
    idempotentHint: item.risk === "read",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, (typeof WORKOS_TOOLS)[number]>(WORKOS_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(workosOperations.map((op) => [op.name, op.risk]));

export function workosRisk(toolName: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(toolName) ?? "write";
}

export function isCurrentWorkosCatalogEntry(entry: {
  toolName: string;
  riskLevel: string;
  versionHash: string;
  schemaHash?: string | null;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = workosRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}

export function isWorkosConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const source = connection.config?.sourceTemplateKey;
  const method = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api" && source === "workos" && (method === undefined || method === WORKOS_METHOD);
}
