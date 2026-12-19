import { z } from "zod";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const DEEPGRAM_API_URL = "https://api.deepgram.com/v1";
export const DEEPGRAM_METHOD = "rest-api-key";

const projectId = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "Invalid Deepgram project ID.")
  .describe("Deepgram project ID (UUID).");

const isoDate = z
  .string()
  .min(4)
  .max(64)
  .regex(/^\d{4}-\d{2}-\d{2}(?:T[0-9:.+-Z]+)?$/, "Expected ISO date (YYYY-MM-DD or ISO-8601 timestamp).");

const publicHttpsUrl = z
  .string()
  .url()
  .max(2048)
  .refine(
    (raw) => {
      try {
        const parsed = new URL(raw);
        if (parsed.protocol !== "https:") return false;
        const host = parsed.hostname.toLowerCase();
        if (host === "localhost" || host.endsWith(".local") || host.endsWith(".internal")) return false;
        if (/^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|0\.|\[?::1\]?$)/.test(host)) return false;
        return true;
      } catch {
        return false;
      }
    },
    { message: "Audio URL must be a public https:// URL." },
  )
  .describe("Public HTTPS URL of the audio file to transcribe.");

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodTypeAny,
) {
  return { name: `deepgram_${name}`, title, description, risk, schema };
}

export const deepgramOperations = [
  operation(
    "list_projects",
    "List Deepgram projects",
    "List Deepgram projects accessible to the connected API key.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_models",
    "List Deepgram models",
    "List available Deepgram Speech-to-Text (STT) and Text-to-Speech (TTS) models.",
    "read",
    z
      .object({
        includeOutdated: z.boolean().optional().describe("Include outdated models (default false)."),
      })
      .strict(),
  ),
  operation(
    "get_project_balances",
    "Get Deepgram project balances",
    "List credit balances for a Deepgram project (requires Admin/Owner key scope).",
    "read",
    z.object({ projectId }).strict(),
  ),
  operation(
    "get_project_usage",
    "Get Deepgram project usage",
    "Retrieve aggregated usage summary for a Deepgram project over an optional date range (requires Admin/Owner key scope).",
    "read",
    z
      .object({
        projectId,
        start: isoDate.optional().describe("Start date (YYYY-MM-DD)."),
        end: isoDate.optional().describe("End date (YYYY-MM-DD)."),
      })
      .strict(),
  ),
  operation(
    "list_requests",
    "List Deepgram project requests",
    "List recent API requests logged under a Deepgram project (requires Admin/Owner key scope).",
    "read",
    z
      .object({
        projectId,
        start: isoDate.optional().describe("Start date (YYYY-MM-DD)."),
        end: isoDate.optional().describe("End date (YYYY-MM-DD)."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum requests to return (1-100, default 20)."),
        status: z.enum(["succeeded", "failed"]).optional().describe("Optional request status filter."),
      })
      .strict(),
  ),
  operation(
    "analyze_text",
    "Analyze text with Deepgram Read",
    "Run Deepgram Text Intelligence (summarization, sentiment analysis, topics, and intents) on plain text.",
    "read",
    z
      .object({
        text: z.string().min(1).max(100_000).describe("Plain text to analyze."),
        language: z.string().min(2).max(16).default("en").describe("BCP-47 language code (default en)."),
        summarize: z.boolean().optional().describe("Generate a concise summary."),
        sentiment: z.boolean().optional().describe("Analyze sentiment."),
        topics: z.boolean().optional().describe("Extract topics."),
        intents: z.boolean().optional().describe("Extract intents."),
      })
      .strict()
      .refine((v) => Boolean(v.summarize || v.sentiment || v.topics || v.intents), {
        message: "Enable at least one analysis feature (summarize, sentiment, topics, or intents).",
      }),
  ),
  operation(
    "transcribe_url",
    "Transcribe audio URL with Deepgram",
    "Transcribe a public HTTPS audio or video URL using Deepgram pre-recorded Speech-to-Text.",
    "write",
    z
      .object({
        url: publicHttpsUrl,
        model: z.string().min(1).max(64).default("nova-3").describe("Deepgram STT model (default nova-3)."),
        language: z.string().min(2).max(16).optional().describe("Optional language code (e.g. en)."),
        smartFormat: z.boolean().optional().describe("Apply smart formatting and punctuation (default true)."),
        diarize: z.boolean().optional().describe("Enable speaker diarization."),
        summarize: z.enum(["v2"]).optional().describe("Optional summarization version (v2)."),
      })
      .strict(),
  ),
  operation(
    "update_project",
    "Update Deepgram project",
    "Update a Deepgram project's name or company metadata (requires Admin/Owner key scope).",
    "write",
    z
      .object({
        projectId,
        name: z.string().min(1).max(255).optional().describe("Updated project name."),
        company: z.string().min(1).max(255).optional().describe("Updated company name."),
      })
      .strict()
      .refine((v) => v.name !== undefined || v.company !== undefined, {
        message: "Provide at least one of name or company.",
      }),
  ),
] as const;

export const DEEPGRAM_TOOLS = deepgramOperations.map((item) => ({
  name: item.name,
  title: item.title,
  description: item.description,
  inputSchema: z.toJSONSchema(item.schema) as Record<string, unknown>,
  annotations: {
    readOnlyHint: item.risk === "read",
    destructiveHint: item.risk === "destructive",
    idempotentHint: item.risk === "read",
    openWorldHint: true,
  },
}));

const TOOL_BY_NAME = new Map<string, (typeof DEEPGRAM_TOOLS)[number]>(DEEPGRAM_TOOLS.map((tool) => [tool.name, tool]));
const RISK_BY_NAME = new Map<string, "read" | "write" | "destructive">(deepgramOperations.map((op) => [op.name, op.risk]));

export function deepgramRisk(toolName: string): "read" | "write" | "destructive" {
  return RISK_BY_NAME.get(toolName) ?? "write";
}

export function isCurrentDeepgramCatalogEntry(entry: {
  toolName: string;
  riskLevel: string;
  versionHash: string;
  schemaHash?: string | null;
}): boolean {
  const tool = TOOL_BY_NAME.get(entry.toolName);
  if (!tool) return false;
  const risk = deepgramRisk(entry.toolName);
  return (
    entry.riskLevel === risk &&
    entry.versionHash === descriptorHash(tool, risk) &&
    entry.schemaHash === stableHash(tool.inputSchema)
  );
}

export function isDeepgramConnection(connection: { transport: string; config?: Record<string, unknown> }): boolean {
  const source = connection.config?.sourceTemplateKey;
  const method = connection.config?.connectionMethodKey ?? connection.config?.methodKey;
  return connection.transport === "rest_api" && source === "deepgram" && (method === undefined || method === DEEPGRAM_METHOD);
}
