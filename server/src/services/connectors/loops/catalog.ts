import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const LOOPS_API_URL = "https://app.loops.so/api/v1";
export const LOOPS_METHOD = "rest-api-key";

const emailSchema = z.string().trim().email("Expected a valid email address.").max(320);
const userIdSchema = z.string().trim().min(1).max(255);
const mailingListsSchema = z
  .record(z.string().trim().min(1).max(128), z.boolean())
  .describe("Map of Loops mailing list IDs to boolean subscription states.");
const propertyValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `loops_${name}`, title, description, risk, schema };
}

export const loopsOperations = [
  operation(
    "test_api_key",
    "Test Loops API key",
    "Verify the connected Loops API key and return the authenticated Loops team name.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_mailing_lists",
    "List Loops mailing lists",
    "List all mailing lists in the connected Loops workspace (id, name, description, visibility).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_contact_properties",
    "List Loops contact properties",
    "List contact property definitions in Loops, either all properties or custom properties only.",
    "read",
    z
      .object({
        list: z.enum(["all", "custom"]).optional().describe("Property set to return: 'all' (default) or 'custom'."),
      })
      .strict(),
  ),
  operation(
    "list_transactional_emails",
    "List Loops transactional emails",
    "List published transactional email templates in the connected Loops workspace.",
    "read",
    z
      .object({
        perPage: z
          .number()
          .int()
          .min(10)
          .max(50)
          .optional()
          .describe("Results per page (Loops API requires 10-50, default: 20)."),
        cursor: z.string().trim().min(1).max(512).optional().describe("Pagination cursor returned by a previous call."),
      })
      .strict(),
  ),
  operation(
    "find_contact",
    "Find Loops contact",
    "Look up a contact in Loops by either email address or userId (provide exactly one).",
    "read",
    z
      .object({
        email: emailSchema.optional().describe("Contact email address to look up."),
        userId: userIdSchema.optional().describe("Contact userId to look up."),
      })
      .strict()
      .refine((v) => Boolean(v.email) !== Boolean(v.userId), {
        message: "Provide exactly one of 'email' or 'userId'.",
      }),
  ),
  operation(
    "create_contact",
    "Create Loops contact",
    "Create a new contact in Loops with an email address and optional profile or mailing list fields.",
    "write",
    z
      .object({
        email: emailSchema.describe("Email address for the new contact."),
        firstName: z.string().trim().max(255).optional().describe("Contact first name."),
        lastName: z.string().trim().max(255).optional().describe("Contact last name."),
        source: z.string().trim().max(255).optional().describe("Signup source label."),
        subscribed: z.boolean().optional().describe("Whether the contact is subscribed."),
        userGroup: z.string().trim().max(255).optional().describe("User group name."),
        userId: userIdSchema.optional().describe("External application user ID."),
        mailingLists: mailingListsSchema.optional(),
        customProperties: z
          .record(z.string().trim().min(1).max(128), propertyValueSchema)
          .optional()
          .describe("Optional custom contact properties to merge at the top level of the request body."),
      })
      .strict(),
  ),
  operation(
    "update_contact",
    "Update Loops contact",
    "Update an existing contact in Loops matched by email or userId (or create if missing per Loops PUT semantics).",
    "write",
    z
      .object({
        email: emailSchema.optional().describe("Contact email address."),
        userId: userIdSchema.optional().describe("External application user ID."),
        firstName: z.string().trim().max(255).optional().describe("Updated first name."),
        lastName: z.string().trim().max(255).optional().describe("Updated last name."),
        source: z.string().trim().max(255).optional().describe("Updated source label."),
        subscribed: z.boolean().optional().describe("Updated subscription status."),
        userGroup: z.string().trim().max(255).optional().describe("Updated user group."),
        mailingLists: mailingListsSchema.optional(),
        customProperties: z
          .record(z.string().trim().min(1).max(128), propertyValueSchema)
          .optional()
          .describe("Optional custom contact properties to merge at the top level of the request body."),
      })
      .strict()
      .refine((v) => Boolean(v.email) || Boolean(v.userId), {
        message: "Provide at least one of 'email' or 'userId'.",
      }),
  ),
  operation(
    "send_event",
    "Send Loops event",
    "Trigger a named Loops event for a contact identified by email or userId, optionally passing an idempotency key.",
    "write",
    z
      .object({
        email: emailSchema.optional().describe("Contact email address."),
        userId: userIdSchema.optional().describe("External application user ID."),
        eventName: z.string().trim().min(1).max(255).describe("Event name configured in Loops."),
        eventProperties: z
          .record(z.string().trim().min(1).max(128), propertyValueSchema)
          .optional()
          .describe("Event properties payload."),
        mailingLists: mailingListsSchema.optional(),
        idempotencyKey: z
          .string()
          .trim()
          .min(1)
          .max(100)
          .optional()
          .describe("Optional Idempotency-Key header (max 100 chars) to prevent duplicate event delivery."),
      })
      .strict()
      .refine((v) => Boolean(v.email) || Boolean(v.userId), {
        message: "Provide at least one of 'email' or 'userId'.",
      }),
  ),
] as const;

export const LOOPS_TOOLS = loopsOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read" || op.name === "loops_update_contact",
    openWorldHint: true,
  },
}));

const LOOPS_RISKS = new Map(loopsOperations.map((op) => [op.name, op.risk]));

export function loopsRisk(name: string): "read" | "write" | "destructive" {
  return LOOPS_RISKS.get(name) ?? "write";
}

const LOOPS_HASHES = new Map(
  LOOPS_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, loopsRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentLoopsCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = LOOPS_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === loopsRisk(entry.toolName),
  );
}
