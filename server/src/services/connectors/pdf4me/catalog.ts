import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PDF4ME_API_URL = "https://api.pdf4me.com/api/v2";
export const PDF4ME_METHOD = "rest-api-key";

const docContentField = z
  .string()
  .min(1)
  .max(3_000_000)
  .describe("Base64-encoded document contents.");

const docNameField = z
  .string()
  .min(1)
  .max(256)
  .refine((v) => !v.includes("/") && !v.includes("\\") && v !== "." && v !== "..", {
    message: "docName must be a plain filename without path separators.",
  })
  .describe("Filename with extension (e.g. 'report.pdf', 'notes.docx').");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `pdf4me_${name}`, title, description, risk, schema };
}

export const pdf4meOperations = [
  operation(
    "get_pdf_metadata",
    "Get PDF metadata",
    "Extract page count, PDF version, dimensions, encryption, signature status, and document metadata from a base64 PDF.",
    "read",
    z
      .object({
        docContent: docContentField,
        docName: docNameField,
      })
      .strict(),
  ),
  operation(
    "extract_text_by_expression",
    "Extract PDF text by expression",
    "Search and extract text matching a regular expression or keyword pattern from a base64 PDF.",
    "read",
    z
      .object({
        docContent: docContentField,
        docName: docNameField,
        expression: z.string().min(1).max(500).describe("Regular expression or text pattern to match."),
        pageSequence: z.string().min(1).max(128).optional().describe("Optional page range (e.g. '1-3' or 'all')."),
      })
      .strict(),
  ),
  operation(
    "convert_to_pdf",
    "Convert document to PDF",
    "Convert an Office document, HTML, text, or image file (base64) into a PDF via PDF4me.",
    "write",
    z
      .object({
        docContent: docContentField,
        docName: docNameField,
      })
      .strict(),
  ),
  operation(
    "compress_pdf",
    "Compress PDF",
    "Optimize and reduce the file size of a base64 PDF document.",
    "write",
    z
      .object({
        docContent: docContentField,
        docName: docNameField,
        optimizeProfile: z
          .enum(["Default", "Web", "Print", "Max"])
          .optional()
          .describe("Compression profile (Default, Web, Print, or Max)."),
      })
      .strict(),
  ),
  operation(
    "merge_pdfs",
    "Merge PDFs",
    "Combine two or more base64 PDF documents into a single merged PDF in array order.",
    "write",
    z
      .object({
        docContents: z
          .array(docContentField)
          .min(2)
          .max(20)
          .describe("Ordered list of 2-20 base64-encoded PDF documents to merge."),
        docName: docNameField,
      })
      .strict(),
  ),
] as const;

export const PDF4ME_TOOLS = pdf4meOperations.map(
  ({ name, title, description, risk, schema }) => ({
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
  }),
);

export const PDF4ME_TOOL_BY_NAME = new Map<
  string,
  (typeof pdf4meOperations)[number]
>(pdf4meOperations.map((op) => [op.name, op]));

export function pdf4meRisk(name: string): "read" | "write" | "destructive" {
  return PDF4ME_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  PDF4ME_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, pdf4meRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: pdf4meRisk(tool.name),
    },
  ]),
);

export function isCurrentPdf4meCatalogEntry(entry: {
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

export function isPdf4meConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "pdf4me" &&
    connection.config.connectionMethodKey === PDF4ME_METHOD &&
    (connection.config.url === PDF4ME_API_URL ||
      connection.config.url === `${PDF4ME_API_URL}/`)
  );
}
