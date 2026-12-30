import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SALESFLARE_DEFAULT_URL = "https://api.salesflare.com";
export const SALESFLARE_METHOD = "rest-api-key";

const positiveIdSchema = z.number().int().min(1, "ID must be a positive integer.");
const paginationSchema = {
  offset: z.number().int().min(0).max(100_000).optional().describe("Pagination offset (default 0)."),
  limit: z.number().int().min(1).max(100).optional().describe("Maximum records to return (1-100, default 20)."),
};

const httpUrlSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .refine((val) => {
    try {
      const u = new URL(val);
      return (u.protocol === "https:" || u.protocol === "http:") && !u.username && !u.password;
    } catch {
      return false;
    }
  }, "Website must be a valid credential-free http(s) URL.");

const isoDateTimeSchema = z
  .string()
  .trim()
  .min(10)
  .max(64)
  .refine((val) => !Number.isNaN(Date.parse(val)), "Reminder date must be a valid ISO-8601 date or timestamp.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: z.ZodType,
) {
  return { name: `salesflare_${name}`, title, description, risk, schema };
}

export const salesflareOperations = [
  operation(
    "list_accounts",
    "List Salesflare accounts",
    "List CRM accounts in Salesflare with optional search and offset pagination.",
    "read",
    z.object({
      search: z.string().trim().min(1).max(128).optional().describe("Optional search query matching account name or domain."),
      ...paginationSchema,
    }).strict(),
  ),
  operation(
    "get_account",
    "Get Salesflare account",
    "Retrieve full details for a single Salesflare account by its numeric ID.",
    "read",
    z.object({
      accountId: positiveIdSchema.describe("Numeric Salesflare account ID."),
    }).strict(),
  ),
  operation(
    "list_contacts",
    "List Salesflare contacts",
    "List CRM contacts in Salesflare with optional search, account filter, and offset pagination.",
    "read",
    z.object({
      search: z.string().trim().min(1).max(128).optional().describe("Optional search query matching contact name or email."),
      accountId: positiveIdSchema.optional().describe("Optional numeric account ID filter."),
      ...paginationSchema,
    }).strict(),
  ),
  operation(
    "list_opportunities",
    "List Salesflare opportunities",
    "List sales opportunities in Salesflare with optional search, account, pipeline filter, and offset pagination.",
    "read",
    z.object({
      search: z.string().trim().min(1).max(128).optional().describe("Optional search query matching opportunity name."),
      accountId: positiveIdSchema.optional().describe("Optional numeric account ID filter."),
      pipelineId: positiveIdSchema.optional().describe("Optional numeric pipeline ID filter."),
      ...paginationSchema,
    }).strict(),
  ),
  operation(
    "list_tasks",
    "List Salesflare tasks",
    "List CRM tasks in Salesflare with optional account filter, completion status, and offset pagination.",
    "read",
    z.object({
      accountId: positiveIdSchema.optional().describe("Optional numeric account ID filter."),
      completed: z.boolean().optional().describe("Filter by completed status (true/false)."),
      ...paginationSchema,
    }).strict(),
  ),
  operation(
    "list_pipelines",
    "List Salesflare pipelines",
    "List sales pipelines and their ordered deal stages in Salesflare.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_account",
    "Create Salesflare account",
    "Create a new CRM account in Salesflare.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(200).describe("Account company name."),
      domain: z.string().trim().min(1).max(253).optional().describe("Optional primary domain (e.g. example.com)."),
      website: httpUrlSchema.optional().describe("Optional company website URL."),
      description: z.string().trim().max(4_000).optional().describe("Optional account description."),
      size: z.number().int().min(1).max(10_000_000).optional().describe("Optional company headcount."),
    }).strict(),
  ),
  operation(
    "create_task",
    "Create Salesflare task",
    "Create a follow-up task in Salesflare, optionally linked to an account and reminder timestamp.",
    "write",
    z.object({
      description: z.string().trim().min(1).max(4_000).describe("Task description."),
      accountId: positiveIdSchema.optional().describe("Optional numeric account ID to link the task to."),
      reminderDate: isoDateTimeSchema.optional().describe("Optional ISO-8601 reminder date or timestamp."),
    }).strict(),
  ),
] as const;

export type SalesflareOperationName = (typeof salesflareOperations)[number]["name"];

export const salesflareOperationByName = new Map<string, (typeof salesflareOperations)[number]>(
  salesflareOperations.map((op) => [op.name, op]),
);

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema) as Record<string, unknown>;
  return rest;
}

export const SALESFLARE_TOOLS = salesflareOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: false,
  },
}));

export function salesflareRisk(name: string): "read" | "write" {
  const op = salesflareOperationByName.get(name);
  if (!op) {
    throw new Error(`Unknown Salesflare tool: ${name}`);
  }
  return op.risk;
}

const HASHES = new Map(
  SALESFLARE_TOOLS.map((tool) => {
    const risk = salesflareRisk(tool.name);
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export function isCurrentSalesflareCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = HASHES.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.riskLevel === expected.risk &&
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash
  );
}
