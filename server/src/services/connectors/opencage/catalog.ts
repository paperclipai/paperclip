import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const OPENCAGE_BASE_URL = "https://api.opencagedata.com/geocode/v1";
export const OPENCAGE_METHOD = "api-key";

export interface OpenCageTool {
  name: OpenCageToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export type OpenCageToolName =
  | "opencage_forward_geocode"
  | "opencage_reverse_geocode"
  | "opencage_get_rate_limit";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

const READ_TOOL_NAMES = new Set<OpenCageToolName>([
  "opencage_forward_geocode",
  "opencage_reverse_geocode",
  "opencage_get_rate_limit",
]);

export const OPENCAGE_TOOLS: OpenCageTool[] = [
  {
    name: "opencage_forward_geocode",
    title: "Forward geocode address",
    description: "Convert a free-form address, city, or place name into coordinates, formatted address, components, and optional timezone/currency annotations.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", minLength: 1, maxLength: 300, description: "Address, city, or place name to geocode." },
        countrycode: { type: "string", minLength: 2, maxLength: 30, description: "Optional comma-separated 2-letter ISO 3166-1 alpha-2 country codes (e.g. us,de)." },
        language: { type: "string", minLength: 2, maxLength: 8, description: "Optional IETF language tag (e.g. en, de)." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum results to return (default 5, max 20)." },
        no_annotations: { type: "boolean", description: "Omit extended annotations like timezone and currency for smaller responses (default true)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "opencage_reverse_geocode",
    title: "Reverse geocode coordinates",
    description: "Convert latitude and longitude coordinates into a structured address, country metadata, timezone, and currency annotations.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["lat", "lng"],
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90, description: "Latitude in decimal degrees (-90 to 90)." },
        lng: { type: "number", minimum: -180, maximum: 180, description: "Longitude in decimal degrees (-180 to 180)." },
        language: { type: "string", minLength: 2, maxLength: 8, description: "Optional IETF language tag (e.g. en, de)." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum results to return (default 5, max 20)." },
        no_annotations: { type: "boolean", description: "Omit extended timezone/currency annotations (default false)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "opencage_get_rate_limit",
    title: "Get OpenCage rate limit status",
    description: "Inspect the current OpenCage API daily request quota limit, remaining count, and reset timestamp.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {},
    },
    annotations: READ_ANNOTATIONS,
  },
];

const TOOL_BY_NAME = new Map<string, OpenCageTool>(OPENCAGE_TOOLS.map(tool => [tool.name, tool]));

export function openCageRisk(name: string): ToolRiskLevel {
  return READ_TOOL_NAMES.has(name as OpenCageToolName) ? "read" : "write";
}

export function isOpenCageConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "opencage" || config.connectionMethodKey !== OPENCAGE_METHOD) {
    return false;
  }
  return config.url === OPENCAGE_BASE_URL || config.url === `${OPENCAGE_BASE_URL}/`;
}

export function isCurrentOpenCageCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = openCageRisk(tool.name);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}
