import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MAILBOXLAYER_DEFAULT_URL = "https://apilayer.net/api";
export const MAILBOXLAYER_METHOD = "rest-api-key";

const emailSchema = z
  .string()
  .trim()
  .min(3, "Email address must be at least 3 characters.")
  .max(254, "Email address must be at most 254 characters.")
  .refine(
    (value) => !/[\u0000-\u001f\u007f\s]/.test(value),
    "Email address must not contain whitespace or control characters.",
  )
  .refine((value) => {
    const at = value.indexOf("@");
    return at > 0 && at === value.lastIndexOf("@") && at < value.length - 1;
  }, "Email address must include a local part and domain separated by a single '@'.");

function operation(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
) {
  return { name: `mailboxlayer_${name}`, title, description, risk: "read" as const, schema };
}

export const mailboxlayerOperations = [
  operation(
    "verify_email",
    "Verify email address",
    "Verify an email address via Mailboxlayer for syntax validity, MX records, SMTP deliverability, disposable/free/role classification, typo suggestions, and quality score.",
    z.object({
      email: emailSchema.describe("Email address to verify."),
      smtp: z.boolean().optional().describe("Run live SMTP mailbox check (default true)."),
      catchAll: z.boolean().optional().describe("Run catch-all domain detection (paid plans only; default false)."),
    }).strict(),
  ),
  operation(
    "check_syntax_and_mx",
    "Check email syntax and MX",
    "Run a fast syntax, MX-record, disposable, role, and free-provider check on an email address without an SMTP handshake.",
    z.object({
      email: emailSchema.describe("Email address to pre-screen."),
    }).strict(),
  ),
  operation(
    "verify_emails_batch",
    "Verify batch of email addresses",
    "Verify up to 10 email addresses in sequence (deduplicated case-insensitively) and return per-address deliverability results with aggregate summary counts.",
    z.object({
      emails: z.array(emailSchema).min(1).max(10).describe("List of 1 to 10 email addresses to verify."),
      smtp: z.boolean().optional().describe("Run live SMTP mailbox check on each address (default true)."),
      catchAll: z.boolean().optional().describe("Run catch-all domain detection (paid plans only; default false)."),
    }).strict(),
  ),
] as const;

export type MailboxlayerOperationName = (typeof mailboxlayerOperations)[number]["name"];

export const mailboxlayerOperationByName = new Map<string, (typeof mailboxlayerOperations)[number]>(
  mailboxlayerOperations.map((op) => [op.name, op]),
);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const MAILBOXLAYER_TOOLS = mailboxlayerOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

export function mailboxlayerRisk(name: string): "read" {
  if (!mailboxlayerOperationByName.has(name)) {
    throw new Error(`Unknown Mailboxlayer tool: ${name}`);
  }
  return "read";
}

const HASHES = new Map(
  MAILBOXLAYER_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, "read"),
      schemaHash: stableHash(tool.inputSchema),
    },
  ]),
);

export function isCurrentMailboxlayerCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.riskLevel === "read" &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash
  );
}
