import type { TelegramAdapter } from "@chat-adapter/telegram";

/**
 * Strip any unpaired UTF-16 surrogates from a string so Telegram Bot API JSON
 * and multipart payloads never fail UTF-8 validation after slicing near emoji.
 */
export function stripUnpairedSurrogates(value: string): string {
  let result = "";
  let changed = false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        result += value[i] + value[i + 1];
        i += 1;
      } else {
        changed = true;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      changed = true;
      continue;
    }
    result += value[i];
  }
  return changed ? result : value;
}

function isGeneralForumTopicId(value: unknown): boolean {
  return value === 1 || value === "1";
}

function normalizeTelegramFetchPayload(payload: unknown): unknown {
  if (payload instanceof FormData) {
    if (isGeneralForumTopicId(payload.get("message_thread_id"))) {
      payload.delete("message_thread_id");
    }
    for (const field of ["text", "caption"] as const) {
      const entry = payload.get(field);
      if (typeof entry === "string") {
        const cleaned = stripUnpairedSurrogates(entry);
        if (cleaned !== entry) {
          payload.set(field, cleaned);
        }
      }
    }
    return payload;
  }
  if (!payload || typeof payload !== "object") {
    return payload;
  }
  const record = payload as Record<string, unknown>;
  const stripGeneralTopic = isGeneralForumTopicId(record.message_thread_id);
  const cleanedText =
    typeof record.text === "string"
      ? stripUnpairedSurrogates(record.text)
      : undefined;
  const cleanedCaption =
    typeof record.caption === "string"
      ? stripUnpairedSurrogates(record.caption)
      : undefined;
  const textChanged = cleanedText !== undefined && cleanedText !== record.text;
  const captionChanged =
    cleanedCaption !== undefined && cleanedCaption !== record.caption;
  if (!stripGeneralTopic && !textChanged && !captionChanged) {
    return payload;
  }
  const normalized: Record<string, unknown> = { ...record };
  if (stripGeneralTopic) {
    delete normalized.message_thread_id;
  }
  if (textChanged) {
    normalized.text = cleanedText;
  }
  if (captionChanged) {
    normalized.caption = cleanedCaption;
  }
  return normalized;
}

function isEmptyRichEditValidationError(error: unknown, method: string): boolean {
  if (method !== "editMessageText" || !(error instanceof Error)) return false;
  if (error.name !== "ValidationError") return false;
  return error.message.toLowerCase().includes("message text is empty");
}

type InternalTelegramAdapter = {
  richMessagesAvailable?: boolean;
  telegramFetch?: (
    method: string,
    payload?: unknown,
    request?: unknown,
  ) => Promise<unknown>;
  throwTelegramApiError?: (
    method: string,
    status: number,
    data: { parameters?: { migrate_to_chat_id?: unknown } } | undefined,
  ) => never;
  canFallbackFromRichMessage?: (error: unknown, method: string) => boolean;
  rememberRichMessageFailure?: (error: unknown, method: string) => void;
};

/**
 * Apply Paperclip runtime hardening to a TelegramAdapter instance without
 * mutating the pinned pnpm patch or lockfile:
 * 1. Omit Telegram's General forum topic id (`message_thread_id: 1` / `"1"`)
 *    from both JSON and FormData payloads, where Bot API rejects it.
 * 2. Strip lone UTF-16 surrogates from outbound `text` / `caption` payloads.
 * 3. Preserve `parameters.migrate_to_chat_id` on 4xx ValidationErrors so
 *    supergroup migration recovery can remap chat ids automatically.
 * 4. Treat Telegram's `editMessageText` `"message text is empty"` rejection of
 *    `rich_message`-only edits as a rich-message fallback signal.
 */
export function hardenTelegramAdapter<T extends TelegramAdapter>(adapter: T): T {
  const internal = adapter as unknown as InternalTelegramAdapter;
  if (typeof internal.telegramFetch === "function") {
    const origTelegramFetch = internal.telegramFetch.bind(adapter);
    internal.telegramFetch = async (method, payload, request) =>
      origTelegramFetch(method, normalizeTelegramFetchPayload(payload), request);
  }
  if (typeof internal.throwTelegramApiError === "function") {
    const origThrowTelegramApiError =
      internal.throwTelegramApiError.bind(adapter);
    internal.throwTelegramApiError = (method, status, data) => {
      try {
        return origThrowTelegramApiError(method, status, data);
      } catch (error) {
        const migrateToChatId = data?.parameters?.migrate_to_chat_id;
        if (
          typeof migrateToChatId === "number" &&
          error &&
          typeof error === "object"
        ) {
          (error as { migrateToChatId?: string }).migrateToChatId =
            String(migrateToChatId);
        }
        throw error;
      }
    };
  }
  if (typeof internal.canFallbackFromRichMessage === "function") {
    const origCanFallback = internal.canFallbackFromRichMessage.bind(adapter);
    internal.canFallbackFromRichMessage = (error, method) =>
      origCanFallback(error, method) ||
      isEmptyRichEditValidationError(error, method);
  }
  if (typeof internal.rememberRichMessageFailure === "function") {
    const origRememberFailure =
      internal.rememberRichMessageFailure.bind(adapter);
    internal.rememberRichMessageFailure = (error, method) => {
      origRememberFailure(error, method);
      if (isEmptyRichEditValidationError(error, method)) {
        internal.richMessagesAvailable = false;
      }
    };
  }
  return adapter;
}
