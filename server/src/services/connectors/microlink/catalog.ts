import { isIP } from "node:net";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const MICROLINK_API_URL = "https://api.microlink.io";
export const MICROLINK_PUBLIC_METHOD = "rest-public";
export const MICROLINK_API_KEY_METHOD = "rest-api-key";

function isPrivateOrReservedIpv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(rawHost: string): boolean {
  const host = rawHost.toLowerCase();
  if (host === "::" || host === "::1") return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice(7);
    if (isIP(mapped) === 4) return isPrivateOrReservedIpv4(mapped);
    const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      return isPrivateOrReservedIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`);
    }
    return true;
  }
  const firstSegment = host.split(":")[0] ?? "";
  const firstVal = firstSegment ? parseInt(firstSegment, 16) : 0;
  if (Number.isNaN(firstVal)) return true;
  if ((firstVal & 0xfe00) === 0xfc00) return true;
  if ((firstVal & 0xffc0) === 0xfe80) return true;
  if ((firstVal & 0xff00) === 0xff00) return true;
  if (host.startsWith("2001:db8:") || host.startsWith("2001:0db8:")) return true;
  return false;
}

function isSafePublicHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  const ipVersion = isIP(host);
  if (ipVersion === 4) return !isPrivateOrReservedIpv4(host);
  if (ipVersion === 6) return !isPrivateOrReservedIpv6(host);
  return true;
}

const publicUrlSchema = z
  .string()
  .trim()
  .min(8)
  .max(2048)
  .refine(isSafePublicHttpUrl, {
    message: "URL must be a valid public http:// or https:// URL without embedded credentials.",
  })
  .describe("Public HTTP or HTTPS URL to inspect (for example https://example.com).");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `microlink_${name}`, title, description, risk, schema };
}

export const microlinkOperations = [
  operation(
    "extract_metadata",
    "Extract URL metadata",
    "Extract structured link-preview metadata (title, description, publisher, author, date, language, image, logo, and media) from a public URL.",
    "read",
    z.object({
      url: publicUrlSchema,
      prerender: z.boolean().optional().describe("Whether to render JavaScript via headless browser before extracting metadata."),
      palette: z.boolean().optional().describe("Whether to extract dominant color palettes from image and logo assets."),
    }).strict(),
  ),
  operation(
    "capture_screenshot",
    "Capture webpage screenshot",
    "Render a public webpage and return a hosted screenshot URL, dimensions, format, and file size.",
    "read",
    z.object({
      url: publicUrlSchema,
      fullPage: z.boolean().optional().describe("Capture the full scrollable page instead of only the viewport."),
      type: z.enum(["png", "jpeg"]).optional().describe("Screenshot image format (png or jpeg)."),
      viewportWidth: z.number().int().min(320).max(2560).optional().describe("Viewport width in pixels (320-2560)."),
      viewportHeight: z.number().int().min(240).max(2560).optional().describe("Viewport height in pixels (240-2560)."),
      colorScheme: z.enum(["light", "dark"]).optional().describe("Emulated prefers-color-scheme media feature."),
    }).strict(),
  ),
  operation(
    "render_pdf",
    "Render webpage as PDF",
    "Render a public webpage into a hosted PDF document and return its URL and file size.",
    "read",
    z.object({
      url: publicUrlSchema,
      format: z
        .enum(["Letter", "Legal", "Tabloid", "Ledger", "A0", "A1", "A2", "A3", "A4", "A5", "A6"])
        .optional()
        .describe("Paper format for the generated PDF (default Letter)."),
      landscape: z.boolean().optional().describe("Render PDF pages in landscape orientation."),
      scale: z.number().min(0.1).max(2).optional().describe("Rendering scale factor between 0.1 and 2."),
    }).strict(),
  ),
  operation(
    "inspect_headers",
    "Inspect URL headers",
    "Fetch the HTTP status code, redirect chain, and sanitized response headers for a public URL.",
    "read",
    z.object({
      url: publicUrlSchema,
      prerender: z.boolean().optional().describe("Whether to follow client-side rendering when inspecting headers."),
    }).strict(),
  ),
  operation(
    "get_insights",
    "Get webpage insights",
    "Detect web technologies and optional Lighthouse performance/SEO insights for a public URL.",
    "read",
    z.object({
      url: publicUrlSchema,
      technologies: z.boolean().optional().describe("Include detected web technologies (default true)."),
      lighthouse: z.boolean().optional().describe("Include Lighthouse audit metrics (default false)."),
    }).strict(),
  ),
] as const;

function inputSchema(schema: z.ZodType): Record<string, unknown> {
  const json = z.toJSONSchema(schema) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

export const MICROLINK_TOOLS = microlinkOperations.map(entry => ({
  name: entry.name,
  title: entry.title,
  description: entry.description,
  inputSchema: inputSchema(entry.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  },
}));

const operationsByName = new Map<string, (typeof microlinkOperations)[number]>(
  microlinkOperations.map(entry => [entry.name, entry]),
);

export function microlinkRisk(name: string): "read" | "write" | "destructive" {
  return operationsByName.get(name)?.risk ?? "write";
}

const currentContracts = new Map(MICROLINK_TOOLS.map(tool => [tool.name, {
  versionHash: descriptorHash(tool, microlinkRisk(tool.name)),
  schemaHash: stableHash(tool.inputSchema),
  riskLevel: microlinkRisk(tool.name),
}]));

export function isCurrentMicrolinkCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentContracts.get(entry.toolName);
  return Boolean(
    current
    && current.versionHash === entry.versionHash
    && current.schemaHash === entry.schemaHash
    && current.riskLevel === entry.riskLevel,
  );
}
