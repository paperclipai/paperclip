import { isIP } from "node:net";
import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const BROWSERLESS_DEFAULT_URL = "https://production-sfo.browserless.io";
export const BROWSERLESS_METHOD = "rest-api-key";

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIpv6(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "");
  if (ip === "::" || ip === "::1") return true;
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (isIP(mapped) === 4) return isPrivateOrReservedIpv4(mapped);
    return true;
  }
  const first = ip.split(":")[0] || "0";
  const value = Number.parseInt(first, 16);
  if (Number.isNaN(value)) return true;
  if ((value & 0xfe00) === 0xfc00) return true;
  if ((value & 0xffc0) === 0xfe80) return true;
  if ((value & 0xff00) === 0xff00) return true;
  return false;
}

export function isSafePublicHttpUrl(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    return false;
  }
  const bareHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const ipVersion = isIP(bareHost);
  if (ipVersion === 4) return !isPrivateOrReservedIpv4(bareHost);
  if (ipVersion === 6) return !isPrivateOrReservedIpv6(bareHost);
  return hostname.includes(".");
}

const publicUrlSchema = z.string().trim().min(8).max(2048).refine(
  isSafePublicHttpUrl,
  "URL must be an http(s) URL without embedded credentials, localhost/local/internal hostnames, or private/reserved IP literals.",
);

const waitUntilSchema = z.enum(["load", "domcontentloaded", "networkidle0", "networkidle2"]);

function operation(
  name: string,
  title: string,
  description: string,
  schema: z.ZodType,
) {
  return { name: `browserless_${name}`, title, description, risk: "read" as const, schema };
}

export const browserlessOperations = [
  operation(
    "get_content",
    "Get rendered page HTML",
    "Render a public web page in headless Chromium and return its HTML content.",
    z.object({
      url: publicUrlSchema.describe("Public http(s) URL to render."),
      waitUntil: waitUntilSchema.optional().describe("Navigation lifecycle event to wait for."),
      maxChars: z.number().int().min(100).max(200_000).optional().describe("Maximum HTML characters to return (default 50000)."),
    }).strict(),
  ),
  operation(
    "scrape",
    "Scrape page elements",
    "Render a public web page and extract structured text, HTML, and attributes for one or more CSS selectors.",
    z.object({
      url: publicUrlSchema.describe("Public http(s) URL to scrape."),
      selectors: z.array(z.string().trim().min(1).max(256)).min(1).max(20).describe("CSS selectors to extract from the rendered page."),
      waitUntil: waitUntilSchema.optional().describe("Navigation lifecycle event to wait for."),
    }).strict(),
  ),
  operation(
    "screenshot",
    "Capture page screenshot",
    "Render a public web page in headless Chromium and capture a PNG or JPEG screenshot.",
    z.object({
      url: publicUrlSchema.describe("Public http(s) URL to capture."),
      type: z.enum(["png", "jpeg"]).optional().describe("Image format (default png)."),
      fullPage: z.boolean().optional().describe("Capture the full scrollable page."),
      quality: z.number().int().min(1).max(100).optional().describe("JPEG quality (1-100, only applies when type is jpeg)."),
      width: z.number().int().min(320).max(2560).optional().describe("Viewport width in pixels (320-2560)."),
      height: z.number().int().min(240).max(2560).optional().describe("Viewport height in pixels (240-2560)."),
    }).strict(),
  ),
  operation(
    "generate_pdf",
    "Render page to PDF",
    "Render a public web page in headless Chromium and return a base64-encoded PDF document.",
    z.object({
      url: publicUrlSchema.describe("Public http(s) URL to render as PDF."),
      format: z.enum(["Letter", "Legal", "Tabloid", "A4", "A3", "A5"]).optional().describe("Paper format (default A4)."),
      landscape: z.boolean().optional().describe("Render in landscape orientation."),
      printBackground: z.boolean().optional().describe("Include CSS background graphics."),
    }).strict(),
  ),
] as const;

const operationMap = new Map<string, (typeof browserlessOperations)[number]>(
  browserlessOperations.map((op) => [op.name, op]),
);

const toInputSchema = (schema: z.ZodType) => {
  const { $schema: _ignored, ...jsonSchema } = z.toJSONSchema(schema, { target: "draft-07" }) as Record<string, unknown>;
  return jsonSchema;
};

export const BROWSERLESS_TOOLS = browserlessOperations.map((op) => ({
  name: op.name,
  title: op.title,
  description: op.description,
  inputSchema: toInputSchema(op.schema),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: true,
  },
}));

const currentDescriptors = new Map(
  BROWSERLESS_TOOLS.map((tool) => {
    const risk = operationMap.get(tool.name)?.risk ?? "read";
    return [
      tool.name,
      {
        risk,
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
      },
    ];
  }),
);

export const browserlessRisk = (name: string) => operationMap.get(name)?.risk ?? "write";

export function isCurrentBrowserlessCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string | null;
  riskLevel: string;
}): boolean {
  const current = currentDescriptors.get(entry.toolName);
  return Boolean(
    current
    && entry.versionHash === current.versionHash
    && entry.schemaHash === current.schemaHash
    && entry.riskLevel === current.risk,
  );
}

export function isBrowserlessConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  return connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "browserless"
    && connection.config.connectionMethodKey === BROWSERLESS_METHOD
    && (connection.config.url === BROWSERLESS_DEFAULT_URL || connection.config.url === `${BROWSERLESS_DEFAULT_URL}/`);
}
