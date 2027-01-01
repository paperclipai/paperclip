import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const NUMVERIFY_BASE_URL = "https://apilayer.net/api";
export const NUMVERIFY_METHOD = "api-key";

export type NumverifyToolName =
  | "numverify_validate_phone"
  | "numverify_list_countries";

export interface NumverifyToolDescriptor {
  name: NumverifyToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export const NUMVERIFY_TOOLS: NumverifyToolDescriptor[] = [
  {
    name: "numverify_validate_phone",
    title: "Validate phone number",
    description: "Validate an international or national phone number and return country, location, carrier, and line type.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["number"],
      properties: {
        number: {
          type: "string",
          minLength: 5,
          maxLength: 32,
          description: "Phone number to validate (include country prefix for international numbers, e.g. 14158586273).",
        },
        country_code: {
          type: "string",
          minLength: 2,
          maxLength: 2,
          description: "Optional 2-letter ISO country code when passing a national phone number (e.g. US, GB).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "numverify_list_countries",
    title: "List supported countries",
    description: "List countries and international dialing codes supported by Numverify with optional search and pagination.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: {
          type: "string",
          maxLength: 64,
          description: "Optional case-insensitive filter matching ISO code, country name, or dialing code.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 250,
          description: "Maximum number of countries to return (1-250, default 50).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          maximum: 1000,
          description: "0-based pagination offset (default 0).",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

const NUMVERIFY_TOOL_NAMES = new Set<string>(NUMVERIFY_TOOLS.map(tool => tool.name));

export function numverifyRisk(name: string): ToolRiskLevel {
  return NUMVERIFY_TOOL_NAMES.has(name) ? "read" : "write";
}

const currentContracts = new Map<
  string,
  { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }
>(
  NUMVERIFY_TOOLS.map(tool => [
    tool.name,
    {
      versionHash: descriptorHash(tool, numverifyRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: numverifyRisk(tool.name),
    },
  ]),
);

export function isCurrentNumverifyCatalogEntry(entry: {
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

export function isNumverifyConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "apilayer-numverify" &&
    connection.config.connectionMethodKey === NUMVERIFY_METHOD &&
    (connection.config.url === NUMVERIFY_BASE_URL ||
      connection.config.url === `${NUMVERIFY_BASE_URL}/`)
  );
}
