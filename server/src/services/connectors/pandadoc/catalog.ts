import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const PANDADOC_API_URL = "https://api.pandadoc.com/public/v1";
export const PANDADOC_METHOD = "rest-api-key";

const SAFE_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

const safeIdSchema = (label: string) =>
  z.string().trim().regex(SAFE_ID_RE, `${label} must be a valid PandaDoc ID (letters, digits, '_' or '-').`);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `pandadoc_${name}`, title, description, risk, schema };
}

export const pandadocOperations = [
  operation(
    "list_documents",
    "List PandaDoc documents",
    "List PandaDoc documents with optional search query, status filter, and pagination.",
    "read",
    z.object({
      q: z.string().trim().min(1).max(200).optional().describe("Optional search query by document name or reference number."),
      status: z.number().int().min(0).max(20).optional().describe("Optional numeric PandaDoc document status code (e.g. 0=draft, 1=sent, 2=completed)."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum documents per page (1-100, default 20)."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
    }).strict(),
  ),
  operation(
    "get_document",
    "Get PandaDoc document",
    "Retrieve status and summary metadata for a PandaDoc document by documentId.",
    "read",
    z.object({
      documentId: safeIdSchema("Document ID").describe("PandaDoc document ID (e.g. 'tAtCf8LT8Eay4jVqSRgn79')."),
    }).strict(),
  ),
  operation(
    "get_document_details",
    "Get PandaDoc document details",
    "Retrieve full details, recipients, tokens, fields, and reference number for a PandaDoc document by documentId.",
    "read",
    z.object({
      documentId: safeIdSchema("Document ID").describe("PandaDoc document ID."),
    }).strict(),
  ),
  operation(
    "list_templates",
    "List PandaDoc templates",
    "List reusable PandaDoc templates with optional search query and pagination.",
    "read",
    z.object({
      q: z.string().trim().min(1).max(200).optional().describe("Optional search query by template name."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum templates per page (1-100, default 20)."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
    }).strict(),
  ),
  operation(
    "list_contacts",
    "List PandaDoc contacts",
    "List PandaDoc contacts with optional email filter and pagination.",
    "read",
    z.object({
      email: z.string().trim().email().max(320).optional().describe("Optional exact email filter."),
      count: z.number().int().min(1).max(100).optional().describe("Maximum contacts per page (1-100, default 20)."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
    }).strict(),
  ),
  operation(
    "list_folders",
    "List PandaDoc document folders",
    "List PandaDoc document folders with optional pagination.",
    "read",
    z.object({
      count: z.number().int().min(1).max(100).optional().describe("Maximum folders per page (1-100, default 20)."),
      page: z.number().int().min(1).max(1000).optional().describe("1-based page number (default 1)."),
    }).strict(),
  ),
  operation(
    "create_document_from_template",
    "Create PandaDoc document from template",
    "Create a new draft PandaDoc document from an existing template UUID and recipient list.",
    "write",
    z.object({
      name: z.string().trim().min(1).max(255).describe("Document title."),
      templateUuid: safeIdSchema("Template UUID").describe("PandaDoc template UUID."),
      recipients: z.array(
        z.object({
          email: z.string().trim().email().max(320),
          firstName: z.string().trim().min(1).max(100).optional(),
          lastName: z.string().trim().min(1).max(100).optional(),
          role: z.string().trim().min(1).max(100).optional(),
        }).strict(),
      ).min(1).max(50).describe("Recipients for the document."),
      tokens: z.array(
        z.object({
          name: z.string().trim().min(1).max(100),
          value: z.string().max(2000),
        }).strict(),
      ).max(100).optional().describe("Optional template variable tokens."),
      tags: z.array(z.string().trim().min(1).max(100)).max(20).optional().describe("Optional document tags."),
    }).strict(),
  ),
  operation(
    "send_document",
    "Send PandaDoc document",
    "Send a draft PandaDoc document to its configured recipients.",
    "write",
    z.object({
      documentId: safeIdSchema("Document ID").describe("PandaDoc draft document ID to send."),
      subject: z.string().trim().min(1).max(255).optional().describe("Optional email subject."),
      message: z.string().trim().max(4000).optional().describe("Optional email message body."),
      silent: z.boolean().optional().describe("When true, transition document to sent without emailing recipients."),
    }).strict(),
  ),
  operation(
    "create_contact",
    "Create PandaDoc contact",
    "Create a new contact in PandaDoc.",
    "write",
    z.object({
      email: z.string().trim().email().max(320).describe("Contact email address."),
      firstName: z.string().trim().min(1).max(100).optional().describe("Optional first name."),
      lastName: z.string().trim().min(1).max(100).optional().describe("Optional last name."),
      company: z.string().trim().min(1).max(200).optional().describe("Optional company name."),
      jobTitle: z.string().trim().min(1).max(200).optional().describe("Optional job title."),
    }).strict(),
  ),
];

export const PANDADOC_TOOLS = pandadocOperations.map(({ name, title, description, risk, schema }) => ({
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

export function pandadocRisk(name: string): "read" | "write" | "destructive" {
  return pandadocOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(PANDADOC_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, pandadocRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: pandadocRisk(tool.name),
}]));

export function isCurrentPandadocCatalogEntry(entry: {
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

export function isPandadocConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  const methodKey = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  const url = connection.config?.url;
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "pandadoc"
    && methodKey === PANDADOC_METHOD
    && (url === PANDADOC_API_URL || url === `${PANDADOC_API_URL}/`);
}
