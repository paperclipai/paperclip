import { z } from "zod";
import { LINKEDIN_API_URL } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export { LINKEDIN_API_URL };
export const LINKEDIN_API_VERSION = "202611";
export const LINKEDIN_METHODS = new Set(["managed", "oauth-own-app"]);

export const linkedInPostUrnSchema = z
  .string()
  .regex(/^urn:li:(?:ugcPost|share):[A-Za-z0-9_-]{1,128}$/, "Expected a LinkedIn post URN (urn:li:share:... or urn:li:ugcPost:...).");

const httpsUrlSchema = z
  .string()
  .url()
  .max(2048)
  .refine((value) => value.startsWith("https://"), "Article source URL must use https://");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `linkedin_${name}`, title, description, risk, schema };
}

export const linkedInOperations = [
  operation(
    "get_profile",
    "Get LinkedIn profile",
    "Read the signed-in LinkedIn member's OpenID Connect profile (name, email, picture, and person URN).",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "create_post",
    "Publish LinkedIn post",
    "Publish a personal post on LinkedIn under the connected member's account. Supports text posts and optional link/article attachments. Public external broadcast — requires explicit governance.",
    "destructive",
    z
      .object({
        text: z
          .string()
          .trim()
          .min(1, "Post text cannot be empty.")
          .max(3000, "LinkedIn post text must be 3,000 characters or fewer.")
          .describe("Body text of the LinkedIn post (max 3,000 characters)."),
        visibility: z
          .enum(["PUBLIC", "CONNECTIONS"])
          .optional()
          .describe("Audience visibility on LinkedIn. Defaults to PUBLIC."),
        article: z
          .object({
            source: httpsUrlSchema.describe("HTTPS URL of the shared article or link."),
            title: z.string().trim().min(1).max(200).describe("Title displayed on the link card."),
            description: z.string().trim().max(500).optional().describe("Optional summary for the link card."),
          })
          .strict()
          .optional()
          .describe("Optional article/link attachment."),
      })
      .strict(),
  ),
  operation(
    "delete_post",
    "Delete LinkedIn post",
    "Permanently delete a personal LinkedIn post by its URN (urn:li:share:... or urn:li:ugcPost:...).",
    "destructive",
    z
      .object({
        postUrn: linkedInPostUrnSchema.describe("URN of the LinkedIn post to delete."),
      })
      .strict(),
  ),
] as const;

export const LINKEDIN_TOOLS = linkedInOperations.map(({ name, title, description, risk, schema }) => ({
  name,
  title,
  description,
  inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: risk === "read",
    destructiveHint: risk === "destructive",
    openWorldHint: true,
  },
}));

export function linkedInRisk(name: string): "read" | "write" | "destructive" {
  return linkedInOperations.find((candidate) => candidate.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  LINKEDIN_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, linkedInRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: linkedInRisk(tool.name),
    },
  ]),
);

export function isCurrentLinkedInCatalogEntry(entry: {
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

export function isLinkedInConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  const methodKey = typeof connection.config?.connectionMethodKey === "string"
    ? connection.config.connectionMethodKey
    : "";
  return (
    connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "linkedin"
    && LINKEDIN_METHODS.has(methodKey)
    && (connection.config.url === LINKEDIN_API_URL || connection.config.url === `${LINKEDIN_API_URL}/`)
  );
}
