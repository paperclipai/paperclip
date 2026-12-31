import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DOCUSEAL_API_URL = "https://api.docuseal.com";
export const DOCUSEAL_METHOD = "rest-api-key";

const positiveIntId = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `docuseal_${name}`, title, description, risk, schema };
}

export const docusealOperations = [
  operation(
    "list_templates",
    "List DocuSeal templates",
    "List document signing templates in the connected DocuSeal account.",
    "read",
    z
      .object({
        q: z.string().min(1).max(256).optional().describe("Optional name search query."),
        folder: z.string().min(1).max(256).optional().describe("Optional folder name filter."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum templates per page (1-100)."),
        after: positiveIntId.optional().describe("Cursor ID to fetch templates after."),
      })
      .strict(),
  ),
  operation(
    "get_template",
    "Get DocuSeal template",
    "Return full metadata, fields, and submitter roles for a single DocuSeal template by ID.",
    "read",
    z
      .object({
        templateId: positiveIntId.describe("Numeric DocuSeal template ID."),
      })
      .strict(),
  ),
  operation(
    "list_submissions",
    "List DocuSeal submissions",
    "List document signature submissions, optionally filtered by template, status, or search query.",
    "read",
    z
      .object({
        templateId: positiveIntId.optional().describe("Optional numeric template ID filter."),
        status: z
          .enum(["pending", "completed", "declined", "expired"])
          .optional()
          .describe("Optional submission status filter."),
        q: z.string().min(1).max(256).optional().describe("Optional submitter email/name/slug search query."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum submissions per page (1-100)."),
        after: positiveIntId.optional().describe("Cursor ID to fetch submissions after."),
      })
      .strict(),
  ),
  operation(
    "get_submission",
    "Get DocuSeal submission",
    "Return status, submitters, and audit metadata for a single DocuSeal submission by ID.",
    "read",
    z
      .object({
        submissionId: positiveIntId.describe("Numeric DocuSeal submission ID."),
      })
      .strict(),
  ),
  operation(
    "list_submitters",
    "List DocuSeal submitters",
    "List individual signers/submitters across submissions.",
    "read",
    z
      .object({
        submissionId: positiveIntId.optional().describe("Optional numeric submission ID filter."),
        q: z.string().min(1).max(256).optional().describe("Optional email or name search query."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum submitters per page (1-100)."),
        after: positiveIntId.optional().describe("Cursor ID to fetch submitters after."),
      })
      .strict(),
  ),
  operation(
    "get_submitter",
    "Get DocuSeal submitter",
    "Return signing status and field values for a single DocuSeal submitter by ID.",
    "read",
    z
      .object({
        submitterId: positiveIntId.describe("Numeric DocuSeal submitter ID."),
      })
      .strict(),
  ),
  operation(
    "create_submission",
    "Create DocuSeal submission",
    "Create a new signature submission from a template for one or more signers.",
    "write",
    z
      .object({
        templateId: positiveIntId.describe("Numeric DocuSeal template ID."),
        sendEmail: z.boolean().optional().describe("Whether DocuSeal should send signature request emails (default true)."),
        order: z.enum(["preserved", "random"]).optional().describe("Signing order for multiple submitters."),
        submitters: z
          .array(
            z
              .object({
                email: z.string().email().max(320).describe("Signer email address."),
                role: z.string().min(1).max(128).optional().describe("Submitter role name from the template."),
                name: z.string().min(1).max(256).optional().describe("Optional signer display name."),
              })
              .strict(),
          )
          .min(1)
          .max(20)
          .describe("List of signers for this submission."),
      })
      .strict(),
  ),
  operation(
    "archive_submission",
    "Archive DocuSeal submission",
    "Archive an existing DocuSeal submission by ID.",
    "write",
    z
      .object({
        submissionId: positiveIntId.describe("Numeric DocuSeal submission ID to archive."),
      })
      .strict(),
  ),
] as const;

export const DOCUSEAL_TOOLS = docusealOperations.map(({ name, title, description, risk, schema }) => ({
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

export const DOCUSEAL_TOOL_BY_NAME = new Map<string, (typeof docusealOperations)[number]>(
  docusealOperations.map((op) => [op.name, op]),
);

export function docusealRisk(name: string): "read" | "write" | "destructive" {
  return DOCUSEAL_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  DOCUSEAL_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, docusealRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: docusealRisk(tool.name),
    },
  ]),
);

export function isCurrentDocusealCatalogEntry(entry: {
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

export function isDocusealConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "docuseal" &&
    connection.config.connectionMethodKey === DOCUSEAL_METHOD &&
    (connection.config.url === DOCUSEAL_API_URL ||
      connection.config.url === `${DOCUSEAL_API_URL}/`)
  );
}
