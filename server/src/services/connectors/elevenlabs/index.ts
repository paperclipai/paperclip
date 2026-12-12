import { HttpError } from "../../../errors.js";
import { createGovernedRestTransport, type GovernedRestRequest } from "../rest-transport.js";
import { elevenLabsOperations, resolveElevenLabsApiBaseUrl } from "./catalog.js";

export {
  ELEVENLABS_API_URL,
  ELEVENLABS_EU_API_URL,
  ELEVENLABS_OUTPUT_FORMATS,
  ELEVENLABS_REST_METHOD,
  ELEVENLABS_TOOLS,
  elevenLabsRisk,
  isCurrentElevenLabsCatalogEntry,
  isElevenLabsRestConnection,
  resolveElevenLabsApiBaseUrl,
  resolveElevenLabsConnectionResidency,
} from "./catalog.js";

export type ElevenLabsRequest = GovernedRestRequest;

const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_AUDIO_BYTES = 4 * 1024 * 1024;

const SUBSCRIPTION_SAFE_FIELDS = [
  "tier",
  "character_count",
  "character_limit",
  "can_extend_character_limit",
  "allowed_to_extend_character_limit",
  "next_character_count_reset_unix",
  "voice_limit",
  "max_voice_add_edits",
  "voice_add_edit_counter",
  "professional_voice_limit",
  "can_use_instant_voice_cloning",
  "can_use_professional_voice_cloning",
  "currency",
  "status",
  "billing_period",
] as const;

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

const failure = (status: number, code: string, message: string) => new HttpError(status, message, { code });

function pickSafeSubscription(raw: unknown): Record<string, unknown> {
  const source = record(raw);
  const out: Record<string, unknown> = {};
  for (const field of SUBSCRIPTION_SAFE_FIELDS) {
    if (source[field] !== undefined) out[field] = source[field];
  }
  if (typeof out.character_limit === "number" && typeof out.character_count === "number") {
    out.remaining_characters = Math.max(0, out.character_limit - out.character_count);
  }
  return out;
}

function pickSafeVoice(raw: unknown): Record<string, unknown> {
  const source = record(raw);
  return {
    ...(source.voice_id !== undefined ? { voiceId: source.voice_id } : {}),
    ...(source.name !== undefined ? { name: source.name } : {}),
    ...(source.category !== undefined ? { category: source.category } : {}),
    ...(source.description !== undefined ? { description: source.description } : {}),
    ...(source.labels && typeof source.labels === "object" && !Array.isArray(source.labels) ? { labels: source.labels } : {}),
    ...(typeof source.preview_url === "string" && source.preview_url.startsWith("https://")
      ? { previewUrl: source.preview_url }
      : {}),
  };
}

function pickSafeModel(raw: unknown): Record<string, unknown> {
  const source = record(raw);
  const languages = Array.isArray(source.languages)
    ? source.languages
        .map((lang) => {
          const item = record(lang);
          return typeof item.language_id === "string"
            ? { languageId: item.language_id, ...(typeof item.name === "string" ? { name: item.name } : {}) }
            : null;
        })
        .filter(Boolean)
    : undefined;
  return {
    ...(source.model_id !== undefined ? { modelId: source.model_id } : {}),
    ...(source.name !== undefined ? { name: source.name } : {}),
    ...(source.description !== undefined ? { description: source.description } : {}),
    ...(source.can_do_text_to_speech !== undefined ? { canDoTextToSpeech: source.can_do_text_to_speech } : {}),
    ...(source.maximum_text_length_per_request !== undefined
      ? { maxTextLengthPerRequest: source.maximum_text_length_per_request }
      : {}),
    ...(source.token_cost_factor !== undefined ? { tokenCostFactor: source.token_cost_factor } : {}),
    ...(languages ? { languages } : {}),
  };
}

/**
 * Reviewed TTS-only ElevenLabs REST adapter using a scoped `xi-api-key`.
 * Supports hard per-key character/credit limits enforced by ElevenLabs and
 * optional EU data residency (`https://api.eu.residency.elevenlabs.io/v1`).
 */
export function elevenLabsClient(
  headers: Record<string, string>,
  request: ElevenLabsRequest,
  residency: unknown = "global",
  signal: AbortSignal = AbortSignal.timeout(30_000),
  deadlineAt: number = Date.now() + 30_000,
) {
  const baseUrl = resolveElevenLabsApiBaseUrl(residency);
  const transport = createGovernedRestTransport({
    headers,
    request,
    baseUrl,
    maxBytes: MAX_JSON_BYTES,
    signal,
    deadlineAt,
    defaultHeaders: { "User-Agent": "Paperclip" },
    credentialHeader: { name: "xi-api-key", prefix: "" },
    errors: {
      credentialMissing: {
        code: "elevenlabs_credential_missing",
        message: "Reconnect ElevenLabs to restore its API key.",
      },
      invalidEndpoint: {
        code: "elevenlabs_invalid_endpoint",
        message: "Unexpected ElevenLabs endpoint.",
      },
      deadlineExceeded: {
        code: "elevenlabs_deadline_exceeded",
        message:
          "The ElevenLabs request timed out. If speech synthesis was submitted, credits may have been consumed; check credit usage before retrying.",
      },
      inputLimit: {
        code: "elevenlabs_input_limit",
        message: "The ElevenLabs request exceeds the allowed size limit.",
      },
      outputLimit: {
        code: "elevenlabs_output_limit",
        message:
          "ElevenLabs response exceeded the allowed size limit. If speech synthesis was requested, credits may have been consumed; try shorter text or a lower-bitrate outputFormat.",
      },
      outcomeUnknown: {
        code: "elevenlabs_outcome_unknown",
        transportMessage: (isWrite) =>
          isWrite
            ? "ElevenLabs did not return a result. Credits may have been consumed; check credit usage before retrying."
            : "ElevenLabs did not return a response. Check connectivity and retry.",
        serverErrorMessage:
          "ElevenLabs reported a server error during speech synthesis. Credits may have been consumed; check credit usage before retrying.",
        interruptedMessage:
          "ElevenLabs' speech synthesis response was interrupted or exceeded the 4 MiB limit. Credits may have been consumed; check credit usage before retrying with shorter text or a lower-bitrate outputFormat.",
        unparseableWriteMessage:
          "ElevenLabs returned an unreadable response during speech synthesis. Credits may have been consumed; check credit usage before retrying.",
      },
      invalidResponse: {
        code: "elevenlabs_invalid_response",
        message: "ElevenLabs returned an invalid JSON response.",
      },
      httpError: (responseStatus) => {
        const status = [400, 401, 402, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
        const code =
          status === 401 || status === 403
            ? "elevenlabs_credential_invalid"
            : status === 402
              ? "elevenlabs_quota_exceeded"
              : "elevenlabs_request_failed";
        return failure(
          status,
          code,
          status === 401 || status === 403
            ? "ElevenLabs denied access. Check that your API key has the required permissions (Text-to-Speech, Voices, Models, User) and has not hit its configured character limit."
            : status === 402
              ? "ElevenLabs reported insufficient credits or a plan limit on this workspace or API key."
              : status === 429
                ? "ElevenLabs rate limited this request. Wait a moment before retrying."
                : status === 404
                  ? "ElevenLabs could not find the requested voice or resource."
                  : "ElevenLabs could not complete this request. Check the arguments and try again.",
        );
      },
    },
  });

  async function getJson(path: string): Promise<unknown> {
    const { body } = await transport.send({
      path,
      method: "GET",
      headers: { Accept: "application/json" },
      maxBytes: MAX_JSON_BYTES,
    });
    return body;
  }

  async function probe() {
    const sub = pickSafeSubscription(await getJson("/user/subscription"));
    return transport.sanitize({
      connected: true,
      residency: baseUrl === resolveElevenLabsApiBaseUrl("eu") ? "eu" : "global",
      ...(sub.tier !== undefined ? { tier: sub.tier } : {}),
      ...(sub.status !== undefined ? { status: sub.status } : {}),
      ...(sub.character_count !== undefined ? { characterCount: sub.character_count } : {}),
      ...(sub.character_limit !== undefined ? { characterLimit: sub.character_limit } : {}),
      ...(sub.remaining_characters !== undefined ? { remainingCharacters: sub.remaining_characters } : {}),
    });
  }

  async function invoke(name: string, parameters: unknown): Promise<unknown> {
    const operation = elevenLabsOperations.find((candidate) => candidate.name === name);
    if (!operation) throw failure(404, "elevenlabs_tool_not_found", "ElevenLabs action not found.");
    const parsed = operation.schema.safeParse(parameters ?? {});
    if (!parsed.success) throw failure(422, "elevenlabs_arguments_invalid", "Invalid ElevenLabs action arguments.");
    const args = record(parsed.data);

    let result: unknown;
    switch (name) {
      case "elevenlabs_get_user_subscription": {
        result = pickSafeSubscription(await getJson("/user/subscription"));
        break;
      }
      case "elevenlabs_list_voices": {
        const payload = record(await getJson("/voices"));
        if (!Array.isArray(payload.voices)) {
          throw failure(502, "elevenlabs_invalid_response", "ElevenLabs returned an invalid voices response.");
        }
        const search = typeof args.search === "string" ? args.search.toLowerCase() : null;
        const category = typeof args.category === "string" ? args.category.toLowerCase() : null;
        const limit = typeof args.limit === "number" ? args.limit : 50;
        const voices = payload.voices
          .map(pickSafeVoice)
          .filter((voice) => {
            if (category && String(voice.category ?? "").toLowerCase() !== category) return false;
            if (search) {
              const hay = `${voice.name ?? ""} ${voice.description ?? ""}`.toLowerCase();
              if (!hay.includes(search)) return false;
            }
            return true;
          })
          .slice(0, limit);
        result = { voices, count: voices.length };
        break;
      }
      case "elevenlabs_list_models": {
        const payload = await getJson("/models");
        if (!Array.isArray(payload)) {
          throw failure(502, "elevenlabs_invalid_response", "ElevenLabs returned an invalid models response.");
        }
        const includeNonTts = args.includeNonTts === true;
        const models = payload
          .map(pickSafeModel)
          .filter((model) => includeNonTts || model.canDoTextToSpeech === true);
        result = { models, count: models.length };
        break;
      }
      case "elevenlabs_text_to_speech": {
        const voiceId = String(args.voiceId);
        const text = String(args.text);
        const modelId = typeof args.modelId === "string" ? args.modelId : "eleven_multilingual_v2";
        const outputFormat = typeof args.outputFormat === "string" ? args.outputFormat : "mp3_44100_64";
        const body: Record<string, unknown> = {
          text,
          model_id: modelId,
          ...(typeof args.languageCode === "string" ? { language_code: args.languageCode } : {}),
          ...(args.voiceSettings !== undefined ? { voice_settings: args.voiceSettings } : {}),
        };
        const { body: rawAudio, headers: responseHeaders } = await transport.send({
          path: `/text-to-speech/${encodeURIComponent(voiceId)}`,
          method: "POST",
          query: { output_format: outputFormat },
          jsonBody: body,
          headers: { Accept: "audio/mpeg, application/octet-stream" },
          maxBytes: MAX_AUDIO_BYTES,
          responseType: "buffer",
        });
        const buffer = Buffer.isBuffer(rawAudio) ? rawAudio : Buffer.alloc(0);
        const rawContentType = responseHeaders.get("content-type");
        const normalizedContentType = rawContentType?.split(";")[0]?.trim().toLowerCase() ?? "";
        if (
          !normalizedContentType.startsWith("audio/")
          && normalizedContentType !== "application/octet-stream"
        ) {
          throw failure(
            502,
            "elevenlabs_invalid_response",
            "ElevenLabs returned a non-audio response during speech synthesis. Credits may have been consumed; check credit usage before retrying.",
          );
        }
        if (buffer.byteLength === 0) {
          throw failure(
            502,
            "elevenlabs_invalid_response",
            "ElevenLabs returned an empty audio response during speech synthesis. Credits may have been consumed; check credit usage before retrying.",
          );
        }
        const contentType = rawContentType ?? "audio/mpeg";
        const requestId = responseHeaders.get("request-id") ?? responseHeaders.get("x-request-id");
        result = {
          voiceId,
          modelId,
          outputFormat,
          contentType,
          byteLength: buffer.byteLength,
          characterCount: text.length,
          ...(requestId ? { requestId } : {}),
          audioBase64: buffer.toString("base64"),
        };
        break;
      }
    }
    return transport.sanitize(result);
  }

  return { probe, invoke };
}
