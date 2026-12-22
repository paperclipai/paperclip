import { isIP } from "node:net";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const IPINFO_API_URL = "https://ipinfo.io";
export const IPINFO_METHOD = "rest-api-key";
const ipAddress = z
  .string()
  .trim()
  .min(2)
  .max(45)
  .refine((value) => isIP(value) !== 0, "Must be a valid IPv4 or IPv6 address");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `ipinfo_${name}`, title, description, risk, schema };
}

export const ipinfoOperations = [
  operation(
    "get_account",
    "Get IPinfo account quota",
    "Retrieve request usage, monthly quota limits, and enabled feature tiers for the authenticated IPinfo token without exposing the token.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "lookup_ip",
    "Lookup IP address",
    "Look up geolocation, hostname, ASN organization, postal code, and timezone for a single IPv4 or IPv6 address.",
    "read",
    z.object({
      ip: ipAddress.describe("IPv4 or IPv6 address to look up (e.g. 8.8.8.8)."),
    }).strict(),
  ),
  operation(
    "get_current_ip",
    "Get current IP geolocation",
    "Look up geolocation, hostname, and ASN organization for the caller's current egress IP address.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "batch_lookup",
    "Batch lookup IP addresses",
    "Look up geolocation and ASN metadata for up to 100 IPv4 or IPv6 addresses in a single request.",
    "read",
    z.object({
      ips: z.array(ipAddress).min(1).max(100).describe("Array of 1 to 100 IPv4 or IPv6 addresses to look up."),
    }).strict(),
  ),
];

export const IPINFO_TOOLS = ipinfoOperations.map(({ name, title, description, risk, schema }) => ({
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

export function ipinfoRisk(name: string): "read" | "write" | "destructive" {
  return ipinfoOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  IPINFO_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, ipinfoRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: ipinfoRisk(tool.name),
    },
  ]),
);

export function isCurrentIpinfoCatalogEntry(entry: {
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

export function isIpinfoConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "ipinfo" &&
    connection.config.connectionMethodKey === IPINFO_METHOD &&
    (connection.config.url === undefined ||
      connection.config.url === IPINFO_API_URL ||
      connection.config.url === `${IPINFO_API_URL}/`)
  );
}
