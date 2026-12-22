import { isIP } from "node:net";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const IPSTACK_API_URL = "https://api.ipstack.com";
export const IPSTACK_METHOD = "api-key";

const ipAddressSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .refine((value) => isIP(value) !== 0, "Must be a valid IPv4 or IPv6 address.");

const languageSchema = z.enum(["en", "de", "es", "fr", "ja", "pt-br", "ru", "zh"]);
const fieldsSchema = z.string().trim().regex(/^[A-Za-z0-9_.,]{1,500}$/);

export interface IpstackOperation {
  name: string;
  description: string;
  risk: "read";
  schema: z.ZodTypeAny;
  inputSchema: Record<string, unknown>;
}

const commonOptionProperties = {
  hostname: { type: "boolean", description: "Include reverse-DNS hostname lookup when available." },
  security: { type: "boolean", description: "Include threat/proxy/crawler security module (Professional Plus plan)." },
  language: {
    type: "string",
    enum: ["en", "de", "es", "fr", "ja", "pt-br", "ru", "zh"],
    description: "Optional ISO language code for localized location names.",
  },
  fields: {
    type: "string",
    pattern: "^[A-Za-z0-9_.,]{1,500}$",
    description: "Optional comma-separated ipstack field selector (e.g. 'ip,country_code,city').",
  },
};

export const ipstackOperations: IpstackOperation[] = [
  {
    name: "ipstack_lookup_ip",
    description: "Look up geolocation, network, timezone, currency, and optional security metadata for a single IPv4 or IPv6 address.",
    risk: "read",
    schema: z
      .object({
        ip: ipAddressSchema,
        hostname: z.boolean().optional(),
        security: z.boolean().optional(),
        language: languageSchema.optional(),
        fields: fieldsSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ip"],
      properties: {
        ip: { type: "string", description: "IPv4 or IPv6 address to look up (e.g. '8.8.8.8')." },
        ...commonOptionProperties,
      },
    },
  },
  {
    name: "ipstack_lookup_requester",
    description: "Look up geolocation and network metadata for the caller's own public IP address via ipstack's /check endpoint.",
    risk: "read",
    schema: z
      .object({
        hostname: z.boolean().optional(),
        security: z.boolean().optional(),
        language: languageSchema.optional(),
        fields: fieldsSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        ...commonOptionProperties,
      },
    },
  },
  {
    name: "ipstack_bulk_lookup",
    description: "Look up geolocation metadata for up to 50 IPv4 or IPv6 addresses in a single bulk request (requires ipstack Standard plan or higher).",
    risk: "read",
    schema: z
      .object({
        ips: z.array(ipAddressSchema).min(1).max(50),
        hostname: z.boolean().optional(),
        security: z.boolean().optional(),
        language: languageSchema.optional(),
        fields: fieldsSchema.optional(),
      })
      .strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ips"],
      properties: {
        ips: {
          type: "array",
          minItems: 1,
          maxItems: 50,
          items: { type: "string" },
          description: "List of 1 to 50 IPv4 or IPv6 addresses.",
        },
        ...commonOptionProperties,
      },
    },
  },
];

export const IPSTACK_TOOLS = ipstackOperations.map((operation) => ({
  name: operation.name,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
  },
}));

const riskByName = new Map(ipstackOperations.map((operation) => [operation.name, operation.risk]));
const expectedByName = new Map(
  IPSTACK_TOOLS.map((tool) => {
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

export function ipstackRisk(name: string): "read" | "write" | "destructive" {
  return riskByName.get(name) ?? "destructive";
}

export function isCurrentIpstackCatalogEntry(entry: {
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

export function isIpstackConnection(connection: { transport: string; config?: unknown }): boolean {
  if (connection.transport !== "rest_api") return false;
  if (!connection.config || typeof connection.config !== "object" || Array.isArray(connection.config)) return false;
  const config = connection.config as Record<string, unknown>;
  if (config.sourceTemplateKey !== "ipstack" || config.connectionMethodKey !== IPSTACK_METHOD) return false;
  if (typeof config.url !== "string") return false;
  try {
    const parsed = new URL(config.url);
    return parsed.origin === IPSTACK_API_URL && (parsed.pathname === "/" || parsed.pathname === "");
  } catch {
    return false;
  }
}
