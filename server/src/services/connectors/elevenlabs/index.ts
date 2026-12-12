import { HttpError } from "../../../errors.js";
import { redactorFor, type GovernedRestRequest } from "../rest-transport.js";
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

function extractApiKey(headers: Record<string, string>): string {
  const apiKey = Object.entries(headers).find(([key]) => key.toLowerCase() === "xi-api-key")?.[1];
  if (!apiKey || /^[\s]*$/.test(apiKey) || /[\r\n]/.test(apiKey)) {
    throw failure(422, "elevenlabs_credential_missing", "Reconnect ElevenLabs to restore its API key.");
  }
  return apiKey;
}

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
  const apiKey = extractApiKey(headers);
  const sanitize = redactorFor(apiKey);
  const baseUrl = resolveElevenLabsApiBaseUrl(residency);
  const base = new URL(baseUrl);
  const basePrefix = base.pathname.replace(/\/$/, "");

  const deadlineError = failure(
    504,
    "elevenlabs_deadline_exceeded",
    "The ElevenLabs request timed out. If speech synthesis was submitted, check usage before retrying.",
  );

  async function withinDeadline<T>(work: () => Promise<T>): Promise<T> {
    const remaining = deadlineAt - Date.now();
    if (signal.aborted || remaining <= 0) throw deadlineError;
    let abort!: () => void;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => {
          if (signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
          return work();
        }),
        new Promise<never>((_resolve, reject) => {
          abort = () => reject(deadlineError);
          signal.addEventListener("abort", abort, { once: true });
          timer = setTimeout(abort, remaining);
        }),
      ]);
    } finally {
      signal.removeEventListener("abort", abort);
      if (timer) clearTimeout(timer);
    }
  }

  function mapHttpError(responseStatus: number): HttpError {
    const status = [400, 401, 402, 403, 404, 422, 429].includes(responseStatus) ? responseStatus : 502;
    return failure(
      status,
      "elevenlabs_request_failed",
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
  }

  async function sendRaw(options: {
    path: string;
    method: "GET" | "POST";
    query?: Record<string, string | undefined>;
    jsonBody?: unknown;
    accept: string;
    maxBytes: number;
  }): Promise<{ buffer: Buffer; headers: Headers; status: number }> {
    const url = new URL(`${basePrefix}${options.path}`, base.origin);
    if (url.origin !== base.origin || !url.pathname.startsWith(`${basePrefix}/`)) {
      throw failure(400, "elevenlabs_invalid_endpoint", "Unexpected ElevenLabs endpoint.");
    }
    if (options.query) {
      for (const [key, value] of Object.entries(options.query)) {
        if (value !== undefined) url.searchParams.set(key, value);
      }
    }

    let body: string | undefined;
    if (options.jsonBody !== undefined) {
      body = JSON.stringify(options.jsonBody);
      if (Buffer.byteLength(body) > MAX_JSON_BYTES) {
        throw failure(422, "elevenlabs_input_limit", "The ElevenLabs request exceeds the allowed size limit.");
      }
    }

    const requestHeaders: Record<string, string> = {
      Accept: options.accept,
      "User-Agent": "Paperclip",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      "xi-api-key": apiKey,
    };

    const isWrite = options.method !== "GET";
    let response: Response;
    try {
      response = await withinDeadline(() =>
        request(url.href, {
          method: options.method,
          headers: requestHeaders,
          redirect: "error",
          signal,
          ...(body === undefined ? {} : { body }),
        }),
      );
    } catch (error) {
      if (error === deadlineError || signal.aborted || Date.now() >= deadlineAt) throw deadlineError;
      throw failure(
        502,
        "elevenlabs_outcome_unknown",
        isWrite
          ? "ElevenLabs did not return a result. Credits may have been consumed; inspect usage before retrying."
          : "ElevenLabs did not return a response. Check connectivity and retry.",
      );
    }

    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      if (isWrite && (response.status >= 500 || response.status === 408)) {
        throw failure(
          502,
          "elevenlabs_outcome_unknown",
          "ElevenLabs reported a server error during speech synthesis. Check credit usage before retrying.",
        );
      }
      throw mapHttpError(response.status);
    }

    if (!response.body) {
      return { buffer: Buffer.alloc(0), headers: response.headers, status: response.status };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    const outputLimitError = failure(
      502,
      "elevenlabs_output_limit",
      `ElevenLabs response exceeded ${Math.round(options.maxBytes / (1024 * 1024))} MiB. Try shorter text or a lower-bitrate outputFormat.`,
    );
    try {
      for (;;) {
        const part = await withinDeadline(() => reader.read());
        if (part.done) break;
        total += part.value.byteLength;
        if (total > options.maxBytes) throw outputLimitError;
        chunks.push(part.value);
      }
    } catch (error) {
      if (error === deadlineError || error === outputLimitError) throw error;
      throw failure(502, "elevenlabs_outcome_unknown", "ElevenLabs' response stream was interrupted.");
    } finally {
      void reader.cancel().catch(() => {});
    }

    return { buffer: Buffer.concat(chunks), headers: response.headers, status: response.status };
  }

  async function getJson(path: string): Promise<unknown> {
    const { buffer } = await sendRaw({
      path,
      method: "GET",
      accept: "application/json",
      maxBytes: MAX_JSON_BYTES,
    });
    if (buffer.byteLength === 0) return null;
    try {
      return JSON.parse(buffer.toString("utf8"));
    } catch {
      throw failure(502, "elevenlabs_invalid_response", "ElevenLabs returned an invalid JSON response.");
    }
  }

  async function probe() {
    const sub = pickSafeSubscription(await getJson("/user/subscription"));
    return sanitize({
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
        const outputFormat = typeof args.outputFormat === "string" ? args.outputFormat : "mp3_44100_128";
        const body: Record<string, unknown> = {
          text,
          model_id: modelId,
          ...(typeof args.languageCode === "string" ? { language_code: args.languageCode } : {}),
          ...(args.voiceSettings !== undefined ? { voice_settings: args.voiceSettings } : {}),
        };
        const { buffer, headers: responseHeaders } = await sendRaw({
          path: `/text-to-speech/${encodeURIComponent(voiceId)}`,
          method: "POST",
          query: { output_format: outputFormat },
          jsonBody: body,
          accept: "audio/mpeg, application/octet-stream",
          maxBytes: MAX_AUDIO_BYTES,
        });
        const contentType = responseHeaders.get("content-type") ?? "audio/mpeg";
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
    return sanitize(result);
  }

  return { probe, invoke };
}
