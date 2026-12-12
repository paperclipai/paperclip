import { z } from "zod";
import { HttpError } from "../../../errors.js";
import { descriptorHash, stableHash } from "../../tool-catalog-hash.js";

export const ELEVENLABS_API_URL = "https://api.elevenlabs.io/v1";
export const ELEVENLABS_EU_API_URL = "https://api.eu.residency.elevenlabs.io/v1";
export const ELEVENLABS_REST_METHOD = "rest-tts-api-key";

export const elevenLabsResidencyValueSchema = z.enum([
  "global",
  "eu",
  "api.elevenlabs.io",
  "api.eu.residency.elevenlabs.io",
]);

export const elevenLabsResidencySchema = elevenLabsResidencyValueSchema.default("api.elevenlabs.io");

export const ELEVENLABS_OUTPUT_FORMATS = [
  "mp3_44100_128",
  "mp3_44100_64",
  "mp3_22050_32",
  "pcm_16000",
  "pcm_24000",
  "ulaw_8000",
] as const;

const voiceIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9]{10,64}$/, "voiceId must be a valid ElevenLabs voice ID.");

const modelIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9._-]{1,100}$/, "modelId must be a valid ElevenLabs model ID.");

const voiceSettingsSchema = z
  .object({
    stability: z.number().min(0).max(1).optional(),
    similarity_boost: z.number().min(0).max(1).optional(),
    style: z.number().min(0).max(1).optional(),
    use_speaker_boost: z.boolean().optional(),
    speed: z.number().min(0.7).max(1.2).optional(),
  })
  .strict();

function operation(
  name: string,
  title: string,
  description: string,
  risk: "read" | "write" | "destructive",
  schema: z.ZodType,
) {
  return { name: `elevenlabs_${name}`, title, description, risk, schema };
}

export const elevenLabsOperations = [
  operation(
    "get_user_subscription",
    "Get ElevenLabs subscription & credit quota",
    "Inspect the connected ElevenLabs subscription tier, character usage, hard character limit, and reset timestamp.",
    "read",
    z.object({}).strict(),
  ),
  operation(
    "list_voices",
    "List ElevenLabs voices",
    "List available ElevenLabs voices (ID, name, category, description, labels) for text-to-speech synthesis.",
    "read",
    z
      .object({
        search: z.string().min(1).max(120).optional().describe("Optional case-insensitive substring filter on voice name or description."),
        category: z.string().min(1).max(64).optional().describe("Optional voice category filter (e.g., premade, cloned, generated)."),
        limit: z.number().int().min(1).max(100).optional().describe("Maximum voices to return (default 50)."),
      })
      .strict(),
  ),
  operation(
    "list_models",
    "List ElevenLabs TTS models",
    "List available ElevenLabs text-to-speech models, their supported languages, and per-request character limits.",
    "read",
    z
      .object({
        includeNonTts: z.boolean().optional().describe("Include models that do not support text-to-speech (default false)."),
      })
      .strict(),
  ),
  operation(
    "text_to_speech",
    "Generate speech audio (TTS)",
    "Convert text to speech audio using a chosen ElevenLabs voice ID. Consumes workspace/key character credits and returns base64-encoded audio (up to 4 MiB).",
    "write",
    z
      .object({
        voiceId: voiceIdSchema.describe("ElevenLabs voice ID from elevenlabs_list_voices."),
        text: z
          .string()
          .min(1)
          .max(5_000)
          .regex(/\S/, "Text must contain at least one non-whitespace character.")
          .describe("Text to synthesize (1–5,000 characters, must contain non-whitespace text)."),
        modelId: modelIdSchema.optional().describe("TTS model ID (defaults to eleven_multilingual_v2)."),
        outputFormat: z.enum(ELEVENLABS_OUTPUT_FORMATS).optional().describe("Audio output format (defaults to mp3_44100_64)."),
        languageCode: z.string().regex(/^[a-z]{2}(?:-[A-Z]{2})?$/).optional().describe("Optional ISO-639-1 language code (e.g., pl, en)."),
        voiceSettings: voiceSettingsSchema.optional().describe("Optional ElevenLabs voice synthesis settings."),
      })
      .strict(),
  ),
];

export const ELEVENLABS_TOOLS = elevenLabsOperations.map(({ name, title, description, risk, schema }) => ({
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

export function elevenLabsRisk(name: string): "read" | "write" | "destructive" {
  return elevenLabsOperations.find((candidate) => candidate.name === name)?.risk ?? "destructive";
}

const currentContracts = new Map(
  ELEVENLABS_TOOLS.map((tool) => [
    tool.name,
    {
      versionHash: descriptorHash(tool, elevenLabsRisk(tool.name)),
      schemaHash: stableHash(tool.inputSchema),
      riskLevel: elevenLabsRisk(tool.name),
    },
  ]),
);

export function isCurrentElevenLabsCatalogEntry(entry: {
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

export function resolveElevenLabsApiBaseUrl(residency: unknown): string {
  const parsed = elevenLabsResidencySchema.safeParse(residency);
  if (parsed.success && (parsed.data === "eu" || parsed.data === "api.eu.residency.elevenlabs.io")) {
    return ELEVENLABS_EU_API_URL;
  }
  return ELEVENLABS_API_URL;
}

export function resolveElevenLabsConnectionResidency(connection: {
  config?: Record<string, unknown>;
}): "api.elevenlabs.io" | "api.eu.residency.elevenlabs.io" {
  const methodConfig =
    connection.config?.methodConfig
    && typeof connection.config.methodConfig === "object"
    && !Array.isArray(connection.config.methodConfig)
      ? (connection.config.methodConfig as Record<string, unknown>)
      : null;
  if (methodConfig && methodConfig.residency !== undefined) {
    const parsed = elevenLabsResidencyValueSchema.safeParse(methodConfig.residency);
    if (!parsed.success) {
      throw new HttpError(422, "Invalid ElevenLabs data residency configuration.", {
        code: "elevenlabs_invalid_residency",
      });
    }
    return parsed.data === "eu" || parsed.data === "api.eu.residency.elevenlabs.io"
      ? "api.eu.residency.elevenlabs.io"
      : "api.elevenlabs.io";
  }
  const url = connection.config?.url;
  if (url === ELEVENLABS_EU_API_URL || url === `${ELEVENLABS_EU_API_URL}/`) {
    return "api.eu.residency.elevenlabs.io";
  }
  return "api.elevenlabs.io";
}

export function isElevenLabsRestConnection(connection: {
  transport: string;
  config?: Record<string, unknown>;
}): boolean {
  const url = connection.config?.url;
  const allowedUrl =
    url === ELEVENLABS_API_URL
    || url === `${ELEVENLABS_API_URL}/`
    || url === ELEVENLABS_EU_API_URL
    || url === `${ELEVENLABS_EU_API_URL}/`;
  const methodConfig =
    connection.config?.methodConfig
    && typeof connection.config.methodConfig === "object"
    && !Array.isArray(connection.config.methodConfig)
      ? (connection.config.methodConfig as Record<string, unknown>)
      : null;
  if (methodConfig && methodConfig.residency !== undefined) {
    const parsedResidency = elevenLabsResidencyValueSchema.safeParse(methodConfig.residency);
    if (!parsedResidency.success) return false;
    const expectedUrl = resolveElevenLabsApiBaseUrl(parsedResidency.data);
    if (url !== expectedUrl && url !== `${expectedUrl}/`) return false;
  }
  return (
    connection.transport === "rest_api"
    && connection.config?.sourceTemplateKey === "elevenlabs"
    && connection.config.connectionMethodKey === ELEVENLABS_REST_METHOD
    && allowedUrl
  );
}
