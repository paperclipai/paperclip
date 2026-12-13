import type { ToolRiskLevel } from "@paperclipai/shared";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const OPEN_METEO_FORECAST_API_URL = "https://api.open-meteo.com/v1";
export const OPEN_METEO_GEOCODING_API_URL = "https://geocoding-api.open-meteo.com/v1";
export const OPEN_METEO_AIR_QUALITY_API_URL = "https://air-quality-api.open-meteo.com/v1";
export const OPEN_METEO_ARCHIVE_API_URL = "https://archive-api.open-meteo.com/v1";
export const OPEN_METEO_METHOD = "open-meteo-public";

export interface OpenMeteoTool {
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

export interface OpenMeteoOperation {
  tool: OpenMeteoTool;
  risk: ToolRiskLevel;
}

export const openMeteoOperations: readonly OpenMeteoOperation[] = [
  {
    risk: "read",
    tool: {
      name: "open_meteo_geocode_location",
      title: "Geocode location with Open-Meteo",
      description:
        "Resolve a city, town, or place name into latitude, longitude, elevation, timezone, country, and population.",
      inputSchema: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description: "Place or city name to search (for example: San Francisco, Tokyo, Berlin).",
            minLength: 1,
            maxLength: 200,
          },
          count: {
            type: "integer",
            minimum: 1,
            maximum: 20,
            description: "Maximum number of matching locations to return (1-20, default 5).",
          },
          language: {
            type: "string",
            description: "Optional 2-letter ISO language code (default: en).",
            minLength: 2,
            maxLength: 2,
          },
          countryCode: {
            type: "string",
            description: "Optional 2-letter ISO country code filter (for example: US, DE, JP).",
            minLength: 2,
            maxLength: 2,
          },
        },
        required: ["name"],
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
      name: "open_meteo_get_forecast",
      title: "Get Open-Meteo weather forecast",
      description:
        "Retrieve current weather conditions and daily temperature, precipitation, and wind forecasts for a latitude and longitude.",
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
          forecastDays: {
            type: "integer",
            minimum: 1,
            maximum: 16,
            description: "Number of forecast days (1-16, default 7).",
          },
          temperatureUnit: {
            type: "string",
            enum: ["celsius", "fahrenheit"],
            description: "Temperature unit (default: celsius).",
          },
          windSpeedUnit: {
            type: "string",
            enum: ["kmh", "mph", "ms", "kn"],
            description: "Wind speed unit (default: kmh).",
          },
          timezone: {
            type: "string",
            description: "IANA timezone or 'auto' (default: auto).",
            minLength: 1,
            maxLength: 64,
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
  {
    risk: "read",
    tool: {
      name: "open_meteo_get_air_quality",
      title: "Get Open-Meteo air quality",
      description:
        "Retrieve current US AQI, European AQI, PM2.5, PM10, ozone, and nitrogen dioxide measurements for a latitude and longitude.",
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
          forecastDays: {
            type: "integer",
            minimum: 1,
            maximum: 5,
            description: "Number of forecast days (1-5, default 1).",
          },
          timezone: {
            type: "string",
            description: "IANA timezone or 'auto' (default: auto).",
            minLength: 1,
            maxLength: 64,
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
  {
    risk: "read",
    tool: {
      name: "open_meteo_get_historical_weather",
      title: "Get Open-Meteo historical weather",
      description:
        "Retrieve daily historical weather observations (max/min temperature, precipitation sum, max wind speed) for a date range and coordinates.",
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
          startDate: {
            type: "string",
            description: "Start date in YYYY-MM-DD format.",
            minLength: 10,
            maxLength: 10,
          },
          endDate: {
            type: "string",
            description: "End date in YYYY-MM-DD format (must be on or after startDate).",
            minLength: 10,
            maxLength: 10,
          },
          temperatureUnit: {
            type: "string",
            enum: ["celsius", "fahrenheit"],
            description: "Temperature unit (default: celsius).",
          },
          windSpeedUnit: {
            type: "string",
            enum: ["kmh", "mph", "ms", "kn"],
            description: "Wind speed unit (default: kmh).",
          },
          timezone: {
            type: "string",
            description: "IANA timezone or 'auto' (default: auto).",
            minLength: 1,
            maxLength: 64,
          },
        },
        required: ["latitude", "longitude", "startDate", "endDate"],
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

export const OPEN_METEO_TOOLS: OpenMeteoTool[] = openMeteoOperations.map((op) => op.tool);

const operationByName = new Map<string, OpenMeteoOperation>(
  openMeteoOperations.map((op) => [op.tool.name, op]),
);

const currentCatalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: ToolRiskLevel }>(
  openMeteoOperations.map((op) => [
    op.tool.name,
    {
      versionHash: descriptorHash(op.tool, op.risk),
      schemaHash: stableHash(op.tool.inputSchema),
      riskLevel: op.risk,
    },
  ]),
);

export function openMeteoRisk(toolName: string): ToolRiskLevel {
  return operationByName.get(toolName)?.risk ?? "read";
}

export function isCurrentOpenMeteoCatalogEntry(entry: {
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

export function isOpenMeteoConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "open-meteo" &&
    (connection.config?.methodId === undefined || connection.config.methodId === OPEN_METEO_METHOD)
  );
}
