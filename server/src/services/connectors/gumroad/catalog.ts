import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const GUMROAD_API_URL = "https://api.gumroad.com/v2";
export const GUMROAD_METHOD = "rest-api-key";

const gumroadIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_=-]+$/, "Must be a valid Gumroad resource ID.")
  .refine((v) => v !== "." && v !== "..", "Must be a valid Gumroad resource ID.");

function isRealCalendarDate(value: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const d = new Date(Date.UTC(year, month - 1, day));
  return d.getUTCFullYear() === year && d.getUTCMonth() === month - 1 && d.getUTCDate() === day;
}

const isoDateSchema = z
  .string()
  .trim()
  .refine(isRealCalendarDate, "Must be a valid calendar date in YYYY-MM-DD format.");

function operation<T extends z.ZodType>(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: T,
) {
  return { name: `gumroad_${key}`, title, description, risk, schema };
}

export const gumroadOperations = [
  operation(
    "get_user",
    "Get Gumroad user",
    "Retrieve profile details for the authenticated Gumroad creator account.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_products",
    "List Gumroad products",
    "List all products in the authenticated Gumroad creator account.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_product",
    "Get Gumroad product",
    "Retrieve details for a single Gumroad product by ID.",
    "read",
    z
      .object({
        productId: gumroadIdSchema.describe("Gumroad product ID."),
      })
      .strict(),
  ),
  operation(
    "list_offer_codes",
    "List Gumroad offer codes",
    "List discount offer codes configured for a Gumroad product.",
    "read",
    z
      .object({
        productId: gumroadIdSchema.describe("Gumroad product ID."),
      })
      .strict(),
  ),
  operation(
    "list_subscribers",
    "List Gumroad subscribers",
    "List active subscribers for a Gumroad membership product.",
    "read",
    z
      .object({
        productId: gumroadIdSchema.describe("Gumroad product ID."),
        email: z.string().trim().email().max(255).optional().describe("Optional subscriber email filter."),
      })
      .strict(),
  ),
  operation(
    "list_sales",
    "List Gumroad sales",
    "List sales for the authenticated Gumroad account with optional date, product, email, or pagination filters.",
    "read",
    z
      .object({
        after: isoDateSchema.optional().describe("Only return sales after this date (YYYY-MM-DD)."),
        before: isoDateSchema.optional().describe("Only return sales before this date (YYYY-MM-DD)."),
        productId: gumroadIdSchema.optional().describe("Optional Gumroad product ID filter."),
        email: z.string().trim().email().max(255).optional().describe("Optional buyer email filter."),
        pageKey: z.string().trim().min(1).max(256).optional().describe("Pagination key from previous response."),
      })
      .strict(),
  ),
  operation(
    "enable_product",
    "Enable Gumroad product",
    "Publish/enable an existing Gumroad product by ID.",
    "write",
    z
      .object({
        productId: gumroadIdSchema.describe("Gumroad product ID to enable."),
      })
      .strict(),
  ),
  operation(
    "disable_product",
    "Disable Gumroad product",
    "Unpublish/disable an existing Gumroad product by ID.",
    "write",
    z
      .object({
        productId: gumroadIdSchema.describe("Gumroad product ID to disable."),
      })
      .strict(),
  ),
] as const;

export const GUMROAD_TOOLS = gumroadOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const GUMROAD_RISKS = new Map(gumroadOperations.map((op) => [op.name, op.risk]));

export function gumroadRisk(name: string): "read" | "write" {
  return GUMROAD_RISKS.get(name) ?? "write";
}

const GUMROAD_HASHES = new Map(
  GUMROAD_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, gumroadRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentGumroadCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = GUMROAD_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === gumroadRisk(entry.toolName),
  );
}
