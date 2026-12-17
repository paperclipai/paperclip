import { isIP } from "node:net";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const IPGEOLOCATION_API_URL = "https://api.ipgeolocation.io";
export const IPGEOLOCATION_METHOD = "rest-api-key";

const ipSchema = z
  .string()
  .trim()
  .refine((v) => isIP(v) !== 0, "Must be a valid IPv4 or IPv6 address");

const langSchema = z.enum(["en", "de", "ru", "ja", "fr", "cn", "es", "cs", "it", "ko", "fa", "pt"]);

const isoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must use YYYY-MM-DD format")
  .refine((value) => {
    const [y, m, d] = value.split("-").map(Number);
    const dt = new Date(Date.UTC(y!, m! - 1, d!));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m! - 1 && dt.getUTCDate() === d;
  }, "Invalid calendar date");

const timezoneSchema = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .regex(/^[A-Za-z0-9_/+:-]+$/, "Invalid IANA timezone");

const locationSchema = z
  .string()
  .trim()
  .min(2)
  .max(120)
  .refine((v) => !/[\r\n]/.test(v), "Invalid location");

const userAgentSchema = z
  .string()
  .trim()
  .min(2)
  .max(512)
  .refine((v) => !/[\r\n]/.test(v), "User-Agent cannot contain CR/LF characters");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `ipgeolocation_${name}`, title, description, risk, schema };
}

export const ipgeolocationOperations = [
  operation(
    "lookup_ip",
    "Lookup IP geolocation",
    "Look up geolocation, ISP, organization, timezone, and currency metadata for an IPv4 or IPv6 address (or caller IP if omitted).",
    "read",
    z.object({
      ip: ipSchema.optional().describe("IPv4 or IPv6 address to geolocate (e.g. 8.8.8.8). Defaults to caller IP when omitted."),
      lang: langSchema.optional().describe("Optional response language code (default en)."),
    }).strict(),
  ),
  operation(
    "get_timezone",
    "Get timezone and local time",
    "Retrieve current local date, time, UTC offset, and DST status by IANA timezone, IP address, location name, or latitude/longitude.",
    "read",
    z.object({
      tz: timezoneSchema.optional().describe("IANA timezone name (e.g. America/New_York, Europe/London)."),
      ip: ipSchema.optional().describe("Optional IPv4 or IPv6 address to resolve timezone for."),
      location: locationSchema.optional().describe("Optional city/location name (e.g. Tokyo, Japan)."),
      lat: z.number().min(-90).max(90).optional().describe("Optional latitude (-90 to 90, requires long)."),
      long: z.number().min(-180).max(180).optional().describe("Optional longitude (-180 to 180, requires lat)."),
    }).strict().refine(
      (v) => (v.lat === undefined) === (v.long === undefined),
      "lat and long must be provided together",
    ),
  ),
  operation(
    "get_astronomy",
    "Get sunrise, sunset, and moon data",
    "Retrieve sunrise, sunset, solar noon, day length, and moonrise/moonset times for a location, IP address, or coordinates.",
    "read",
    z.object({
      location: locationSchema.optional().describe("City or location name (e.g. San Francisco, US)."),
      ip: ipSchema.optional().describe("Optional IPv4 or IPv6 address."),
      lat: z.number().min(-90).max(90).optional().describe("Optional latitude (-90 to 90, requires long)."),
      long: z.number().min(-180).max(180).optional().describe("Optional longitude (-180 to 180, requires lat)."),
      date: isoDateSchema.optional().describe("Optional calendar date in YYYY-MM-DD format."),
    }).strict().refine(
      (v) => (v.lat === undefined) === (v.long === undefined),
      "lat and long must be provided together",
    ),
  ),
  operation(
    "parse_user_agent",
    "Parse User-Agent string",
    "Parse a browser or bot User-Agent string into structured browser name/version, device, engine, and OS metadata.",
    "read",
    z.object({
      userAgent: userAgentSchema.describe("HTTP User-Agent string to parse."),
    }).strict(),
  ),
] as const;

export type IpGeolocationOperation = (typeof ipgeolocationOperations)[number];
export type IpGeolocationToolName = IpGeolocationOperation["name"];

const operationByName = new Map<string, IpGeolocationOperation>(
  ipgeolocationOperations.map((op) => [op.name, op]),
);

export function ipgeolocationOperation(name: string): IpGeolocationOperation | undefined {
  return operationByName.get(name);
}

export function ipgeolocationRisk(name: string): "read" | "write" | "destructive" {
  return operationByName.get(name)?.risk ?? "write";
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return rest;
}

export const IPGEOLOCATION_TOOLS = ipgeolocationOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toJsonSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const catalogHashes = new Map<string, { versionHash: string; schemaHash: string; riskLevel: string }>(
  IPGEOLOCATION_TOOLS.map((tool) => {
    const riskLevel = ipgeolocationRisk(tool.name);
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, riskLevel),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel,
      },
    ];
  }),
);

export function isCurrentIpGeolocationCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const expected = catalogHashes.get(entry.toolName);
  if (!expected) return false;
  return (
    entry.versionHash === expected.versionHash &&
    entry.schemaHash === expected.schemaHash &&
    entry.riskLevel === expected.riskLevel
  );
}
