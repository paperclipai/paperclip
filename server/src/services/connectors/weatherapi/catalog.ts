import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const WEATHERAPI_API_URL = "https://api.weatherapi.com/v1";
export const WEATHERAPI_METHOD = "rest-api-key";
const locationQuery = z.string().trim().min(1).max(200);
const isoDate = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, "Invalid calendar date");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `weatherapi_${name}`, title, description, risk, schema };
}

export const weatherapiOperations = [
  operation(
    "get_current",
    "Get current weather",
    "Retrieve current weather conditions and optional air quality data for a city, postal code, airport code, or lat,lon coordinate.",
    "read",
    z.object({
      query: locationQuery.describe("City name, US/UK/Canada postal code, IATA code, IP, or lat,lon."),
      includeAirQuality: z.boolean().optional().describe("Include air quality metrics (default false)."),
    }).strict(),
  ),
  operation(
    "get_forecast",
    "Get weather forecast",
    "Retrieve multi-day daily weather forecasts (1-14 days) with optional air quality and weather alerts.",
    "read",
    z.object({
      query: locationQuery.describe("City name, postal code, IATA code, or lat,lon."),
      days: z.number().int().min(1).max(14).optional().describe("Number of forecast days (1-14, default 3)."),
      includeAirQuality: z.boolean().optional().describe("Include air quality metrics (default false)."),
      includeAlerts: z.boolean().optional().describe("Include active weather alerts (default false)."),
    }).strict(),
  ),
  operation(
    "search_locations",
    "Search weather locations",
    "Search and autocomplete matching cities, regions, and coordinates recognized by WeatherAPI.",
    "read",
    z.object({
      query: locationQuery.describe("Partial city name, postal code, or region to search."),
    }).strict(),
  ),
  operation(
    "get_astronomy",
    "Get astronomy data",
    "Retrieve sunrise, sunset, moonrise, moonset, and moon phase details for a location and optional date.",
    "read",
    z.object({
      query: locationQuery.describe("City name, postal code, or lat,lon."),
      date: isoDate.optional().describe("Optional calendar date in YYYY-MM-DD format."),
    }).strict(),
  ),
  operation(
    "get_timezone",
    "Get location timezone",
    "Retrieve timezone identifier and current local time for a location.",
    "read",
    z.object({
      query: locationQuery.describe("City name, postal code, or lat,lon."),
    }).strict(),
  ),
];

export const WEATHERAPI_TOOLS = weatherapiOperations.map(({ name, title, description, risk, schema }) => ({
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

export function weatherapiRisk(name: string): "read" | "write" | "destructive" {
  return weatherapiOperations.find((op) => op.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  WEATHERAPI_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, weatherapiRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: weatherapiRisk(tool.name),
    },
  ]),
);

export function isCurrentWeatherApiCatalogEntry(entry: {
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

export function isWeatherApiConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  return (
    connection.transport === "rest_api" &&
    connection.config?.sourceTemplateKey === "weatherapi" &&
    connection.config.connectionMethodKey === WEATHERAPI_METHOD &&
    (connection.config.url === undefined ||
      connection.config.url === WEATHERAPI_API_URL ||
      connection.config.url === `${WEATHERAPI_API_URL}/`)
  );
}
