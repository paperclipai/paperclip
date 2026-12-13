import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CLERK_API_URL = "https://api.clerk.com/v1";
export const CLERK_METHOD = "rest-api-key";

const safeId = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (v) =>
      v !== "." &&
      v !== ".." &&
      !v.includes("/") &&
      !v.includes("\\") &&
      !v.includes("..") &&
      !/[\r\n]/.test(v),
    "Identifier must not be '.' or '..', or contain path separators or control characters.",
  );

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `clerk_${name}`, title, description, risk, schema };
}

export const clerkOperations = [
  operation(
    "get_instance",
    "Get Clerk instance",
    "Return metadata for the connected Clerk instance (id, environment_type, workspace_id, max_allowed_users, allowed_origins).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_domains",
    "List Clerk domains",
    "List domains configured on the connected Clerk instance.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "count_users",
    "Count Clerk users",
    "Return the total number of users in the connected Clerk instance, optionally filtered by a search query.",
    "read",
    z
      .object({
        query: z.string().min(1).max(256).optional().describe("Optional search filter for email, phone, username, or name."),
      })
      .strict(),
  ),
  operation(
    "list_users",
    "List Clerk users",
    "List users in the connected Clerk instance with pagination and optional search query.",
    "read",
    z
      .object({
        limit: z.number().int().min(1).max(100).optional().describe("Maximum users to return (1-100, default 20)."),
        offset: z.number().int().min(0).optional().describe("Number of users to skip (default 0)."),
        query: z.string().min(1).max(256).optional().describe("Optional search query."),
        orderBy: z.enum(["-created_at", "+created_at", "-updated_at", "+updated_at"]).optional().describe("Sort order."),
      })
      .strict(),
  ),
  operation(
    "get_user",
    "Get Clerk user",
    "Fetch profile metadata for a single Clerk user by userId.",
    "read",
    z
      .object({
        userId: safeId.describe("Clerk user ID (e.g. user_...)."),
      })
      .strict(),
  ),
  operation(
    "list_invitations",
    "List Clerk invitations",
    "List user invitations for the connected Clerk instance.",
    "read",
    z
      .object({
        limit: z.number().int().min(1).max(100).optional().describe("Maximum invitations to return (1-100, default 20)."),
        offset: z.number().int().min(0).optional().describe("Number of invitations to skip (default 0)."),
        status: z.enum(["pending", "accepted", "revoked", "expired"]).optional().describe("Optional invitation status filter."),
      })
      .strict(),
  ),
  operation(
    "list_organizations",
    "List Clerk organizations",
    "List organizations in the connected Clerk instance (when Organizations is enabled).",
    "read",
    z
      .object({
        limit: z.number().int().min(1).max(100).optional().describe("Maximum organizations to return (1-100, default 20)."),
        offset: z.number().int().min(0).optional().describe("Number of organizations to skip (default 0)."),
        query: z.string().min(1).max(256).optional().describe("Optional organization name/slug query."),
      })
      .strict(),
  ),
  operation(
    "create_invitation",
    "Create Clerk invitation",
    "Create a new email invitation in the connected Clerk instance.",
    "write",
    z
      .object({
        emailAddress: z.string().email().max(320).describe("Invitee email address."),
        redirectUrl: z.string().url().max(2048).optional().describe("Optional redirect URL after invitation acceptance."),
        notify: z.boolean().optional().describe("Whether Clerk should send the invitation email (default true)."),
        ignoreExisting: z.boolean().optional().describe("Ignore if an invitation already exists for this email."),
      })
      .strict(),
  ),
] as const;

export const CLERK_TOOLS = clerkOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
  },
}));

const TOOL_BY_NAME = new Map(CLERK_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(
  clerkOperations.map((op) => [op.name, op.risk]),
);

export function clerkRisk(name: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(name) ?? "write";
}

export function isClerkConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "clerk" &&
    connection.config?.connectionMethodKey === CLERK_METHOD &&
    (connection.config?.url === CLERK_API_URL || connection.config?.url === `${CLERK_API_URL}/`)
  );
}

export function isCurrentClerkCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = clerkRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.schemaHash === stableHash(tool.inputSchema) &&
    entry.versionHash === descriptorHash(tool, risk)
  );
}
