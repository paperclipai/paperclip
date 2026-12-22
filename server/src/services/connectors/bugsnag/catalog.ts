import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BUGSNAG_API_URL = "https://api.bugsnag.com";
export const BUGSNAG_METHOD = "rest-api-key";

const bugsnagIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Must be a valid Bugsnag resource ID.")
  .refine((v) => v !== "." && v !== "..", "Must be a valid Bugsnag resource ID.");

const perPageSchema = z.number().int().min(1).max(100).optional();
const offsetSchema = z.string().trim().min(1).max(256).optional();

function operation<T extends z.ZodType>(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: T,
) {
  return { name: `bugsnag_${key}`, title, description, risk, schema };
}

export const bugsnagOperations = [
  operation(
    "list_organizations",
    "List Bugsnag organizations",
    "List Bugsnag organizations accessible to the authenticated Personal Auth Token.",
    "read",
    z
      .object({
        perPage: perPageSchema.describe("Maximum organizations to return (1-100)."),
        offset: offsetSchema.describe("Pagination offset cursor from a previous nextOffset."),
        admin: z.boolean().optional().describe("Filter to organizations where the user is an admin."),
      })
      .strict(),
  ),
  operation(
    "list_projects",
    "List Bugsnag projects",
    "List projects in a Bugsnag organization.",
    "read",
    z
      .object({
        organizationId: bugsnagIdSchema.describe("Bugsnag organization ID."),
        perPage: perPageSchema.describe("Maximum projects to return (1-100)."),
        offset: offsetSchema.describe("Pagination offset cursor from a previous nextOffset."),
        sort: z.enum(["name", "created_at", "favorite"]).optional().describe("Sort field."),
        direction: z.enum(["asc", "desc"]).optional().describe("Sort direction."),
        query: z.string().trim().min(1).max(200).optional().describe("Optional project name search query."),
      })
      .strict(),
  ),
  operation(
    "list_collaborators",
    "List Bugsnag collaborators",
    "List collaborators in a Bugsnag organization.",
    "read",
    z
      .object({
        organizationId: bugsnagIdSchema.describe("Bugsnag organization ID."),
        perPage: perPageSchema.describe("Maximum collaborators to return (1-100)."),
        offset: offsetSchema.describe("Pagination offset cursor from a previous nextOffset."),
      })
      .strict(),
  ),
  operation(
    "list_errors",
    "List Bugsnag errors",
    "List error groups for a Bugsnag project.",
    "read",
    z
      .object({
        projectId: bugsnagIdSchema.describe("Bugsnag project ID."),
        perPage: perPageSchema.describe("Maximum errors to return (1-100)."),
        offset: offsetSchema.describe("Pagination offset cursor from a previous nextOffset."),
        sort: z.enum(["last_seen", "first_seen", "users", "events", "unsorted"]).optional().describe("Sort field."),
        direction: z.enum(["asc", "desc"]).optional().describe("Sort direction."),
      })
      .strict(),
  ),
  operation(
    "get_error",
    "Get Bugsnag error",
    "Retrieve full details for a single Bugsnag error group by project ID and error ID.",
    "read",
    z
      .object({
        projectId: bugsnagIdSchema.describe("Bugsnag project ID."),
        errorId: bugsnagIdSchema.describe("Bugsnag error ID."),
      })
      .strict(),
  ),
  operation(
    "list_releases",
    "List Bugsnag releases",
    "List releases tracked in a Bugsnag project.",
    "read",
    z
      .object({
        projectId: bugsnagIdSchema.describe("Bugsnag project ID."),
        perPage: z.number().int().min(1).max(10).optional().describe("Maximum releases to return (1-10)."),
        offset: offsetSchema.describe("Pagination offset cursor from a previous nextOffset."),
        releaseStage: z.string().trim().min(1).max(100).optional().describe("Optional release stage name filter."),
      })
      .strict(),
  ),
  operation(
    "update_error",
    "Update Bugsnag error",
    "Update the workflow status or severity of a Bugsnag error group (fix, open, ignore, override_severity, or discard).",
    "write",
    z
      .object({
        projectId: bugsnagIdSchema.describe("Bugsnag project ID."),
        errorId: bugsnagIdSchema.describe("Bugsnag error ID."),
        operation: z
          .enum(["fix", "open", "ignore", "override_severity", "discard"])
          .describe("Operation to apply to the error."),
        severity: z
          .enum(["error", "warning", "info"])
          .optional()
          .describe("Target severity (required when operation is override_severity)."),
      })
      .strict()
      .refine((v) => v.operation !== "override_severity" || v.severity !== undefined, {
        message: "severity is required when operation is override_severity.",
      }),
  ),
  operation(
    "create_comment",
    "Create Bugsnag error comment",
    "Post a comment on a Bugsnag error group.",
    "write",
    z
      .object({
        projectId: bugsnagIdSchema.describe("Bugsnag project ID."),
        errorId: bugsnagIdSchema.describe("Bugsnag error ID."),
        message: z.string().trim().min(1).max(4000).describe("Comment text to post on the error."),
      })
      .strict(),
  ),
] as const;

export const BUGSNAG_TOOLS = bugsnagOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: false,
    idempotentHint: op.risk === "read" || op.name === "bugsnag_update_error",
    openWorldHint: true,
  },
}));

const BUGSNAG_RISKS = new Map(bugsnagOperations.map((op) => [op.name, op.risk]));

export function bugsnagRisk(name: string): "read" | "write" {
  return BUGSNAG_RISKS.get(name) ?? "write";
}

const BUGSNAG_HASHES = new Map(
  BUGSNAG_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, bugsnagRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentBugsnagCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = BUGSNAG_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === bugsnagRisk(entry.toolName),
  );
}
