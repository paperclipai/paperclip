import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PRINTIFY_API_URL = "https://api.printify.com/v1";
export const PRINTIFY_METHOD = "rest-api-key";

const positiveIntId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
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
  return { name: `printify_${name}`, title, description, risk, schema };
}

export const printifyOperations = [
  operation(
    "list_shops",
    "List Printify shops",
    "List shops accessible to the connected Printify Personal Access Token.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_products",
    "List Printify products",
    "List products in a Printify shop with pagination.",
    "read",
    z
      .object({
        shopId: positiveIntId.describe("Numeric Printify shop ID."),
        limit: z.number().int().min(1).max(50).optional().describe("Products per page (1-50)."),
        page: z.number().int().min(1).optional().describe("Page number (1-indexed)."),
      })
      .strict(),
  ),
  operation(
    "get_product",
    "Get Printify product",
    "Return full metadata, variants, and print areas for a single product in a Printify shop.",
    "read",
    z
      .object({
        shopId: positiveIntId.describe("Numeric Printify shop ID."),
        productId: safeId.describe("Printify product ID."),
      })
      .strict(),
  ),
  operation(
    "list_orders",
    "List Printify orders",
    "List orders in a Printify shop with pagination and optional status filter.",
    "read",
    z
      .object({
        shopId: positiveIntId.describe("Numeric Printify shop ID."),
        limit: z.number().int().min(1).max(50).optional().describe("Orders per page (1-50)."),
        page: z.number().int().min(1).optional().describe("Page number (1-indexed)."),
        status: z
          .enum([
            "pending",
            "on-hold",
            "sending-to-production",
            "in-production",
            "fulfilled",
            "partially-fulfilled",
            "canceled",
            "has-issues",
          ])
          .optional()
          .describe("Optional order status filter."),
      })
      .strict(),
  ),
  operation(
    "get_order",
    "Get Printify order",
    "Return full details for a single order in a Printify shop.",
    "read",
    z
      .object({
        shopId: positiveIntId.describe("Numeric Printify shop ID."),
        orderId: safeId.describe("Printify order ID."),
      })
      .strict(),
  ),
  operation(
    "list_print_providers",
    "List Printify print providers",
    "List available Printify catalog print providers and their locations.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_blueprint",
    "Get Printify catalog blueprint",
    "Return metadata for a single Printify catalog blueprint by numeric blueprint ID.",
    "read",
    z
      .object({
        blueprintId: positiveIntId.describe("Numeric Printify catalog blueprint ID (e.g. 5)."),
      })
      .strict(),
  ),
  operation(
    "create_product",
    "Create Printify product",
    "Create a new print-on-demand product in a Printify shop.",
    "write",
    z
      .object({
        shopId: positiveIntId.describe("Numeric Printify shop ID."),
        title: z.string().min(1).max(256).describe("Product title."),
        description: z.string().max(10000).describe("Product description."),
        blueprintId: positiveIntId.describe("Catalog blueprint ID."),
        printProviderId: positiveIntId.describe("Catalog print provider ID."),
        variants: z
          .array(
            z
              .object({
                id: positiveIntId,
                price: z.number().int().min(1),
                isEnabled: z.boolean().optional(),
              })
              .strict(),
          )
          .min(1)
          .max(100)
          .describe("Enabled product variants with prices in cents."),
        printAreas: z
          .array(z.record(z.string(), z.unknown()))
          .min(1)
          .max(20)
          .describe("Printify print_areas payload describing artwork placement."),
      })
      .strict(),
  ),
  operation(
    "publish_product",
    "Publish Printify product",
    "Publish an existing Printify product to the connected sales channel.",
    "write",
    z
      .object({
        shopId: positiveIntId.describe("Numeric Printify shop ID."),
        productId: safeId.describe("Printify product ID."),
        title: z.boolean().optional().describe("Sync title to sales channel (default true)."),
        description: z.boolean().optional().describe("Sync description (default true)."),
        images: z.boolean().optional().describe("Sync mockup images (default true)."),
        variants: z.boolean().optional().describe("Sync variants (default true)."),
        tags: z.boolean().optional().describe("Sync tags (default true)."),
      })
      .strict(),
  ),
] as const;

export const PRINTIFY_TOOLS = printifyOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    idempotentHint: risk === "read",
    openWorldHint: true,
  },
}));

export const PRINTIFY_TOOL_BY_NAME = new Map<string, (typeof printifyOperations)[number]>(
  printifyOperations.map((op) => [op.name, op]),
);

export function printifyRisk(name: string): "read" | "write" | "destructive" {
  return PRINTIFY_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  PRINTIFY_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, printifyRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: printifyRisk(tool.name),
    },
  ]),
);

export function isCurrentPrintifyCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current &&
      current.versionHash === entry.versionHash &&
      current.schemaHash === entry.schemaHash &&
      current.riskLevel === entry.riskLevel,
  );
}

export function isPrintifyConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "printify" &&
    connection.config.connectionMethodKey === PRINTIFY_METHOD &&
    (connection.config.url === PRINTIFY_API_URL ||
      connection.config.url === `${PRINTIFY_API_URL}/`)
  );
}
