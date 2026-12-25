import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const SHODAN_BASE_URL = "https://api.shodan.io";
export const SHODAN_METHOD = "api-key";

export type ShodanToolName =
  | "shodan_get_api_info"
  | "shodan_dns_resolve"
  | "shodan_dns_reverse"
  | "shodan_list_ports"
  | "shodan_list_protocols"
  | "shodan_get_host";

export interface ShodanToolDescriptor {
  name: ShodanToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export const SHODAN_TOOLS: ShodanToolDescriptor[] = [
  {
    name: "shodan_get_api_info",
    title: "Get Shodan API plan and credits",
    description: "Return Shodan account plan tier, remaining query/scan credits, and usage limits.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "shodan_dns_resolve",
    title: "Resolve hostnames via Shodan DNS",
    description: "Resolve 1 to 100 bare hostnames to IPv4 addresses using Shodan DNS (free tier supports 1 hostname per call).",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["hostnames"],
      properties: {
        hostnames: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: { type: "string", maxLength: 253 },
          description: "List of 1 to 100 bare hostnames to resolve (for example: [\"google.com\"]).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "shodan_dns_reverse",
    title: "Reverse DNS lookup via Shodan",
    description: "Look up hostnames associated with 1 to 100 IP addresses via Shodan reverse DNS.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ips"],
      properties: {
        ips: {
          type: "array",
          minItems: 1,
          maxItems: 100,
          items: { type: "string", maxLength: 45 },
          description: "List of 1 to 100 IPv4 or IPv6 addresses.",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "shodan_list_ports",
    title: "List Shodan crawled ports",
    description: "List TCP/UDP port numbers crawled by Shodan with pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 1000,
          description: "Maximum number of ports to return (1-1000, default 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: 10000,
          description: "0-based pagination offset (default 0).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "shodan_list_protocols",
    title: "List Shodan crawler protocols",
    description: "List protocols and descriptions supported by Shodan crawlers with optional search and pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          maxLength: 64,
          description: "Optional case-insensitive filter matching protocol name or description.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 500,
          description: "Maximum number of protocols to return (1-500, default 50).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: 5000,
          description: "0-based pagination offset (default 0).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "shodan_get_host",
    title: "Get Shodan host intelligence",
    description: "Look up Shodan intelligence (open ports, banners, ASN, org, hostnames) for an IP address.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ip"],
      properties: {
        ip: {
          type: "string",
          maxLength: 45,
          description: "IPv4 or IPv6 address to inspect.",
        },
        minify: {
          type: "boolean",
          description: "Return only open ports and general host metadata without full banners (default true).",
        },
        history: {
          type: "boolean",
          description: "Include historical banners if supported by plan (default false).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const SHODAN_TOOL_NAMES = new Set<string>(SHODAN_TOOLS.map(tool => tool.name));

export function shodanRisk(name: string): ToolRiskLevel {
  return SHODAN_TOOL_NAMES.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  SHODAN_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, shodanRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: shodanRisk(tool.name),
    },
  ]),
);

export function isCurrentShodanCatalogEntry(entry: {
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

export function isShodanConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "shodan" &&
    connection.config.connectionMethodKey === SHODAN_METHOD &&
    (connection.config.url === SHODAN_BASE_URL ||
      connection.config.url === `${SHODAN_BASE_URL}/`)
  );
}
