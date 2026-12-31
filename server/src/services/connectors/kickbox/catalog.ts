import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const KICKBOX_API_URL = "https://api.kickbox.com";
export const KICKBOX_OPEN_API_URL = "https://open.kickbox.com";
export const KICKBOX_METHOD = "api-key";

const emailSchema = z.string().trim().email().max(254);
const domainSchema = z.string().trim().toLowerCase().regex(
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/,
  "Domain must be a valid DNS domain name (e.g. mailinator.com).",
);
const batchIdSchema = z.number().int().min(1).max(2_147_483_647);

function operation(
  key: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `kickbox_${key}`, title, description, risk, schema };
}

export const kickboxOperations = [
  operation(
    "verify_email",
    "Verify email address",
    "Verify an email address via Kickbox to check deliverability, Sendex quality score, disposable/role/free/accept-all flags, and remaining credit balance.",
    "read",
    z.object({
      email: emailSchema.describe("Email address to verify."),
      timeoutMs: z.number().int().min(1000).max(30000).optional().describe("Optional verification timeout in milliseconds (1000–30000, default 6000)."),
    }).strict(),
  ),
  operation(
    "check_batch_status",
    "Check Kickbox batch status",
    "Check the processing status, totals, and progress of an existing Kickbox batch email verification job by numeric batch ID.",
    "read",
    z.object({
      batchId: batchIdSchema.describe("Numeric Kickbox batch job ID."),
    }).strict(),
  ),
  operation(
    "check_disposable_domain",
    "Check disposable email domain",
    "Check whether a domain is a known disposable or temporary email provider using Kickbox's open disposable-domain lookup.",
    "read",
    z.object({
      domain: domainSchema.describe("Email domain to check (e.g. mailinator.com)."),
    }).strict(),
  ),
];

export const KICKBOX_TOOLS = kickboxOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function kickboxRisk(name: string): "read" | "write" | "destructive" {
  return kickboxOperations.find((entry) => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(KICKBOX_TOOLS.map((tool) => [tool.name, {
  versionHash: descriptorHash(tool, kickboxRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: kickboxRisk(tool.name),
}]));

export function isCurrentKickboxCatalogEntry(entry: {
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

export function isKickboxConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "kickbox"
    && connection.config.connectionMethodKey === KICKBOX_METHOD
    && (connection.config.url === KICKBOX_API_URL || connection.config.url === `${KICKBOX_API_URL}/`);
}
