import { isIP } from "node:net";
import { z } from "zod";
import { isPublicIpAddress } from "../../../lib/ip-address.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const URLSCAN_DEFAULT_URL = "https://urlscan.io/api/v1";
export const URLSCAN_METHOD = "rest-api-key";

export function isSafePublicHttpUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    return false;
  }
  const bareHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(bareHost) !== 0) return isPublicIpAddress(bareHost);
  return hostname.includes(".");
}

const publicUrlSchema = z.string().trim().min(8).max(2048).refine(
  isSafePublicHttpUrl,
  "URL must be an http(s) URL without embedded credentials, localhost/local/internal hostnames, or private/reserved IP literals.",
);

const uuidSchema = z.string().trim().regex(
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  "Scan UUID must be a standard UUID.",
);

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `urlscan_${name}`, title, description, risk, schema };
}

export const urlscanOperations = [
  operation(
    "search",
    "Search urlscan.io scans",
    "Search historical urlscan.io web scans by domain, IP, ASN, page title, or Elastic query syntax.",
    "read",
    z.object({
      q: z.string().trim().min(1).max(512).describe("Search query (for example, domain:example.com)."),
      size: z.number().int().min(1).max(100).optional().describe("Maximum scan results to return (1-100, default 10)."),
      searchAfter: z.string().trim().min(1).max(256).optional().describe("Pagination cursor from a previous search response."),
    }).strict(),
  ),
  operation(
    "get_result",
    "Get urlscan.io scan result",
    "Retrieve page metadata, verdicts, stats, and screenshot URL for a completed urlscan.io scan by UUID.",
    "read",
    z.object({
      uuid: uuidSchema.describe("urlscan.io scan UUID."),
    }).strict(),
  ),
  operation(
    "submit_scan",
    "Submit URL to urlscan.io",
    "Submit a public http(s) URL for asynchronous headless scanning on urlscan.io.",
    "write",
    z.object({
      url: publicUrlSchema.describe("Public http(s) URL to scan."),
      visibility: z.enum(["public", "unlisted", "private"]).optional().describe("Scan visibility level (default unlisted)."),
      tags: z.array(z.string().trim().min(1).max(64)).max(10).optional().describe("Optional tags (up to 10)."),
    }).strict(),
  ),
] as const;

const operationMap = new Map<string, (typeof urlscanOperations)[number]>(
  urlscanOperations.map((op) => [op.name, op]),
);

const toInputSchema = (schema: z.ZodType) => {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return jsonSchema;
};

export const URLSCAN_TOOLS = urlscanOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toInputSchema(op.schema),
  annotations: {
    readOnlyHint: op.risk === "read",
    destructiveHint: op.risk === "destructive",
    idempotentHint: op.risk === "read",
    openWorldHint: true,
  },
}));

const currentDescriptors = new Map(
  URLSCAN_TOOLS.map((tool) => {
    const risk = operationMap.get(tool.name)?.risk ?? "write";
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export const urlscanRisk = (name: string) => operationMap.get(name)?.risk ?? "write";

export function isCurrentUrlscanCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentDescriptors.get(entry.toolName);
  return Boolean(
    current
    && entry.versionHash === current.versionHash
    && entry.schemaHash === current.schemaHash
    && entry.riskLevel === current.risk,
  );
}

export function isUrlscanConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "urlscan"
    && connection.config.connectionMethodKey === URLSCAN_METHOD
    && (connection.config.url === URLSCAN_DEFAULT_URL || connection.config.url === `${URLSCAN_DEFAULT_URL}/`);
}
