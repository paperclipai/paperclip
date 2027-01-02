import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const AFTERSHIP_API_URL = "https://api.aftership.com";
export const AFTERSHIP_METHOD = "rest-api-key";

const trackingIdSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{1,64}$/, "Invalid AfterShip tracking ID")
  .refine((v) => v !== "." && v !== "..", "Invalid AfterShip tracking ID");

const courierSlugSchema = z
  .string()
  .trim()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, "Invalid courier slug (lowercase alphanumeric and hyphens)");

const trackingNumberSchema = z
  .string()
  .trim()
  .min(3)
  .max(100)
  .refine((v) => !/[\r\n]/.test(v), "Invalid tracking number");

const tagSchema = z.enum([
  "Pending",
  "InfoReceived",
  "InTransit",
  "OutForDelivery",
  "AttemptFail",
  "Delivered",
  "AvailableForPickup",
  "Exception",
  "Expired",
]);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `aftership_${name}`, title, description, risk, schema };
}

export const aftershipOperations = [
  operation(
    "list_couriers",
    "List AfterShip couriers",
    "List shipping carriers enabled in the connected AfterShip account.",
    "read",
    z.object({
      limit: z.number().int().min(1).max(200).optional().describe("Maximum couriers to return (1-200, default 50)."),
    }).strict(),
  ),
  operation(
    "list_trackings",
    "List AfterShip trackings",
    "List and filter shipment trackings in AfterShip by keyword, carrier slug, delivery tag, or order ID.",
    "read",
    z.object({
      keyword: z.string().trim().min(1).max(120).optional().describe("Optional search keyword (tracking number, title, order ID)."),
      slug: courierSlugSchema.optional().describe("Optional courier slug filter (e.g. usps, fedex, ups)."),
      tag: tagSchema.optional().describe("Optional delivery status tag filter (e.g. InTransit, Delivered, Exception)."),
      orderId: z.string().trim().min(1).max(120).optional().describe("Optional order ID filter."),
      limit: z.number().int().min(1).max(200).optional().describe("Maximum trackings per page (1-200, default 25)."),
      page: z.number().int().min(1).max(1000).optional().describe("Page number (default 1)."),
    }).strict(),
  ),
  operation(
    "get_tracking",
    "Get AfterShip tracking",
    "Retrieve detailed shipment status, carrier, expected delivery, and checkpoint history for a tracking ID.",
    "read",
    z.object({
      id: trackingIdSchema.describe("AfterShip tracking ID (from aftership_list_trackings)."),
    }).strict(),
  ),
  operation(
    "create_tracking",
    "Create AfterShip tracking",
    "Register a new shipment tracking number in AfterShip.",
    "write",
    z.object({
      trackingNumber: trackingNumberSchema.describe("Carrier tracking number."),
      slug: courierSlugSchema.optional().describe("Optional carrier slug (e.g. usps, fedex, ups). Auto-detected if omitted."),
      title: z.string().trim().min(1).max(200).optional().describe("Optional shipment title."),
      orderId: z.string().trim().min(1).max(120).optional().describe("Optional external order ID."),
      customerName: z.string().trim().min(1).max(120).optional().describe("Optional recipient or customer name."),
      note: z.string().trim().min(1).max(500).optional().describe("Optional internal note."),
    }).strict(),
  ),
  operation(
    "update_tracking",
    "Update AfterShip tracking",
    "Update metadata (title, order ID, customer name, note, or carrier slug) on an existing AfterShip tracking.",
    "write",
    z.object({
      id: trackingIdSchema.describe("AfterShip tracking ID to update."),
      slug: courierSlugSchema.optional().describe("Optional updated carrier slug."),
      title: z.string().trim().min(1).max(200).optional().describe("Optional updated title."),
      orderId: z.string().trim().min(1).max(120).optional().describe("Optional updated order ID."),
      customerName: z.string().trim().min(1).max(120).optional().describe("Optional updated customer name."),
      note: z.string().trim().min(1).max(500).optional().describe("Optional updated note."),
    }).strict().refine(
      (v) => v.slug !== undefined || v.title !== undefined || v.orderId !== undefined || v.customerName !== undefined || v.note !== undefined,
      "At least one field (slug, title, orderId, customerName, or note) must be provided",
    ),
  ),
  operation(
    "delete_tracking",
    "Delete AfterShip tracking",
    "Permanently delete a shipment tracking from AfterShip by tracking ID.",
    "destructive",
    z.object({
      id: trackingIdSchema.describe("AfterShip tracking ID to delete."),
    }).strict(),
  ),
] as const;

export type AfterShipOperation = (typeof aftershipOperations)[number];
export type AfterShipToolName = AfterShipOperation["name"];

const operationByName = new Map<string, AfterShipOperation>(
  aftershipOperations.map((op) => [op.name, op]),
);

export function aftershipOperation(name: string): AfterShipOperation | undefined {
  return operationByName.get(name);
}

export function aftershipRisk(name: string): "read" | "write" | "destructive" {
  return operationByName.get(name)?.risk ?? "write";
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return rest;
}

export const AFTERSHIP_TOOLS = aftershipOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.name === "aftership_delete_tracking",
    idempotentHint: op.risk === "read" || op.name === "aftership_update_tracking",
    openWorldHint: true,
  },
}));

const catalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: string }>(
  AFTERSHIP_TOOLS.map((tool) => {
    const riskLevel = aftershipRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isCurrentAfterShipCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = catalogHashes.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
