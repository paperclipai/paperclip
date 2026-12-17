import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const EMAILOCTOPUS_API_URL = "https://api.emailoctopus.com";
export const EMAILOCTOPUS_METHOD = "rest-api-key";

const emailoctopusIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Must be a valid EmailOctopus resource ID.")
  .refine((v) => v !== "." && v !== "..", "Must be a valid EmailOctopus resource ID.");

const limitSchema = z.number().int().min(1).max(100).optional();
const startingAfterSchema = z.string().trim().min(1).max(256).optional();
const contactStatusSchema = z.enum(["subscribed", "unsubscribed", "pending"]);
const fieldValueSchema = z.union([z.string().max(1000), z.number().finite(), z.null()]);

function operation<T extends z.ZodType>(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: T,
) {
  return { name: `emailoctopus_${key}`, title, description, risk, schema };
}

export const emailoctopusOperations = [
  operation(
    "list_lists",
    "List EmailOctopus lists",
    "List subscriber lists in the authenticated EmailOctopus account.",
    "read",
    z
      .object({
        limit: limitSchema.describe("Maximum lists to return (1-100)."),
        startingAfter: startingAfterSchema.describe("Pagination cursor from nextStartingAfter."),
      })
      .strict(),
  ),
  operation(
    "get_list",
    "Get EmailOctopus list",
    "Retrieve details, fields, tags, and subscriber counts for a single EmailOctopus list.",
    "read",
    z
      .object({
        listId: emailoctopusIdSchema.describe("EmailOctopus list ID."),
      })
      .strict(),
  ),
  operation(
    "list_contacts",
    "List EmailOctopus contacts",
    "List contacts in an EmailOctopus list with optional status, tag, and cursor filters.",
    "read",
    z
      .object({
        listId: emailoctopusIdSchema.describe("EmailOctopus list ID."),
        limit: limitSchema.describe("Maximum contacts to return (1-100)."),
        startingAfter: startingAfterSchema.describe("Pagination cursor from nextStartingAfter."),
        status: contactStatusSchema.optional().describe("Filter contacts by subscription status."),
        tag: z.string().trim().min(1).max(100).optional().describe("Optional tag name filter."),
      })
      .strict(),
  ),
  operation(
    "get_contact",
    "Get EmailOctopus contact",
    "Retrieve full profile, fields, tags, and status for a single contact in an EmailOctopus list.",
    "read",
    z
      .object({
        listId: emailoctopusIdSchema.describe("EmailOctopus list ID."),
        contactId: emailoctopusIdSchema.describe("EmailOctopus contact ID."),
      })
      .strict(),
  ),
  operation(
    "list_tags",
    "List EmailOctopus list tags",
    "List tags configured on an EmailOctopus subscriber list.",
    "read",
    z
      .object({
        listId: emailoctopusIdSchema.describe("EmailOctopus list ID."),
        limit: limitSchema.describe("Maximum tags to return (1-100)."),
        startingAfter: startingAfterSchema.describe("Pagination cursor from nextStartingAfter."),
      })
      .strict(),
  ),
  operation(
    "list_campaigns",
    "List EmailOctopus campaigns",
    "List email campaigns in the authenticated EmailOctopus account.",
    "read",
    z
      .object({
        limit: limitSchema.describe("Maximum campaigns to return (1-100)."),
        startingAfter: startingAfterSchema.describe("Pagination cursor from nextStartingAfter."),
      })
      .strict(),
  ),
  operation(
    "create_contact",
    "Create EmailOctopus contact",
    "Add a new contact to an EmailOctopus subscriber list.",
    "write",
    z
      .object({
        listId: emailoctopusIdSchema.describe("EmailOctopus list ID."),
        emailAddress: z.string().trim().email().max(255).describe("Contact email address."),
        fields: z
          .record(z.string().min(1).max(100), fieldValueSchema)
          .optional()
          .describe("Optional list custom field values keyed by field tag (e.g. FirstName, LastName)."),
        tags: z.array(z.string().trim().min(1).max(100)).max(50).optional().describe("Optional tags to assign."),
        status: contactStatusSchema.optional().describe("Initial subscription status (default: subscribed)."),
      })
      .strict(),
  ),
  operation(
    "update_contact",
    "Update EmailOctopus contact",
    "Update an existing contact's email, custom fields, tags, or subscription status in an EmailOctopus list.",
    "write",
    z
      .object({
        listId: emailoctopusIdSchema.describe("EmailOctopus list ID."),
        contactId: emailoctopusIdSchema.describe("EmailOctopus contact ID."),
        emailAddress: z.string().trim().email().max(255).optional().describe("Updated email address."),
        fields: z
          .record(z.string().min(1).max(100), fieldValueSchema)
          .optional()
          .describe("Updated custom field values."),
        tags: z
          .record(z.string().min(1).max(100), z.boolean())
          .optional()
          .describe("Map of tag names to true (add) or false (remove)."),
        status: contactStatusSchema.optional().describe("Updated subscription status."),
      })
      .strict()
      .refine(
        (v) =>
          v.emailAddress !== undefined || v.fields !== undefined || v.tags !== undefined || v.status !== undefined,
        { message: "Provide at least one field to update." },
      ),
  ),
] as const;

export const EMAILOCTOPUS_TOOLS = emailoctopusOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: false,
    idempotentHint: op.risk === "read" || op.name === "emailoctopus_update_contact",
    openWorldHint: true,
  },
}));

const EMAILOCTOPUS_RISKS = new Map(emailoctopusOperations.map((op) => [op.name, op.risk]));

export function emailoctopusRisk(name: string): "read" | "write" {
  return EMAILOCTOPUS_RISKS.get(name) ?? "write";
}

const EMAILOCTOPUS_HASHES = new Map(
  EMAILOCTOPUS_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, emailoctopusRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentEmailoctopusCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = EMAILOCTOPUS_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === emailoctopusRisk(entry.toolName),
  );
}
