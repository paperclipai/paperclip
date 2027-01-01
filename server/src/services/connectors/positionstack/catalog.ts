import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const POSITIONSTACK_API_URL = "https://api.apilayer.net/positionstack/v1";
export const POSITIONSTACK_METHOD = "positionstack-api-key";

export interface PositionstackTool {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: boolean;
    destructiveHint: boolean;
    idempotentHint: boolean;
    openWorldHint: boolean;
  };
}

export interface PositionstackOperation {
  tool: PositionstackTool;
  risk: ToolRiskLevel;
}

export const positionstackOperations: readonly PositionstackOperation[] = [
  {
    risk: "read",
    tool: {
      name: "positionstack_forward_geocode",
      title: "Forward geocode with Positionstack",
      description:
        "Resolve an address, place name, city, or landmark into latitude, longitude, confidence score, and structured address components.",
      inputSchema: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Free-form address, landmark, or place query (for example: 1600 Amphitheatre Parkway, Mountain View, CA).",
            minLength: 1,
            maxLength: 300,
          },
          country: {
            type: "string",
            description: "Optional 2-letter ISO country code or comma-separated codes (for example: US or US,CA).",
            minLength: 2,
            maxLength: 50,
          },
          region: {
            type: "string",
            description: "Optional state, province, or region bias (for example: California).",
            minLength: 1,
            maxLength: 100,
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Maximum number of geocoded results to return (1-100, default 5).",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
  {
    risk: "read",
    tool: {
      name: "positionstack_reverse_geocode",
      title: "Reverse geocode with Positionstack",
      description:
        "Resolve a latitude and longitude coordinate pair into nearby street addresses, postal codes, cities, regions, and countries.",
      inputSchema: {
        type: "object",
        properties: {
          latitude: {
            type: "number",
            minimum: -90,
            maximum: 90,
            description: "Latitude in decimal degrees (-90 to 90).",
          },
          longitude: {
            type: "number",
            minimum: -180,
            maximum: 180,
            description: "Longitude in decimal degrees (-180 to 180).",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 100,
            description: "Maximum number of reverse-geocoded results to return (1-100, default 5).",
          },
        },
        required: ["latitude", "longitude"],
        additionalProperties: false,
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
  },
];

export const POSITIONSTACK_TOOLS: PositionstackTool[] = positionstackOperations.map((op) => op.tool);

const operationByName = new Map<string, PositionstackOperation>(
  positionstackOperations.map((op) => [op.tool.name, op]),
);

const currentCatalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }>(
  positionstackOperations.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function positionstackRisk(toolName: string): ToolRiskLevel {
  return operationByName.get(toolName)?.risk ?? "read";
}

export function isCurrentPositionstackCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = currentCatalogHashes.get(entry.toolName);
  return Boolean(
    expected &&
      entry.versionHash === expected.versionHash &&
      entry.schemaHash === expected.schemaHash &&
      entry.riskLevel === expected.riskLevel,
  );
}

export function isPositionstackConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "positionstack" &&
    (connection.config?.methodId === undefined || connection.config.methodId === POSITIONSTACK_METHOD)
  );
}
