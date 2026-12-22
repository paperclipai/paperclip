import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DESCOPE_API_URL = "https://api.descope.com/v1/mgmt";
export const DESCOPE_METHOD = "rest-api-key";

const nonEmptyId = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .refine(v => !/[\r\n\0]/.test(v), { message: "Value must not contain control characters." });

const emailSchema = z
  .string()
  .trim()
  .email()
  .max(254);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `descope_${name}`, title, description, risk, schema };
}

export const descopeOperations = [
  operation(
    "search_users",
    "Search users",
    "Search users in the Descope project by text, email, tenant, or role with pagination.",
    "read",
    z.object({
      text: z.string().trim().min(1).max(200).optional().describe("Free-text search query across user name, email, and login IDs."),
      emails: z.array(emailSchema).min(1).max(20).optional().describe("Filter by exact email addresses."),
      tenantIds: z.array(nonEmptyId).min(1).max(20).optional().describe("Filter by tenant IDs."),
      roleNames: z.array(nonEmptyId).min(1).max(20).optional().describe("Filter by role names."),
      limit: z.number().int().min(1).max(100).optional().describe("Maximum users to return (1-100)."),
      page: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().describe("Zero-based page index."),
    }).strict(),
  ),
  operation(
    "get_user",
    "Get user",
    "Load a single Descope user by userId or login identifier (email/username).",
    "read",
    z.object({
      userId: nonEmptyId.optional().describe("Descope user ID (for example U3NQM...)."),
      identifier: nonEmptyId.optional().describe("User login identifier (for example email or username)."),
    })
      .strict()
      .refine(v => Boolean(v.userId) !== Boolean(v.identifier), {
        message: "Provide exactly one of userId or identifier.",
      }),
  ),
  operation(
    "list_tenants",
    "List tenants",
    "List all tenants configured in the Descope project.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_roles",
    "List RBAC roles",
    "List all RBAC roles configured in the Descope project (requires project-rbac-read permission).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_permissions",
    "List RBAC permissions",
    "List all RBAC permissions configured in the Descope project (requires project-rbac-read permission).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_user",
    "Create user",
    "Create a new user in the Descope project with a login ID and optional profile metadata.",
    "write",
    z.object({
      loginId: nonEmptyId.describe("Primary login identifier for the new user (for example email or username)."),
      email: emailSchema.optional().describe("User email address."),
      name: z.string().trim().min(1).max(200).optional().describe("User display name."),
      roleNames: z.array(nonEmptyId).max(20).optional().describe("Optional RBAC role names to assign."),
      verifiedEmail: z.boolean().optional().describe("Whether the email address is pre-verified."),
    }).strict(),
  ),
  operation(
    "create_tenant",
    "Create tenant",
    "Create a new tenant in the Descope project.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(200).describe("Display name for the new tenant."),
      selfProvisioningDomains: z
        .array(z.string().trim().min(3).max(253))
        .max(20)
        .optional()
        .describe("Optional email domains enabled for tenant self-provisioning."),
    }).strict(),
  ),
] as const;

function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export const DESCOPE_TOOLS = descopeOperations.map(entry => ({
  name: entry.name,
  title: entry.title,
  description: entry.description,
  inputSchema: inputSchema(entry.schema),
  annotations: {
    readOnlyHint: entry.risk === "read",
    destructiveHint: false,
    idempotentHint: entry.risk === "read",
  },
}));

const operationsByName = new Map<string, (typeof descopeOperations)[number]>(
  descopeOperations.map(entry => [entry.name, entry]),
);

export function descopeRisk(name: string): "read" | "write" | "destructive" {
  return operationsByName.get(name)?.risk ?? "write";
}

const currentContracts = new Map(DESCOPE_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, descopeRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: descopeRisk(tool.name),
}]));

export function isCurrentDescopeCatalogEntry(entry: {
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
