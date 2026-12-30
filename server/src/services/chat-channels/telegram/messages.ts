import type { Attachment } from "chat";
import { createHash } from "node:crypto";
import type { chatDeliveries } from "@paperclipai/db";
import type { ChatProvider } from "@paperclipai/shared";
import { normalizeTelegramRichMessage } from "../../chat-telegram-rich-intake.js";
import { MAX_INBOUND_TEXT, type LifecycleActor } from "../message-lifecycle.js";
import { isTelegramUnwrappedTaskMessage, telegramCommandForThisBot } from "./commands.js";


type TelegramLifecycleEvent = {
  actor: LifecycleActor;
  eventKind: "message_updated";
  messageId: string;
  providerEventId?: string;
  providerMessageSequence: number;
  providerSentAt: string;
  providerUpdateId: number | null;
  revision: string;
  text: string;
  threadId: string;
};

function telegramLifecycleActor(message: {
  from?: unknown;
  sender_chat?: unknown;
}): LifecycleActor | null {
  const candidate =
    message.from &&
    typeof message.from === "object" &&
    !Array.isArray(message.from)
      ? (message.from as Record<string, unknown>)
      : message.sender_chat &&
          typeof message.sender_chat === "object" &&
          !Array.isArray(message.sender_chat)
        ? (message.sender_chat as Record<string, unknown>)
        : null;
  if (!candidate) return null;
  const id = candidate.id;
  if (typeof id !== "string" && typeof id !== "number") return null;
  const handle =
    typeof candidate.username === "string" ? candidate.username : "";
  const displayName =
    [candidate.first_name, candidate.last_name]
      .filter(
        (value): value is string => typeof value === "string" && Boolean(value),
      )
      .join(" ") ||
    (typeof candidate.title === "string" ? candidate.title : "") ||
    handle ||
    String(id);
  return { externalId: String(id), displayName, handle };
}

export function telegramLifecycleEventFromPayload(
  payload: unknown,
): TelegramLifecycleEvent | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const update = payload as {
    edited_message?: unknown;
    update_id?: unknown;
  };
  const edited = update.edited_message;
  if (!edited || typeof edited !== "object" || Array.isArray(edited))
    return null;
  const message = edited as {
    caption?: unknown;
    chat?: { id?: unknown };
    edit_date?: unknown;
    from?: unknown;
    message_id?: unknown;
    message_thread_id?: unknown;
    sender_chat?: unknown;
    text?: unknown;
    rich_message?: unknown;
  };
  const chatId = message.chat?.id;
  const messageId = message.message_id;
  const editDate = message.edit_date;
  if (
    (typeof chatId !== "string" && typeof chatId !== "number") ||
    typeof messageId !== "number" ||
    !Number.isSafeInteger(messageId) ||
    messageId <= 0 ||
    typeof editDate !== "number" ||
    !Number.isSafeInteger(editDate) ||
    editDate <= 0
  )
    return null;
  const rawTopicId = message.message_thread_id;
  if (rawTopicId !== undefined && typeof rawTopicId !== "number") return null;
  const topicId = rawTopicId === 1 ? undefined : rawTopicId;
  const rich = normalizeTelegramRichMessage(message);
  const body =
    rich?.text ??
    (typeof message.text === "string"
      ? message.text
      : typeof message.caption === "string"
        ? message.caption
        : "");
  const chat = String(chatId);
  const providerUpdateId =
    typeof update.update_id === "number" &&
    Number.isSafeInteger(update.update_id) &&
    update.update_id >= 0
      ? update.update_id
      : null;
  const bodyHash = createHash("sha256").update(body).digest("hex");
  const actor = telegramLifecycleActor(message);
  if (!actor) return null;
  return {
    actor,
    eventKind: "message_updated",
    messageId: `${chat}:${messageId}`,
    ...(providerUpdateId === null
      ? {}
      : { providerEventId: `telegram:update:${providerUpdateId}` }),
    providerMessageSequence: messageId,
    providerSentAt: new Date(editDate * 1_000).toISOString(),
    providerUpdateId,
    // Bot API timestamps have one-second resolution. The update id is the
    // authoritative identity when present; retaining a content hash keeps the
    // fallback path from collapsing two distinct edits in that same second.
    revision: `${editDate}:${bodyHash}${rich ? `:${rich.mediaDigest}` : ""}`,
    text: `An external message was edited:\n\n${body.slice(0, MAX_INBOUND_TEXT)}`,
    threadId:
      topicId === undefined
        ? `telegram:${chat}`
        : `telegram:${chat}:${topicId}`,
  };
}

export function isTelegramEditedMessageRaw(raw: unknown): boolean {
  return (
    !!raw &&
    typeof raw === "object" &&
    !Array.isArray(raw) &&
    typeof (raw as { edit_date?: unknown }).edit_date === "number"
  );
}

export function isTelegramMigrationRaw(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const value = raw as {
    migrate_from_chat_id?: unknown;
    migrate_to_chat_id?: unknown;
  };
  return (
    value.migrate_from_chat_id !== undefined ||
    value.migrate_to_chat_id !== undefined
  );
}

export function telegramMessageSequence(raw: unknown): number | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as { message_id?: unknown }).message_id;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? value
    : null;
}

export function telegramMessageId(raw: unknown): string | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as {
    chat?: { id?: unknown };
    message_id?: unknown;
  };
  const messageId = value.message_id;
  const chatId = value.chat?.id;
  if (
    typeof messageId !== "number" ||
    !Number.isSafeInteger(messageId) ||
    messageId <= 0
  )
    return null;
  const normalizedChatId =
    typeof chatId === "number" && Number.isSafeInteger(chatId)
      ? String(chatId)
      : typeof chatId === "string" && /^-?\d+$/.test(chatId)
        ? chatId
        : null;
  return normalizedChatId ? `${normalizedChatId}:${messageId}` : null;
}

export function telegramZeroMessageId(value: unknown): boolean {
  // The pinned adapter qualifies native message IDs with the numeric chat ID.
  // Keep legacy synthetic/non-numeric IDs compatible; zero is specifically
  // the provider's non-ordinary message identity, never an admitted source.
  return typeof value === "string" && /^(?:-?\d+:)?0$/.test(value);
}

export function telegramDeliveryHasZeroMessageId(
  delivery: Pick<typeof chatDeliveries.$inferSelect, "normalizedEvent" | "providerEventId">,
  provider: ChatProvider,
): boolean {
  if (provider !== "telegram") return false;
  const normalized = delivery.normalizedEvent as {
    message?: {
      providerMessageId?: unknown;
      providerMessageSequence?: unknown;
    };
    conversation?: { externalThreadId?: unknown };
  };
  if (
    telegramZeroMessageId(normalized.message?.providerMessageId) ||
    normalized.message?.providerMessageSequence === 0
  )
    return true;
  const threadId = normalized.conversation?.externalThreadId;
  // Check the independently retained event key only inside its exact thread
  // namespace, not arbitrary IDs ending in ':0' from synthetic commands.
  return (
    typeof threadId === "string" &&
    delivery.providerEventId.startsWith(`${threadId}:`) &&
    telegramZeroMessageId(delivery.providerEventId.slice(threadId.length + 1))
  );
}

export function telegramMessageSentAt(raw: unknown): Date | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = (raw as { date?: unknown }).date;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    return null;
  const sentAt = new Date(value * 1_000);
  return Number.isFinite(sentAt.getTime()) ? sentAt : null;
}

export function telegramMessageMatchesThread(
  threadId: string,
  providerMessageId: string,
): boolean {
  const threadMatch = /^telegram:(-?\d+)(?::\d+)?$/.exec(threadId);
  const messageMatch = /^(-?\d+):\d+$/.exec(providerMessageId);
  if (!threadMatch || !messageMatch) return true;
  return threadMatch[1] === messageMatch[1];
}

export function telegramMarkdownAttachment(text: string): Attachment {
    const data = Buffer.from(text, "utf8");
    return {
      data,
      mimeType: "text/markdown; charset=utf-8",
      name: "paperclip-response.md",
      size: data.byteLength,
      type: "file",
    };
  }

const TELEGRAM_SERVICE_MESSAGE_FIELDS = [
  "pinned_message",
  "message_auto_delete_timer_changed",
  "chat_background_set",
  "forum_topic_created",
  "forum_topic_edited",
  "forum_topic_closed",
  "forum_topic_reopened",
  "general_forum_topic_hidden",
  "general_forum_topic_unhidden",
  "video_chat_started",
  "video_chat_ended",
  "video_chat_scheduled",
  "video_chat_participants_invited",
  "new_chat_members",
  "left_chat_member",
  "new_chat_title",
  "new_chat_photo",
  "delete_chat_photo",
  "group_chat_created",
  "supergroup_chat_created",
  "channel_chat_created",
] as const;

export function isTelegramServiceMessageRaw(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.text === "string" && record.text.trim().length > 0 ||
    typeof record.caption === "string" && record.caption.trim().length > 0
  ) {
    return false;
  }
  return TELEGRAM_SERVICE_MESSAGE_FIELDS.some(
    (field) => record[field] !== undefined,
  );
}

export function telegramIgnoresInboundMessage(message: { id: string; raw: unknown }): boolean {
  return telegramZeroMessageId(message.id) ||
    (message.raw !== null && typeof message.raw === "object" &&
      (message.raw as { message_id?: unknown }).message_id === 0) ||
    isTelegramEditedMessageRaw(message.raw) ||
    isTelegramMigrationRaw(message.raw) ||
    isTelegramServiceMessageRaw(message.raw);
}

type TelegramEntity = {
  type?: unknown;
  offset?: unknown;
  length?: unknown;
};

function telegramMentionEntities(raw: unknown): string[] | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as {
    text?: unknown;
    caption?: unknown;
    entities?: unknown;
    caption_entities?: unknown;
  };
  const pairs: Array<[string, TelegramEntity[]]> = [];
  if (typeof record.text === "string" && Array.isArray(record.entities)) {
    pairs.push([record.text, record.entities as TelegramEntity[]]);
  }
  if (typeof record.caption === "string" && Array.isArray(record.caption_entities)) {
    pairs.push([record.caption, record.caption_entities as TelegramEntity[]]);
  }
  if (pairs.length === 0) return null;
  const mentions: string[] = [];
  for (const [text, entities] of pairs) {
    for (const entity of entities) {
      if (
        entity?.type === "mention" &&
        typeof entity.offset === "number" &&
        typeof entity.length === "number" &&
        entity.offset >= 0 &&
        entity.length > 1
      ) {
        const slice = text.slice(entity.offset, entity.offset + entity.length);
        if (slice.startsWith("@")) {
          mentions.push(slice.slice(1).toLowerCase());
        }
      }
    }
  }
  return mentions.length > 0 ? mentions : null;
}

function isTelegramReplyToThisBot(
  raw: unknown,
  botExternalId: string | null | undefined,
  botUsername: string,
): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const reply = (raw as { reply_to_message?: unknown }).reply_to_message;
  if (!reply || typeof reply !== "object" || Array.isArray(reply)) return false;
  const from = (reply as { from?: unknown }).from;
  if (!from || typeof from !== "object" || Array.isArray(from)) return false;
  const sender = from as { id?: unknown; is_bot?: unknown; username?: unknown };
  if (sender.is_bot !== true) return false;
  if (botExternalId && sender.id !== undefined && String(sender.id) === botExternalId) {
    return true;
  }
  if (typeof sender.username === "string" && sender.username.replace(/^@/, "").toLowerCase() === botUsername) {
    return true;
  }
  return false;
}

/**
 * Determines whether a Telegram group message explicitly `@mentions` this bot.
 * Returns `true` when `@<botUsername>` (case-insensitive) is mentioned or the
 * message replies directly to this bot, `false` when another `@username` is
 * mentioned instead of this bot, and `null` when mention detection should defer
 * to the adapter's existing trigger/isMention classification.
 */
export function telegramMessageMentionedBot(
  endpoint: { botUsername?: string | null; botExternalId?: string | null },
  trigger: string,
  message: { text?: string; raw?: unknown },
): boolean | null {
  if (trigger === "direct_message") return null;
  const cleanBot = endpoint.botUsername?.replace(/^@/, "").trim().toLowerCase();
  if (!cleanBot) return null;
  if (isTelegramReplyToThisBot(message.raw, endpoint.botExternalId, cleanBot)) {
    return null;
  }
  const text = typeof message.text === "string" ? message.text : "";
  const trimmedText = text.trim();
  if (
    isTelegramUnwrappedTaskMessage({
      text,
      raw: message.raw,
      botUsername: endpoint.botUsername,
    }) ||
    (trimmedText.startsWith("/") &&
      telegramCommandForThisBot(trimmedText, endpoint.botUsername) !== null)
  ) {
    return null;
  }
  const entityMentions = telegramMentionEntities(message.raw);
  if (entityMentions) {
    return entityMentions.includes(cleanBot);
  }
  if (!text) return null;
  const matches = [...text.matchAll(/(?:^|[^a-zA-Z0-9_])@([a-zA-Z0-9_]+)(?=$|[^a-zA-Z0-9_])/g)]
    .map((m) => m[1]!.toLowerCase());
  if (matches.length === 0) return null;
  return matches.includes(cleanBot);
}
