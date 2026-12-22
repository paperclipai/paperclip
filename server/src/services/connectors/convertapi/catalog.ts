import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const CONVERTAPI_API_URL = "https://v2.convertapi.com";
export const CONVERTAPI_METHOD = "rest-api-key";

const formatSlug = z
  .string()
  .min(1)
  .max(16)
  .regex(/^[a-z0-9]+$/, "Format must be a lowercase alphanumeric file format (e.g. 'pdf', 'docx', 'txt', 'png').");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
  inputSchemaOverride?: Record<string, unknown>,
) {
  return { name: `convertapi_${name}`, title, description, risk, schema, inputSchemaOverride };
}

const convertFileJsonSchema: Record<string, unknown> = {
  ...(z.toJSONSchema(
    z
      .object({
        fromFormat: formatSlug.describe("Source format (e.g. 'txt', 'docx', 'html', 'pdf')."),
        toFormat: formatSlug.describe("Target format (e.g. 'pdf', 'png', 'txt', 'jpg')."),
        fileUrl: z.string().url().max(2048).optional().describe("Publicly reachable HTTPS URL of the source file."),
        fileData: z.string().min(1).max(2_000_000).optional().describe("Base64-encoded file contents."),
        fileName: z.string().min(1).max(256).optional().describe("File name when providing fileData (e.g. 'notes.txt')."),
        storeFile: z.boolean().optional().describe("Store output file on ConvertAPI and return a download URL (default true)."),
      })
      .strict(),
  ) as Record<string, unknown>),
  oneOf: [
    {
      required: ["fileUrl"],
      not: { anyOf: [{ required: ["fileData"] }, { required: ["fileName"] }] },
    },
    {
      required: ["fileData", "fileName"],
      not: { required: ["fileUrl"] },
    },
  ],
};

export const convertapiOperations = [
  operation(
    "get_user",
    "Get ConvertAPI account usage",
    "Return account status, total conversion quota, conversions consumed, and remaining seconds.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "get_converter_info",
    "Get ConvertAPI converter info",
    "Return supported parameters and description for converting from one format to another (e.g. txt to pdf).",
    "read",
    z
      .object({
        fromFormat: formatSlug.describe("Source format (e.g. 'txt', 'docx', 'pdf', 'web')."),
        toFormat: formatSlug.describe("Target format (e.g. 'pdf', 'png', 'txt', 'jpg')."),
      })
      .strict(),
  ),
  operation(
    "list_converters",
    "List ConvertAPI converters",
    "Search available ConvertAPI format converters by keyword or tag.",
    "read",
    z
      .object({
        query: z.string().min(1).max(128).optional().describe("Optional keyword filter matched against title/description."),
        tag: z.string().min(1).max(64).optional().describe("Optional tag filter (e.g. 'pdf', 'image', 'office')."),
        limit: z.number().int().min(1).max(50).optional().describe("Maximum converters to return (1-50, default 20)."),
      })
      .strict(),
  ),
  operation(
    "convert_file",
    "Convert file with ConvertAPI",
    "Convert a remote file URL or base64-encoded file from one format to another.",
    "write",
    z.union([
      z
        .object({
          fromFormat: formatSlug.describe("Source format (e.g. 'txt', 'docx', 'html', 'pdf')."),
          toFormat: formatSlug.describe("Target format (e.g. 'pdf', 'png', 'txt', 'jpg')."),
          fileUrl: z.string().url().max(2048).describe("Publicly reachable HTTPS URL of the source file."),
          storeFile: z.boolean().optional().describe("Store output file on ConvertAPI and return a download URL (default true)."),
        })
        .strict(),
      z
        .object({
          fromFormat: formatSlug.describe("Source format (e.g. 'txt', 'docx', 'html', 'pdf')."),
          toFormat: formatSlug.describe("Target format (e.g. 'pdf', 'png', 'txt', 'jpg')."),
          fileData: z.string().min(1).max(2_000_000).describe("Base64-encoded file contents."),
          fileName: z.string().min(1).max(256).describe("File name when providing fileData (e.g. 'notes.txt')."),
          storeFile: z.boolean().optional().describe("Store output file on ConvertAPI and return a download URL (default true)."),
        })
        .strict(),
    ]),
    convertFileJsonSchema,
  ),
  operation(
    "convert_web_to_pdf",
    "Convert web page to PDF",
    "Render a public web page URL into a PDF document via ConvertAPI.",
    "write",
    z
      .object({
        url: z.string().url().max(2048).describe("Public web page URL to render."),
        storeFile: z.boolean().optional().describe("Store output PDF and return a download URL (default true)."),
        pageSize: z.enum(["a4", "letter", "legal"]).optional().describe("Optional PDF page size."),
        pageOrientation: z.enum(["portrait", "landscape"]).optional().describe("Optional PDF page orientation."),
      })
      .strict(),
  ),
  operation(
    "extract_pdf_text",
    "Extract text from PDF",
    "Convert a PDF file URL to plain text via ConvertAPI.",
    "write",
    z
      .object({
        fileUrl: z.string().url().max(2048).describe("Publicly reachable URL of the PDF file."),
        storeFile: z.boolean().optional().describe("Store output TXT file and return a download URL (default true)."),
      })
      .strict(),
  ),
] as const;

export const CONVERTAPI_TOOLS = convertapiOperations.map(
  ({ name, title, description, risk, schema, inputSchemaOverride }) => ({
    name,
    title,
    description,
    inputSchema: inputSchemaOverride ?? (z.toJSONSchema(schema) as Record<string, unknown>),
    annotations: {
      readOnlyHint: risk === "read",
      destructiveHint: risk === "destructive",
      idempotentHint: risk === "read",
      openWorldHint: true,
    },
  }),
);

export const CONVERTAPI_TOOL_BY_NAME = new Map<
  string,
  (typeof convertapiOperations)[number]
>(convertapiOperations.map((op) => [op.name, op]));

export function convertapiRisk(name: string): "read" | "write" | "destructive" {
  return CONVERTAPI_TOOL_BY_NAME.get(name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  CONVERTAPI_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, convertapiRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: convertapiRisk(tool.name),
    },
  ]),
);

export function isCurrentConvertapiCatalogEntry(entry: {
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

export function isConvertapiConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "convertapi" &&
    connection.config.connectionMethodKey === CONVERTAPI_METHOD &&
    (connection.config.url === CONVERTAPI_API_URL ||
      connection.config.url === `${CONVERTAPI_API_URL}/`)
  );
}
