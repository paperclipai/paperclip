import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ABSTRACTAPI_API_URL = "https://emailreputation.abstractapi.com/v1";
export const ABSTRACTAPI_METHOD = "rest-api-key";

const emailSchema = z
  .string()
  .trim()
  .email()
  .max(254)
  .describe("Email address to analyze (for example user@example.com).");

export const ABSTRACTAPI_REPUTATION_SECTIONS = [
  "email_deliverability",
  "email_sender",
  "email_domain",
  "email_quality",
  "email_risk",
  "email_breaches",
] as const;

const sectionEnum = z.enum(ABSTRACTAPI_REPUTATION_SECTIONS);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `abstractapi_${name}`, title, description, risk, schema };
}

export const abstractApiOperations = [
  operation(
    "email_report",
    "Check email reputation",
    "Run a full Abstract API Email Reputation lookup returning deliverability, sender, domain WHOIS, quality, risk, and breach intelligence.",
    "read",
    z.object({
      email: emailSchema,
      fields: z
        .array(sectionEnum)
        .min(1)
        .max(ABSTRACTAPI_REPUTATION_SECTIONS.length)
        .optional()
        .describe("Optional subset of reputation sections to request."),
    }).strict(),
  ),
  operation(
    "deliverability",
    "Check email deliverability",
    "Verify email format, SMTP/MX deliverability status, MX records, and quality flags for an email address.",
    "read",
    z.object({
      email: emailSchema,
    }).strict(),
  ),
  operation(
    "email_domain",
    "Check email domain",
    "Inspect the email domain's age, registrar, registration dates, live-site status, and risky TLD status.",
    "read",
    z.object({
      email: emailSchema,
    }).strict(),
  ),
  operation(
    "email_risk",
    "Check email risk and breaches",
    "Assess address and domain risk status, known data breach exposure, and disposable or role-account quality flags.",
    "read",
    z.object({
      email: emailSchema,
    }).strict(),
  ),
  operation(
    "email_sender",
    "Check email sender",
    "Look up inferred sender name, email provider, and organization metadata for an email address.",
    "read",
    z.object({
      email: emailSchema,
    }).strict(),
  ),
] as const;

function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export const ABSTRACTAPI_TOOLS = abstractApiOperations.map(entry => ({
  name: entry.name,
  title: entry.title,
  description: entry.description,
  inputSchema: inputSchema(entry.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
}));

const operationsByName = new Map<string, (typeof abstractApiOperations)[number]>(
  abstractApiOperations.map(entry => [entry.name, entry]),
);

export function abstractApiRisk(name: string): "read" | "write" | "destructive" {
  return operationsByName.get(name)?.risk ?? "write";
}

const currentContracts = new Map(ABSTRACTAPI_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, abstractApiRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: abstractApiRisk(tool.name),
}]));

export function isCurrentAbstractApiCatalogEntry(entry: {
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
