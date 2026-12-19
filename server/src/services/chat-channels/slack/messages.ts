import type { Message, Thread } from "chat";
import type { EndpointRow } from "../runtime-types.js";
import type { ChatSdkMessageCallbackEvent } from "../../chat-sdk-runtime.js";
import { createHash } from "node:crypto";
import {
  extractSlackForwardedMessages,
  extractSlackForwardedOnlyFiles,
} from "../../connectors/slack-forwarded-messages.js";


export function slackLifecycleFilesDigest(raw: unknown): string {
  const files =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).files
      : undefined;
  // Match the pinned Slack adapter's content-change projection. Transport
  // locators/unfurls are not content identity and must never enter durable keys.
  const projection = Array.isArray(files)
    ? files.map((file) => {
        const row =
          file && typeof file === "object" && !Array.isArray(file)
            ? (file as Record<string, unknown>)
            : {};
        return [
          ...["id", "name", "mimetype"].map((key) =>
            typeof row[key] === "string" ? row[key] : null,
          ),
          ...["size", "original_w", "original_h"].map((key) =>
            typeof row[key] === "number" && Number.isFinite(row[key])
              ? row[key]
              : null,
          ),
        ];
      })
    : [];
  const forwardedFiles = extractSlackForwardedOnlyFiles(raw);
  for (const row of forwardedFiles) {
    projection.push([
      row.id ?? null,
      row.name ?? null,
      row.mimetype ?? null,
      row.size ?? null,
      row.original_w ?? null,
      row.original_h ?? null,
    ]);
  }
  return createHash("sha256").update(JSON.stringify(projection)).digest("hex");
}

export function slackMessageSentAt(raw: unknown, messageId: string): Date | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const ts = (raw as { ts?: unknown }).ts;
  if (
    ts !== messageId ||
    typeof ts !== "string" ||
    !/^[1-9][0-9]{0,12}\.[0-9]{6}$/.test(ts)
  )
    return null;
  const date = new Date(Number(ts) * 1_000);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function isSlackReceiptReactionAlreadyApplied(error: unknown): boolean {
  const pending: Array<{ depth: number; value: unknown }> = [
    { depth: 0, value: error },
  ];
  const seen = new Set<object>();
  while (pending.length > 0) {
    const current = pending.shift();
    if (
      !current ||
      current.depth > 4 ||
      !current.value ||
      typeof current.value !== "object" ||
      seen.has(current.value)
    ) {
      continue;
    }
    seen.add(current.value);
    const record = current.value as {
      cause?: unknown;
      code?: unknown;
      data?: { error?: unknown };
      original?: unknown;
      originalError?: unknown;
    };
    if (
      record.code === "already_reacted" ||
      record.data?.error === "already_reacted"
    ) {
      return true;
    }
    for (const value of [record.cause, record.original, record.originalError]) {
      pending.push({ depth: current.depth + 1, value });
    }
  }
  return false;
}

export function slackThreadChannelId(threadId: string): string | null {
  if (!threadId.startsWith("slack:")) return null;
  const channelAndThread = threadId.slice("slack:".length);
  const separator = channelAndThread.indexOf(":");
  const channelId =
    separator === -1 ? channelAndThread : channelAndThread.slice(0, separator);
  return channelId || null;
}

export function slackThreadRootMessageId(threadId: string): string | null {
  return /^slack:[^:]+:([^:]+)$/.exec(threadId)?.[1] ?? null;
}

export function slackOrphanFollowUp(threadId: string, messageId: string): boolean {
  const rootMessageId = slackThreadRootMessageId(threadId);
  return Boolean(rootMessageId) && rootMessageId !== messageId;
}

export function stripSlackTitleMentions(text: string): string {
  return text.replace(/<@[!&]?[A-Z0-9]+>/gi, "").trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function slackRawTextMentionsBot(
  endpoint: { botExternalId: string | null; botUsername: string | null },
  raw: Record<string, unknown>,
): boolean {
  if (raw.type === "app_mention") return true;
  const text = typeof raw.text === "string" ? raw.text : "";
  if (!text) return false;
  if (
    endpoint.botExternalId &&
    (text.includes(`<@${endpoint.botExternalId}>`) ||
      text.includes(`<@${endpoint.botExternalId}|`) ||
      new RegExp(
        `(?<!\\w)@${escapeRegExp(endpoint.botExternalId)}(?![\\w-])`,
        "i",
      ).test(text))
  ) {
    return true;
  }
  if (
    endpoint.botUsername &&
    new RegExp(
      `(?<!\\w)@${escapeRegExp(endpoint.botUsername)}(?![\\w-])`,
      "i",
    ).test(text)
  ) {
    return true;
  }
  return false;
}

export function slackMessageMentionedBot(
  endpoint: Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  trigger: ChatSdkMessageCallbackEvent["trigger"],
  message: Pick<Message, "isMention"> & { raw?: unknown },
): boolean {
  const raw =
    message.raw && typeof message.raw === "object" && !Array.isArray(message.raw)
      ? (message.raw as Record<string, unknown>)
      : null;
  if (
    raw &&
    raw.type === "message" &&
    extractSlackForwardedMessages(raw).forwardedMessages.length > 0 &&
    (endpoint.botExternalId || endpoint.botUsername)
  ) {
    return slackRawTextMentionsBot(
      {
        botExternalId: endpoint.botExternalId ?? null,
        botUsername: endpoint.botUsername ?? null,
      },
      raw,
    );
  }
  return trigger === "mention" || message.isMention === true;
}

export function slackMessageMeetsMentionRequirement(
  endpoint: Pick<EndpointRow, "requireAtMention"> &
    Partial<Pick<EndpointRow, "botExternalId" | "botUsername">>,
  thread: Pick<Thread, "id" | "isDM">,
  trigger: ChatSdkMessageCallbackEvent["trigger"],
  message: Pick<Message, "id" | "isMention"> & { raw?: unknown },
): boolean {
  if (
    !endpoint.requireAtMention ||
    thread.isDM ||
    (Boolean(message.id) && slackOrphanFollowUp(thread.id, message.id))
  ) {
    return true;
  }
  return slackMessageMentionedBot(endpoint, trigger, message);
}
