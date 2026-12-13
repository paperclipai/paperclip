import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WHOISXML_API_URL = "https://www.whoisxmlapi.com";
export const WHOISXML_AVAILABILITY_URL = "https://domain-availability.whoisxmlapi.com";
export const WHOISXML_USER_API_URL = "https://user.whoisxmlapi.com";
export const WHOISXML_METHOD = "api-key";

const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9]{1,59}(?:-[a-z0-9]+)*)$/);

const dnsDomainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(3)
  .max(253)
  .regex(/^(?=.{1,253}$)(?:[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9]{1,59}(?:-[a-z0-9]+)*)$/);

const dnsTypeSchema = z
  .string()
  .trim()
  .regex(/^(?:_all|(?:A|AAAA|CNAME|MX|NS|TXT|SOA|CAA|PTR|SRV)(?:,(?:A|AAAA|CNAME|MX|NS|TXT|SOA|CAA|PTR|SRV))*)$/i);

export interface WhoisXmlOperation {
  name: string;
  description: string;
  risk: "read";
  schema: z.ZodTypeAny;
  inputSchema: Record<string, unknown>;
}

export const whoisXmlOperations: WhoisXmlOperation[] = [
  {
    name: "whoisxml_lookup_whois",
    description: "Look up structured WHOIS registration metadata (registrar, creation/expiry dates, nameservers, status) for a domain name.",
    risk: "read",
    schema: z
      .object({
        domainName: domainSchema,
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["domainName"],
      properties: {
        domainName: { type: "string", description: "Domain name to inspect (e.g. 'example.com')." },
      },
    },
  },
  {
    name: "whoisxml_lookup_dns",
    description: "Look up DNS records (A, AAAA, CNAME, MX, NS, TXT, SOA, CAA, or _all) for a domain name with optional pagination.",
    risk: "read",
    schema: z
      .object({
        domainName: dnsDomainSchema,
        types: dnsTypeSchema.optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["domainName"],
      properties: {
        domainName: { type: "string", description: "Domain name to query DNS records for." },
        types: { type: "string", description: "Comma-separated DNS record types (e.g. 'A,NS,MX') or '_all' (default '_all')." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max DNS records to return (default 50)." },
        offset: { type: "integer", minimum: 0, description: "Zero-based pagination offset (default 0)." },
      },
    },
  },
  {
    name: "whoisxml_check_availability",
    description: "Check whether a domain name is available or unavailable for registration.",
    risk: "read",
    schema: z
      .object({
        domainName: domainSchema,
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["domainName"],
      properties: {
        domainName: { type: "string", description: "Domain name to check availability for." },
      },
    },
  },
  {
    name: "whoisxml_get_balance",
    description: "Check remaining WhoisXML API credit balances across products without spending credits.",
    risk: "read",
    schema: z.object({}).strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
  },
];

export const WHOISXML_TOOLS = whoisXmlOperations.map((operation) => ({
  name: operation.name,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

const riskByName = new Map(whoisXmlOperations.map((operation) => [operation.name, operation.risk]));
const expectedByName = new Map(
  WHOISXML_TOOLS.map((tool) => {
    const risk = riskByName.get(tool.name) ?? "destructive";
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      },
    ];
  }),
);

export function whoisXmlRisk(name: string): "read" | "write" | "destructive" {
  return riskByName.get(name) ?? "destructive";
}

export function isCurrentWhoisXmlCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string;
  riskLevel: string;
}): boolean {
  const expected = expectedByName.get(entry.toolName);
  return Boolean(
    expected &&
      expected.versionHash === entry.versionHash &&
      expected.schemaHash === entry.schemaHash &&
      expected.riskLevel === entry.riskLevel,
  );
}

export function isWhoisXmlConnection(connection: { transport: string; config?: unknown }): boolean {
  if (connection.transport !== "rest_api") return false;
  if (!connection.config || typeof connection.config !== "object" || Array.isArray(connection.config)) return false;
  const config = connection.config as Record<string, unknown>;
  if (config.sourceTemplateKey !== "whoisxml" || config.connectionMethodKey !== WHOISXML_METHOD) return false;
  if (typeof config.url !== "string") return false;
  try {
    const parsed = new URL(config.url);
    return parsed.origin === WHOISXML_API_URL && (parsed.pathname === "/" || parsed.pathname === "");
  } catch {
    return false;
  }
}
