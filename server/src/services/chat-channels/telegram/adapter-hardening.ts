import type { TelegramAdapter } from "@chat-adapter/telegram";
import { formatTelegramRichMessage } from "./rich-markdown.js";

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

const TELEGRAM_MESSAGE_CACHE_MAX_THREADS = 64;
const TELEGRAM_MESSAGE_CACHE_MAX_PER_THREAD = 20;
const TELEGRAM_MEDIA_GROUP_FLUSHED_TTL_MS = 5 * 60 * 1_000;

function isGeneralForumTopicId(value: unknown): boolean {
  return value === 1 || value === "1";
}

function sanitizeSurrogatesDeep(value: unknown, depth = 0): unknown {
  if (depth > 8) return value;
  if (typeof value === "string") return stripUnpairedSurrogates(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const sanitized = sanitizeSurrogatesDeep(item, depth + 1);
      if (sanitized !== item) changed = true;
      return sanitized;
    });
    return changed ? next : value;
  }
  if (!value || typeof value !== "object") return value;
  const record = value as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    const sanitized = sanitizeSurrogatesDeep(entry, depth + 1);
    if (sanitized !== entry) changed = true;
    next[key] = sanitized;
  }
  return changed ? next : value;
}

function sanitizeJsonStringSurrogates(entry: string): string {
  try {
    const parsed: unknown = JSON.parse(entry);
    const sanitized = sanitizeSurrogatesDeep(parsed);
    if (sanitized !== parsed) {
      return JSON.stringify(sanitized);
    }
    return stripUnpairedSurrogates(entry);
  } catch {
    return stripUnpairedSurrogates(entry);
  }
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
    for (const field of ["reply_markup", "media"] as const) {
      const entry = payload.get(field);
      if (typeof entry === "string") {
        const cleaned = sanitizeJsonStringSurrogates(entry);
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
  const cleanedReplyMarkup =
    record.reply_markup !== undefined
      ? sanitizeSurrogatesDeep(record.reply_markup)
      : undefined;
  const cleanedRichMessage =
    record.rich_message !== undefined
      ? formatTelegramRichMessage(sanitizeSurrogatesDeep(record.rich_message))
      : undefined;
  const textChanged = cleanedText !== undefined && cleanedText !== record.text;
  const captionChanged =
    cleanedCaption !== undefined && cleanedCaption !== record.caption;
  const replyMarkupChanged =
    cleanedReplyMarkup !== undefined && cleanedReplyMarkup !== record.reply_markup;
  const richMessageChanged =
    cleanedRichMessage !== undefined && cleanedRichMessage !== record.rich_message;
  if (
    !stripGeneralTopic &&
    !textChanged &&
    !captionChanged &&
    !replyMarkupChanged &&
    !richMessageChanged
  ) {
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
  if (replyMarkupChanged) {
    normalized.reply_markup = cleanedReplyMarkup;
  }
  if (richMessageChanged) {
    normalized.rich_message = cleanedRichMessage;
  }
  return normalized;
}

export function canonicalizeInboundGeneralForumTopic(update: unknown): void {
  if (!update || typeof update !== "object" || Array.isArray(update)) return;
  const root = update as Record<string, unknown>;
  const candidates = [
    root.message,
    root.edited_message,
    root.message_reaction,
    root.stopped_message_generation,
    (root.callback_query as { message?: unknown } | undefined)?.message,
  ];
  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate === "object" &&
      !Array.isArray(candidate) &&
      isGeneralForumTopicId(
        (candidate as { message_thread_id?: unknown }).message_thread_id,
      )
    ) {
      delete (candidate as { message_thread_id?: unknown }).message_thread_id;
    }
  }
}

function isEmptyRichEditValidationError(error: unknown, method: string): boolean {
  if (method !== "editMessageText" || !(error instanceof Error)) return false;
  if (error.name !== "ValidationError") return false;
  return error.message.toLowerCase().includes("message text is empty");
}

type InternalTelegramAdapter = {
  name?: string;
  chat?: {
    getState?: () => {
      get: <T>(key: string) => Promise<T | null | undefined>;
      set: (key: string, value: unknown, ttlMs?: number) => Promise<void>;
    };
  };
  messageCache?: Map<string, unknown[]>;
  richMessagesAvailable?: boolean;
  handleWebhook?: (request: Request, options?: unknown) => Promise<Response>;
  processUpdate?: (update: unknown, options?: unknown) => void;
  cacheMessage?: (message: { threadId?: string }) => void;
  processIncomingMediaGroup?: (
    telegramMessage: { media_group_id?: string },
    threadId: string,
  ) => Promise<void>;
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

class InvalidTelegramWebhookPayloadError extends SyntaxError {
  constructor() {
    super("Invalid Telegram webhook payload");
    this.name = "InvalidTelegramWebhookPayloadError";
  }
}

const REQUIRED_TELEGRAM_ADAPTER_HOOKS = [
  "handleWebhook",
  "processUpdate",
  "cacheMessage",
  "processIncomingMediaGroup",
  "telegramFetch",
  "throwTelegramApiError",
  "canFallbackFromRichMessage",
  "rememberRichMessageFailure",
] as const;

export function hardenTelegramAdapter<T extends TelegramAdapter>(
  adapter: T,
  options?: { requireHooks?: boolean },
): T {
  const internal = adapter as unknown as InternalTelegramAdapter;
  if (options?.requireHooks) {
    const missingHooks: string[] = REQUIRED_TELEGRAM_ADAPTER_HOOKS.filter(
      (hook) => typeof internal[hook] !== "function",
    );
    if (!(internal.messageCache instanceof Map)) {
      missingHooks.push("messageCache");
    }
    if (missingHooks.length > 0) {
      throw new Error(
        `Telegram adapter hardening contract is unavailable: missing ${missingHooks.join(", ")}`,
      );
    }
  }
  if (typeof internal.handleWebhook === "function") {
    const origHandleWebhook = internal.handleWebhook.bind(adapter);
    internal.handleWebhook = async (request, webhookOptions) => {
      const ownJsonDescriptor = Object.getOwnPropertyDescriptor(request, "json");
      const origJson = request.json.bind(request);
      Object.defineProperty(request, "json", {
        configurable: true,
        writable: true,
        value: async () => {
          const parsed: unknown = await origJson();
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new InvalidTelegramWebhookPayloadError();
          }
          return parsed;
        },
      });
      try {
        return await origHandleWebhook(request, webhookOptions);
      } catch (error) {
        if (error instanceof InvalidTelegramWebhookPayloadError) {
          return new Response("Invalid Telegram webhook payload", {
            status: 400,
          });
        }
        throw error;
      } finally {
        if (ownJsonDescriptor) {
          Object.defineProperty(request, "json", ownJsonDescriptor);
        } else {
          delete (request as Partial<Request>).json;
        }
      }
    };
  }
  if (typeof internal.processUpdate === "function") {
    const origProcessUpdate = internal.processUpdate.bind(adapter);
    internal.processUpdate = (update, options) => {
      if (!update || typeof update !== "object" || Array.isArray(update)) {
        return;
      }
      canonicalizeInboundGeneralForumTopic(update);
      return origProcessUpdate(update, options);
    };
  }
  if (typeof internal.cacheMessage === "function") {
    const origCacheMessage = internal.cacheMessage.bind(adapter);
    internal.cacheMessage = (message) => {
      origCacheMessage(message);
      const cache = internal.messageCache;
      if (!(cache instanceof Map) || typeof message?.threadId !== "string") {
        return;
      }
      const list = cache.get(message.threadId);
      if (list) {
        if (list.length > TELEGRAM_MESSAGE_CACHE_MAX_PER_THREAD) {
          list.splice(0, list.length - TELEGRAM_MESSAGE_CACHE_MAX_PER_THREAD);
        }
        cache.delete(message.threadId);
        cache.set(message.threadId, list);
      }
      while (cache.size > TELEGRAM_MESSAGE_CACHE_MAX_THREADS) {
        const oldestKey = cache.keys().next().value;
        if (oldestKey === undefined) break;
        cache.delete(oldestKey);
      }
    };
  }
  if (typeof internal.processIncomingMediaGroup === "function") {
    const origProcessMediaGroup =
      internal.processIncomingMediaGroup.bind(adapter);
    internal.processIncomingMediaGroup = async (telegramMessage, threadId) => {
      const mediaGroupId = telegramMessage?.media_group_id;
      const state = internal.chat?.getState?.();
      const adapterName = internal.name ?? "telegram";
      const mediaGroupKey =
        mediaGroupId
          ? `${adapterName}:incoming-media-group:${threadId}:${mediaGroupId}`
          : null;
      const flushedKey = mediaGroupKey ? `${mediaGroupKey}:flushed` : null;
      if (state && flushedKey) {
        const alreadyFlushed = await state
          .get<boolean>(flushedKey)
          .catch(() => false);
        if (alreadyFlushed) return;
      }
      await origProcessMediaGroup(telegramMessage, threadId);
      if (state && mediaGroupKey && flushedKey) {
        const remaining = await state
          .get<unknown[]>(mediaGroupKey)
          .catch(() => null);
        if (!Array.isArray(remaining) || remaining.length === 0) {
          await state
            .set(flushedKey, true, TELEGRAM_MEDIA_GROUP_FLUSHED_TTL_MS)
            .catch(() => undefined);
        }
      }
    };
  }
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
        if (error && typeof error === "object") {
          if (typeof status === "number" && Number.isInteger(status)) {
            const target = error as {
              providerStatus?: number;
              details?: Record<string, unknown>;
            };
            target.providerStatus = status;
            target.details = {
              ...(target.details && typeof target.details === "object"
                ? target.details
                : {}),
              providerStatus: status,
            };
          }
          const migrateToChatId = data?.parameters?.migrate_to_chat_id;
          if (typeof migrateToChatId === "number") {
            (error as { migrateToChatId?: string }).migrateToChatId =
              String(migrateToChatId);
          }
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
