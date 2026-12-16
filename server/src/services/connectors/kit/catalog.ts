import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const KIT_API_URL = "https://api.kit.com/v4";
export const KIT_METHOD = "rest-api-key";

const NUMERIC_ID_RE = /^[0-9]{1,20}$/;

const numericIdSchema = (label: string) =>
  z.string().trim().regex(NUMERIC_ID_RE, `${label} must be a numeric Kit ID.`);

const cursorSchema = z.string().trim().min(1).max(512).optional();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `kit_${name}`, title, description, risk, schema };
}

export const kitOperations = [
  operation(
    "get_account",
    "Get Kit account",
    "Retrieve the authenticated Kit (ConvertKit) user and account details, plan type, and primary email.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_subscribers",
    "List Kit subscribers",
    "List subscribers in the connected Kit account with optional status, email filter, and cursor pagination.",
    "read",
    z.object({
      status: z.enum(["active", "inactive", "bounced", "complained", "cancelled", "all"]).optional().describe("Optional subscriber state filter."),
      emailAddress: z.string().trim().email().max(320).optional().describe("Optional exact email address filter."),
      perPage: z.number().int().min(1).max(500).optional().describe("Subscribers per page (1-500, default 50)."),
      after: cursorSchema.describe("Optional forward pagination cursor."),
      before: cursorSchema.describe("Optional backward pagination cursor."),
    }).strict(),
  ),
  operation(
    "get_subscriber",
    "Get Kit subscriber",
    "Retrieve full profile, state, and custom fields for a Kit subscriber by numeric subscriberId.",
    "read",
    z.object({
      subscriberId: numericIdSchema("Subscriber ID").describe("Numeric Kit subscriber ID."),
    }).strict(),
  ),
  operation(
    "list_tags",
    "List Kit tags",
    "List subscriber tags in the connected Kit account with optional cursor pagination.",
    "read",
    z.object({
      perPage: z.number().int().min(1).max(500).optional().describe("Tags per page (1-500, default 50)."),
      after: cursorSchema.describe("Optional forward pagination cursor."),
      before: cursorSchema.describe("Optional backward pagination cursor."),
    }).strict(),
  ),
  operation(
    "list_forms",
    "List Kit forms",
    "List signup forms in the connected Kit account with optional status, type, and cursor pagination.",
    "read",
    z.object({
      status: z.enum(["active", "archived", "trashed"]).optional().describe("Optional form status filter."),
      type: z.enum(["embed", "hosted"]).optional().describe("Optional form type filter."),
      perPage: z.number().int().min(1).max(500).optional().describe("Forms per page (1-500, default 50)."),
      after: cursorSchema.describe("Optional forward pagination cursor."),
      before: cursorSchema.describe("Optional backward pagination cursor."),
    }).strict(),
  ),
  operation(
    "list_sequences",
    "List Kit sequences",
    "List automated email sequences in the connected Kit account.",
    "read",
    z.object({
      perPage: z.number().int().min(1).max(500).optional().describe("Sequences per page (1-500, default 50)."),
      after: cursorSchema.describe("Optional forward pagination cursor."),
      before: cursorSchema.describe("Optional backward pagination cursor."),
    }).strict(),
  ),
  operation(
    "list_broadcasts",
    "List Kit broadcasts",
    "List email broadcasts in the connected Kit account.",
    "read",
    z.object({
      perPage: z.number().int().min(1).max(500).optional().describe("Broadcasts per page (1-500, default 50)."),
      after: cursorSchema.describe("Optional forward pagination cursor."),
      before: cursorSchema.describe("Optional backward pagination cursor."),
    }).strict(),
  ),
  operation(
    "upsert_subscriber",
    "Upsert Kit subscriber",
    "Create a new Kit subscriber or update an existing subscriber matched by emailAddress.",
    "write",
    z.object({
      emailAddress: z.string().trim().email().max(320).describe("Subscriber email address."),
      firstName: z.string().trim().min(1).max(200).optional().describe("Optional subscriber first name."),
      state: z.enum(["active", "inactive"]).optional().describe("Optional subscriber state (default 'active')."),
      fields: z.record(z.string().min(1).max(100), z.string().max(2000)).optional().describe("Optional custom field key/value map."),
    }).strict(),
  ),
  operation(
    "create_tag",
    "Create Kit tag",
    "Create a new subscriber tag in the connected Kit account.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(200).describe("Tag name."),
    }).strict(),
  ),
  operation(
    "tag_subscriber",
    "Tag Kit subscriber",
    "Apply an existing Kit tag to an existing subscriber by numeric tagId and subscriberId.",
    "write",
    z.object({
      tagId: numericIdSchema("Tag ID").describe("Numeric Kit tag ID."),
      subscriberId: numericIdSchema("Subscriber ID").describe("Numeric Kit subscriber ID."),
    }).strict(),
  ),
];

export const KIT_TOOLS = kitOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    idempotentHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function kitRisk(name: string): "read" | "write" | "destructive" {
  return kitOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(KIT_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, kitRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: kitRisk(tool.name),
}]));

export function isCurrentKitCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
    && current.versionHash === entry.versionHash
    && current.schemaHash === entry.schemaHash
    && current.riskLevel === entry.riskLevel,
  );
}

export function isKitConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "kit"
    && methodKey === KIT_METHOD
    && (url === KIT_API_URL || url === `${KIT_API_URL}/`);
}
