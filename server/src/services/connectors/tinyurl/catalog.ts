import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const TINYURL_API_URL = "https://api.tinyurl.com";
export const TINYURL_METHOD = "rest-api-key";

const domainSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9.-]{0,126}[a-z0-9])?$/i)
  .describe("Short link domain (defaults to tinyurl.com).");

const aliasSchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,128}$/)
  .describe("Short link alias.");

const httpUrlSchema = z
  .string()
  .url()
  .max(4096)
  .refine((value) => /^https?:\/\//i.test(value), { message: "URL must start with http:// or https://." })
  .describe("Destination HTTP(S) URL.");

const linkTypeSchema = z
  .enum(["available", "archived"])
  .optional()
  .describe("Link state to query: available (default) or archived.");

const isoTimestampSchema = z
  .string()
  .min(10)
  .max(64)
  .optional()
  .describe("Optional ISO-8601 date/time filter.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `tinyurl_${name}`, title, description, risk, schema };
}

export const tinyurlOperations = [
  operation(
    "count_links",
    "Count short links",
    "Return the count of available or archived short links in the connected TinyURL account.",
    "read",
    z.object({
      type: linkTypeSchema,
      from: isoTimestampSchema,
      to: isoTimestampSchema,
    }).strict(),
  ),
  operation(
    "list_links",
    "List short links",
    "List available or archived short links in the connected TinyURL account.",
    "read",
    z.object({
      type: linkTypeSchema,
      from: isoTimestampSchema,
      to: isoTimestampSchema,
    }).strict(),
  ),
  operation(
    "get_link",
    "Get short link",
    "Fetch metadata, destination URL, and hit count for a specific TinyURL short link by domain and alias.",
    "read",
    z.object({
      alias: aliasSchema,
      domain: domainSchema.optional(),
    }).strict(),
  ),
  operation(
    "create_link",
    "Create short link",
    "Create a new TinyURL short link for a destination HTTP(S) URL with optional custom alias, domain, tags, expiration, and description.",
    "write",
    z.object({
      url: httpUrlSchema,
      domain: domainSchema.optional(),
      alias: aliasSchema.optional(),
      tags: z.array(z.string().min(1).max(64)).max(20).optional().describe("Optional tags to attach to the link."),
      expiresAt: z.string().min(10).max(64).optional().describe("Optional ISO-8601 expiration timestamp."),
      description: z.string().max(500).optional().describe("Optional internal link description."),
    }).strict(),
  ),
  operation(
    "update_link",
    "Update short link metadata",
    "Update alias, domain, tags, expiration, or description for an existing TinyURL short link.",
    "write",
    z.object({
      alias: aliasSchema,
      domain: domainSchema.optional(),
      newDomain: domainSchema.optional(),
      newAlias: aliasSchema.optional(),
      tags: z.array(z.string().min(1).max(64)).max(20).optional(),
      expiresAt: z.string().min(10).max(64).nullable().optional(),
      description: z.string().max(500).optional(),
    }).strict().refine(
      (value) =>
        value.newDomain !== undefined
        || value.newAlias !== undefined
        || value.tags !== undefined
        || value.expiresAt !== undefined
        || value.description !== undefined,
      { message: "Provide at least one field to update (newDomain, newAlias, tags, expiresAt, or description)." },
    ),
  ),
  operation(
    "change_destination",
    "Change short link destination",
    "Update the destination HTTP(S) URL of an existing TinyURL short link.",
    "write",
    z.object({
      alias: aliasSchema,
      domain: domainSchema.optional(),
      url: httpUrlSchema,
    }).strict(),
  ),
  operation(
    "archive_link",
    "Archive short link",
    "Archive an existing TinyURL short link so it is moved out of the active available links list.",
    "write",
    z.object({
      alias: aliasSchema,
      domain: domainSchema.optional(),
    }).strict(),
  ),
];

export const TINYURL_TOOLS = tinyurlOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: { readOnlyHint: risk === "read", destructiveHint: risk === "destructive", openWorldHint: true },
}));

export function tinyurlRisk(name: string): "read" | "write" | "destructive" {
  return tinyurlOperations.find(entry => entry.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(TINYURL_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, tinyurlRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: tinyurlRisk(tool.name),
}]));

export function isCurrentTinyurlCatalogEntry(entry: {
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

export function isTinyurlConnection(connection: { transport: string; config?: Record<string, unknown> }) {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "tinyurl"
    && connection.config.connectionMethodKey === TINYURL_METHOD
    && (connection.config.url === TINYURL_API_URL || connection.config.url === `${TINYURL_API_URL}/`);
}
