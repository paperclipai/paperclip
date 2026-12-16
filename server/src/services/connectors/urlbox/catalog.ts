import { isIP } from "node:net";
import { z } from "zod";
import { isPublicIpAddress } from "../../../lib/ip-address.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const URLBOX_API_URL = "https://api.urlbox.com";
export const URLBOX_METHOD = "api-key";

const uuidSchema = z
  .string()
  .trim()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

function isSafePublicHttpUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
  if (parsed.username || parsed.password) return false;
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") || hostname.endsWith(".local") || hostname.endsWith(".internal")) {
    return false;
  }
  const bare = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  if (isIP(bare) !== 0) {
    return isPublicIpAddress(bare);
  }
  return hostname.includes(".");
}

const publicUrlSchema = z.string().trim().min(1).max(2048).refine(isSafePublicHttpUrl, "Must be a public http/https URL.");

const formatSchema = z.enum(["png", "jpeg", "webp", "avif", "pdf", "svg", "md", "html"]);

const renderOptionsSchema = z
  .object({
    url: publicUrlSchema,
    format: formatSchema.optional(),
    width: z.number().int().min(100).max(4096).optional(),
    height: z.number().int().min(100).max(4096).optional(),
    fullPage: z.boolean().optional(),
    thumbWidth: z.number().int().min(32).max(2048).optional(),
    darkMode: z.boolean().optional(),
    blockAds: z.boolean().optional(),
    hideCookieBanners: z.boolean().optional(),
    metadata: z.boolean().optional(),
  })
  .strict();

const renderInputProperties = {
  url: { type: "string", format: "uri", maxLength: 2048, description: "Public http/https webpage URL to render." },
  format: {
    type: "string",
    enum: ["png", "jpeg", "webp", "avif", "pdf", "svg", "md", "html"],
    description: "Output render format (default 'webp').",
  },
  width: { type: "integer", minimum: 100, maximum: 4096, description: "Viewport width in pixels." },
  height: { type: "integer", minimum: 100, maximum: 4096, description: "Viewport height in pixels." },
  fullPage: { type: "boolean", description: "Capture the full scrollable page height." },
  thumbWidth: { type: "integer", minimum: 32, maximum: 2048, description: "Optional resized thumbnail width in pixels." },
  darkMode: { type: "boolean", description: "Emulate prefers-color-scheme: dark." },
  blockAds: { type: "boolean", description: "Block common advertising networks during capture." },
  hideCookieBanners: { type: "boolean", description: "Hide common cookie consent banners." },
  metadata: { type: "boolean", description: "Include page metadata (title, description, Open Graph tags) in the response." },
};

export interface UrlboxOperation {
  name: string;
  description: string;
  risk: "read" | "write";
  schema: z.ZodTypeAny;
  inputSchema: Record<string, unknown>;
}

export const urlboxOperations: UrlboxOperation[] = [
  {
    name: "urlbox_render_sync",
    description: "Synchronously render a public webpage URL into a screenshot, PDF, Markdown, or HTML artifact and return its render URL and metadata.",
    risk: "read",
    schema: renderOptionsSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: renderInputProperties,
    },
  },
  {
    name: "urlbox_get_render",
    description: "Check the status and result URL of an existing Urlbox render job by its UUID renderId.",
    risk: "read",
    schema: z.object({ renderId: uuidSchema }).strict(),
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["renderId"],
      properties: {
        renderId: { type: "string", description: "UUID of the Urlbox render job." },
      },
    },
  },
  {
    name: "urlbox_render_async",
    description: "Queue an asynchronous Urlbox render job for a public webpage URL and return its renderId and statusUrl for polling.",
    risk: "write",
    schema: renderOptionsSchema,
    inputSchema: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: renderInputProperties,
    },
  },
];

export const URLBOX_TOOLS = urlboxOperations.map((operation) => ({
  name: operation.name,
  description: operation.description,
  inputSchema: operation.inputSchema,
  annotations: {
    readOnlyHint: operation.risk === "read",
    destructiveHint: false,
  },
}));

const riskByName = new Map(urlboxOperations.map((operation) => [operation.name, operation.risk]));
const expectedByName = new Map(
  URLBOX_TOOLS.map((tool) => {
    const risk = riskByName.get(tool.name) ?? "destructive";
    return [
      tool.name,
      {
        versionHash: descriptorHash(tool, risk),
        schemaHash: stableHash(tool.inputSchema),
        riskLevel: risk,
      },
    ];
  }),
);

export function urlboxRisk(name: string): "read" | "write" | "destructive" {
  return riskByName.get(name) ?? "destructive";
}

export function isCurrentUrlboxCatalogEntry(entry: {
  toolName: string;
  versionHash: string;
  schemaHash: string;
  riskLevel: string;
}): boolean {
  const expected = expectedByName.get(entry.toolName);
  return Boolean(
    expected &&
      expected.versionHash === entry.versionHash &&
      expected.schemaHash === entry.schemaHash &&
      expected.riskLevel === entry.riskLevel,
  );
}

export function isUrlboxConnection(connection: { transport: string; config?: unknown }): boolean {
  if (connection.transport !== "rest_api") return false;
  if (!connection.config || typeof connection.config !== "object" || Array.isArray(connection.config)) return false;
  const config = connection.config as Record<string, unknown>;
  if (config.sourceTemplateKey !== "urlbox" || config.connectionMethodKey !== URLBOX_METHOD) return false;
  if (typeof config.url !== "string") return false;
  try {
    const parsed = new URL(config.url);
    return parsed.origin === URLBOX_API_URL && (parsed.pathname === "/" || parsed.pathname === "");
  } catch {
    return false;
  }
}
