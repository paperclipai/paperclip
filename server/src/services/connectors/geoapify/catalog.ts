import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const GEOAPIFY_BASE_URL = "https://api.geoapify.com";
export const GEOAPIFY_METHOD = "api-key";

export interface GeoapifyTool {
  name: GeoapifyToolName;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, unknown>;
}

export type GeoapifyToolName =
  | "geoapify_geocode_search"
  | "geoapify_geocode_reverse"
  | "geoapify_autocomplete"
  | "geoapify_search_places"
  | "geoapify_ip_geolocation";

const READ_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false, idempotentHint: true };

const READ_TOOL_NAMES = new Set<GeoapifyToolName>([
  "geoapify_geocode_search",
  "geoapify_geocode_reverse",
  "geoapify_autocomplete",
  "geoapify_search_places",
  "geoapify_ip_geolocation",
]);

export const GEOAPIFY_TOOLS: GeoapifyTool[] = [
  {
    name: "geoapify_geocode_search",
    title: "Geocode address or place",
    description: "Convert a free-form address, city, or landmark into structured geographic coordinates and normalized address metadata.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        text: { type: "string", minLength: 1, maxLength: 300, description: "Address or place name to geocode." },
        lang: { type: "string", minLength: 2, maxLength: 5, description: "Optional 2-letter ISO language code (e.g. en, de)." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum results to return (default 5, max 50)." },
        filter: { type: "string", maxLength: 120, description: "Optional Geoapify filter expression (e.g. countrycode:us,ca)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "geoapify_geocode_reverse",
    title: "Reverse geocode coordinates",
    description: "Convert latitude and longitude coordinates into a structured street address, city, postcode, and country.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["lat", "lon"],
      properties: {
        lat: { type: "number", minimum: -90, maximum: 90, description: "Latitude in decimal degrees (-90 to 90)." },
        lon: { type: "number", minimum: -180, maximum: 180, description: "Longitude in decimal degrees (-180 to 180)." },
        lang: { type: "string", minLength: 2, maxLength: 5, description: "Optional 2-letter ISO language code." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum results to return (default 5, max 20)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "geoapify_autocomplete",
    title: "Autocomplete address query",
    description: "Return address and place autocomplete suggestions for partial user input.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["text"],
      properties: {
        text: { type: "string", minLength: 1, maxLength: 300, description: "Partial address or place query." },
        lang: { type: "string", minLength: 2, maxLength: 5, description: "Optional 2-letter ISO language code." },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum suggestions to return (default 5, max 20)." },
        filter: { type: "string", maxLength: 120, description: "Optional Geoapify filter expression (e.g. countrycode:us)." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "geoapify_search_places",
    title: "Search nearby places",
    description: "Find points of interest (cafes, offices, hotels, retail, etc.) within a radius around latitude/longitude coordinates.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["categories", "lat", "lon"],
      properties: {
        categories: { type: "string", minLength: 1, maxLength: 200, description: "Comma-separated Geoapify place categories (e.g. catering.cafe,commercial.supermarket)." },
        lat: { type: "number", minimum: -90, maximum: 90, description: "Center latitude in decimal degrees." },
        lon: { type: "number", minimum: -180, maximum: 180, description: "Center longitude in decimal degrees." },
        radius_meters: { type: "integer", minimum: 1, maximum: 50000, description: "Search radius in meters (default 1000, max 50000)." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Maximum places per page (default 20, max 50)." },
        offset: { type: "integer", minimum: 0, maximum: 1000, description: "Pagination offset (default 0, max 1000)." },
        lang: { type: "string", minLength: 2, maxLength: 5, description: "Optional 2-letter ISO language code." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
  {
    name: "geoapify_ip_geolocation",
    title: "Geolocate IP address",
    description: "Resolve an IPv4 or IPv6 address to its city, country, continent, and approximate coordinates.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["ip"],
      properties: {
        ip: { type: "string", minLength: 3, maxLength: 45, description: "IPv4 or IPv6 address to geolocate." },
      },
    },
    annotations: READ_ANNOTATIONS,
  },
];

const TOOL_BY_NAME = new Map<string, GeoapifyTool>(GEOAPIFY_TOOLS.map(tool => [tool.name, tool]));

export function geoapifyRisk(name: string): ToolRiskLevel {
  return READ_TOOL_NAMES.has(name as GeoapifyToolName) ? "read" : "write";
}

export function isGeoapifyConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  if (connection.transport !== "rest_api") return false;
  const config = connection.config;
  if (!config || config.sourceTemplateKey !== "geoapify" || config.connectionMethodKey !== GEOAPIFY_METHOD) {
    return false;
  }
  return config.url === GEOAPIFY_BASE_URL || config.url === `${GEOAPIFY_BASE_URL}/`;
}

export function isCurrentGeoapifyCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = geoapifyRisk(tool.name);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}
