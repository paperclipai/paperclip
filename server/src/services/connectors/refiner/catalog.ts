import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const REFINER_API_URL = "https://api.refiner.io/v1";
export const REFINER_METHOD = "rest-api-key";

const refinerUuidSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9_-]+$/, "Must be a valid Refiner UUID.")
  .refine((v) => v !== "." && v !== "..", "Must be a valid Refiner UUID.");

const pageSchema = z.number().int().min(1).optional();
const perPageSchema = z.number().int().min(1).max(100).optional();
const cursorSchema = z.string().trim().min(1).max(256).optional();

const primitiveAttrSchema = z.union([z.string().max(1000), z.number().finite(), z.boolean(), z.null()]);

function operation<T extends z.ZodType>(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write",
  schema: T,
) {
  return { name: `refiner_${key}`, title, description, risk, schema };
}

export const refinerOperations = [
  operation(
    "get_project",
    "Get Refiner project",
    "Verify connectivity and return the authenticated Refiner project UUID and name.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_team_stats",
    "Get Refiner team stats",
    "Retrieve Refiner team subscription plan and monthly usage statistics.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_forms",
    "List Refiner survey forms",
    "List in-product survey forms (CSAT, NPS, CES, custom) in the authenticated Refiner project.",
    "read",
    z
      .object({
        page: pageSchema.describe("Page number (1-based)."),
        perPage: perPageSchema.describe("Items per page (1-100)."),
        cursor: cursorSchema.describe("Pagination cursor from pagination.next_page_cursor."),
      })
      .strict(),
  ),
  operation(
    "list_responses",
    "List Refiner survey responses",
    "List submitted survey responses in the authenticated Refiner project.",
    "read",
    z
      .object({
        formUuid: refinerUuidSchema.optional().describe("Optional survey form UUID filter."),
        page: pageSchema.describe("Page number (1-based)."),
        perPage: perPageSchema.describe("Items per page (1-100)."),
        cursor: cursorSchema.describe("Pagination cursor from pagination.next_page_cursor."),
      })
      .strict(),
  ),
  operation(
    "list_contacts",
    "List Refiner contacts",
    "List tracked user contacts and their attributes in the authenticated Refiner project.",
    "read",
    z
      .object({
        segmentUuid: refinerUuidSchema.optional().describe("Optional segment UUID filter."),
        page: pageSchema.describe("Page number (1-based)."),
        perPage: perPageSchema.describe("Items per page (1-100)."),
        cursor: cursorSchema.describe("Pagination cursor from pagination.next_page_cursor."),
      })
      .strict(),
  ),
  operation(
    "list_segments",
    "List Refiner user segments",
    "List audience segments configured in the authenticated Refiner project.",
    "read",
    z
      .object({
        page: pageSchema.describe("Page number (1-based)."),
        perPage: perPageSchema.describe("Items per page (1-100)."),
        cursor: cursorSchema.describe("Pagination cursor from pagination.next_page_cursor."),
      })
      .strict(),
  ),
  operation(
    "identify_user",
    "Identify Refiner user",
    "Create or update a user contact and custom attributes in Refiner.",
    "write",
    z
      .object({
        id: z.string().trim().min(1).max(128).optional().describe("External user ID."),
        email: z.string().trim().email().max(255).optional().describe("User email address."),
        attributes: z
          .record(z.string().min(1).max(128), primitiveAttrSchema)
          .refine((attrs) => !Object.keys(attrs).some((k) => k === "id" || k === "email"), {
            message: "attributes must not contain reserved identity keys (id, email).",
          })
          .optional()
          .describe("Optional key-value user attributes (excluding reserved id/email keys)."),
      })
      .strict()
      .refine((v) => v.id !== undefined || v.email !== undefined, {
        message: "Provide at least one of id or email.",
      }),
  ),
  operation(
    "track_event",
    "Track Refiner user event",
    "Record a custom user event in Refiner for survey targeting and analytics.",
    "write",
    z
      .object({
        event: z.string().trim().min(1).max(128).describe("Event name to track."),
        id: z.string().trim().min(1).max(128).optional().describe("External user ID."),
        email: z.string().trim().email().max(255).optional().describe("User email address."),
      })
      .strict()
      .refine((v) => v.id !== undefined || v.email !== undefined, {
        message: "Provide at least one of id or email.",
      }),
  ),
] as const;

export const REFINER_TOOLS = refinerOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: z.toJSONSchema(op.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: false,
    idempotentHint: op.risk === "read" || op.name === "refiner_identify_user",
    openWorldHint: true,
  },
}));

const REFINER_RISKS = new Map(refinerOperations.map((op) => [op.name, op.risk]));

export function refinerRisk(name: string): "read" | "write" {
  return REFINER_RISKS.get(name) ?? "write";
}

const REFINER_HASHES = new Map(
  REFINER_TOOLS.map((tool) => [
    tool.name,
    { versionHash: descriptorHash(tool, refinerRisk(tool.name)), schemaHash: stableHash(tool.inputSchema) },
  ]),
);

export function isCurrentRefinerCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = REFINER_HASHES.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === refinerRisk(entry.toolName),
  );
}
