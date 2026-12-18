import {
  Message,
  parseMarkdown,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type ChannelInfo,
  type ChatInstance,
  type EmojiValue,
  type FetchOptions,
  type FetchResult,
  type FormattedContent,
  type RawMessage,
  type ThreadInfo,
  type UserInfo,
} from "chat";
import {
  ZulipClient,
  normalizeZulipSiteUrl,
  type ZulipDisplayRecipientUser,
  type ZulipRawMessage,
} from "./client.js";

export type ZulipThread =
  | { kind: "stream"; streamId: number; topic: string }
  | { kind: "direct"; userIds: number[] };

// Zulip's default MAX_MESSAGE_LENGTH is 10,000 characters; 9,500 reserves a
// 500-character margin for formatting and prefixes so chunks avoid HTTP 400.
const MAX_ZULIP_MESSAGE_CHARS = 9_500;

export function encodeZulipThreadId(thread: ZulipThread): string {
  if (thread.kind === "stream") {
    if (!Number.isSafeInteger(thread.streamId) || thread.streamId <= 0) {
      throw new Error("Invalid Zulip stream ID");
    }
    const encodedTopic = Buffer.from(thread.topic, "utf8").toString("base64url");
    return `zulip:stream:${thread.streamId}:${encodedTopic}`;
  }
  const uniqueIds = Array.from(
    new Set(thread.userIds.filter((id) => Number.isSafeInteger(id) && id > 0)),
  ).sort((a, b) => a - b);
  if (uniqueIds.length === 0) {
    throw new Error("Zulip direct message requires at least one user ID");
  }
  return `zulip:dm:${uniqueIds.join(",")}`;
}

export function parseZulipThreadId(threadId: string): ZulipThread {
  const streamMatch = /^zulip:stream:([1-9][0-9]*):([a-zA-Z0-9_-]*)$/.exec(
    threadId,
  );
  if (streamMatch) {
    const streamId = Number(streamMatch[1]);
    const topic = Buffer.from(streamMatch[2], "base64url").toString("utf8");
    if (
      !Number.isSafeInteger(streamId) ||
      Buffer.from(topic, "utf8").toString("base64url") !== streamMatch[2]
    ) {
      throw new Error("Invalid Zulip stream thread ID");
    }
    return { kind: "stream", streamId, topic };
  }
  const dmMatch = /^zulip:dm:([1-9][0-9]*(?:,[1-9][0-9]*)*)$/.exec(threadId);
  if (dmMatch) {
    const userIds = dmMatch[1]
      .split(",")
      .map((part) => Number(part))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
    if (userIds.length > 0) {
      return {
        kind: "direct",
        userIds: Array.from(new Set(userIds)).sort((a, b) => a - b),
      };
    }
  }
  throw new Error("Invalid Zulip conversation identity");
}

export function zulipHashEncode(value: string): string {
  // Zulip web hash URLs decode every `.` as `%`, so literal periods must
  // be escaped to `.2E` before replacing `%` with `.`.
  return encodeURIComponent(value).replace(/\./g, "%2E").replace(/%/g, ".");
}

export function zulipConversationUrl(
  siteUrl: string,
  threadId: string,
  providerMessageId?: string | null,
): string | null {
  let baseUrl: string;
  try {
    baseUrl = normalizeZulipSiteUrl(siteUrl);
  } catch {
    return null;
  }
  let parsed: ZulipThread;
  try {
    parsed = parseZulipThreadId(threadId);
  } catch {
    return null;
  }
  const near =
    providerMessageId && /^[1-9][0-9]*$/.test(providerMessageId.trim())
      ? `/near/${providerMessageId.trim()}`
      : "";
  if (parsed.kind === "stream") {
    const topicSegment = zulipHashEncode(parsed.topic);
    return `${baseUrl}/#narrow/channel/${parsed.streamId}/topic/${topicSegment}${near}`;
  }
  return `${baseUrl}/#narrow/dm/${parsed.userIds.join(",")}-dm${near}`;
}

export function splitZulipText(
  text: string,
  maxChars = MAX_ZULIP_MESSAGE_CHARS,
): string[] {
  const normalized = text.trim();
  if (!normalized) return ["(empty)"];
  const chars = Array.from(normalized);
  if (chars.length <= maxChars) return [normalized];
  const chunks: string[] = [];
  while (chars.length > maxChars) {
    const slice = chars.slice(0, maxChars).join("");
    const breakIndex = slice.lastIndexOf("\n\n");
    const cut =
      breakIndex >= maxChars / 2
        ? Array.from(slice.slice(0, breakIndex + 2)).length
        : maxChars;
    chunks.push(chars.splice(0, cut).join("").trimEnd());
  }
  if (chars.length > 0) {
    chunks.push(chars.join("").trimStart());
  }
  return chunks.filter((chunk) => chunk.length > 0);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function postableText(postable: AdapterPostableMessage): string {
  if (typeof postable === "string") return postable;
  if ("markdown" in postable && typeof postable.markdown === "string") {
    return postable.markdown;
  }
  if ("raw" in postable && typeof postable.raw === "string") {
    return postable.raw;
  }
  if ("ast" in postable) {
    return stringifyMarkdown(postable.ast);
  }
  if ("fallbackText" in postable && typeof postable.fallbackText === "string") {
    return postable.fallbackText;
  }
  throw new Error("Zulip message payload must contain text or markdown");
}

function toZulipEmojiName(emoji: EmojiValue | string): string {
  const raw = (typeof emoji === "string" ? emoji : emoji.name)
    .trim()
    .replace(/^:+|:+$/g, "")
    .toLowerCase();
  if (!raw || raw === "thumbs_up" || raw === "thumbsup") return "+1";
  if (raw === "thumbs_down" || raw === "thumbsdown") return "-1";
  return raw;
}

export interface ZulipChatAdapterOptions {
  userName: string;
  botUserId: string;
  botFullName: string;
  client: ZulipClient;
}

export class ZulipChatAdapter implements Adapter<ZulipThread, ZulipRawMessage> {
  readonly name = "zulip";
  readonly userName: string;
  readonly botUserId: string;
  readonly botFullName: string;
  readonly client: ZulipClient;
  private chat?: ChatInstance;
  private readonly channelLabels = new Map<string, string>();
  private readonly threadLabels = new Map<string, string>();

  constructor(options: ZulipChatAdapterOptions) {
    this.userName = options.userName;
    this.botUserId = options.botUserId;
    this.botFullName = options.botFullName;
    this.client = options.client;
  }

  async initialize(chat: ChatInstance): Promise<void> {
    this.chat = chat;
  }

  async dispatchMessage(
    raw: ZulipRawMessage,
    flags: string[] = [],
  ): Promise<void> {
    if (!this.chat) {
      throw new Error("Zulip adapter is not initialized");
    }
    const parsed = this.parseMessageWithFlags(raw, flags);
    const waitTasks: Array<Promise<unknown>> = [];
    await this.chat.processMessage(this, parsed.threadId, parsed, {
      waitUntil: (task) => {
        waitTasks.push(task);
      },
    });
    if (waitTasks.length > 0) {
      await Promise.all(waitTasks);
    }
  }

  encodeThreadId(platformData: ZulipThread): string {
    return encodeZulipThreadId(platformData);
  }

  decodeThreadId(threadId: string): ZulipThread {
    return parseZulipThreadId(threadId);
  }

  channelIdFromThreadId(threadId: string): string {
    const parsed = this.decodeThreadId(threadId);
    if (parsed.kind === "stream") {
      return `zulip:stream:${parsed.streamId}`;
    }
    return `zulip:dm:${parsed.userIds.join(",")}`;
  }

  isDM(threadId: string): boolean {
    const parsed = this.decodeThreadId(threadId);
    // Zulip uses "private" messages for both 1:1 and multi-user group DMs.
    // Treat only single-recipient threads as 1:1 DMs so group DMs enforce
    // requireAtMention on new threads and honor allowGroupChats.
    return parsed.kind === "direct" && parsed.userIds.length === 1;
  }

  parseMessage(raw: ZulipRawMessage): Message<ZulipRawMessage> {
    return this.parseMessageWithFlags(raw, []);
  }

  parseMessageWithFlags(
    raw: ZulipRawMessage,
    flags: string[],
  ): Message<ZulipRawMessage> {
    const isMe = String(raw.sender_id) === this.botUserId;
    let threadId: string;
    if (raw.type === "stream") {
      if (
        typeof raw.stream_id !== "number" ||
        !Number.isSafeInteger(raw.stream_id)
      ) {
        throw new Error("Zulip stream message is missing stream_id");
      }
      const topic = raw.subject ?? "";
      threadId = this.encodeThreadId({
        kind: "stream",
        streamId: raw.stream_id,
        topic,
      });
      const streamName =
        typeof raw.display_recipient === "string"
          ? raw.display_recipient.trim()
          : "";
      const channelId = `zulip:stream:${raw.stream_id}`;
      if (streamName) {
        this.channelLabels.set(channelId, `#${streamName}`);
        this.threadLabels.set(
          threadId,
          topic ? `#${streamName} > ${topic}` : `#${streamName}`,
        );
      }
    } else {
      const recipients = Array.isArray(raw.display_recipient)
        ? (raw.display_recipient as ZulipDisplayRecipientUser[])
        : [];
      const selfId = Number(this.botUserId);
      const otherIds = recipients
        .map((r) => r.id)
        .filter(
          (id) =>
            typeof id === "number" &&
            Number.isSafeInteger(id) &&
            id > 0 &&
            id !== selfId,
        );
      const userIds = otherIds.length > 0 ? otherIds : [raw.sender_id];
      threadId = this.encodeThreadId({ kind: "direct", userIds });
      const dmLabel =
        raw.sender_full_name?.trim() ||
        raw.sender_email?.trim() ||
        `User ${raw.sender_id}`;
      this.channelLabels.set(threadId, dmLabel);
      this.threadLabels.set(threadId, dmLabel);
    }

    const content = raw.content ?? "";
    // Zulip sets flags=["mentioned"] on real mentions. Keep a strict fallback
    // for fixtures that omit flags: match only active @**Name** / @**Name|id**
    // syntax, never silent @_**Name** mentions or mid-word substrings.
    const mentionByName = this.botFullName
      ? new RegExp(
          `(?<![@A-Za-z0-9_])@\\*\\*${escapeRegExp(this.botFullName)}(?:\\|${escapeRegExp(this.botUserId)})?\\*\\*(?!\\*)`,
          "i",
        ).test(content)
      : false;
    const isMention = flags.includes("mentioned") || mentionByName;

    return new Message({
      id: String(raw.id),
      threadId,
      text: content,
      formatted: parseMarkdown(content),
      raw,
      attachments: [],
      isMention,
      author: {
        userId: String(raw.sender_id),
        userName: raw.sender_email,
        fullName: raw.sender_full_name || raw.sender_email,
        // Zulip message events omit sender_is_bot, while Zulip enforces "-bot@"
        // addresses for bot accounts. Derive isBot from self-ID or "-bot@" email
        // instead of hardcoding false so peer-bot messages are identified.
        isBot: isMe || /-bot@/i.test(raw.sender_email ?? ""),
        isMe,
      },
      metadata: {
        dateSent: new Date(raw.timestamp * 1_000),
        edited: false,
      },
    });
  }

  async startTyping(): Promise<void> {
    // Zulip bot replies arrive quickly via standard messages; typing indicators are omitted.
  }

  async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<ZulipRawMessage>> {
    const target = this.decodeThreadId(threadId);
    const chunks = splitZulipText(postableText(message));
    let lastId = "";
    for (const chunk of chunks) {
      const sent = await this.client.sendMessage(target, chunk);
      lastId = sent.id;
    }
    return {
      id: lastId,
      threadId,
      raw: {
        id: Number(lastId) || 0,
        type: target.kind === "stream" ? "stream" : "private",
        sender_id: Number(this.botUserId) || 0,
        sender_email: this.client.botEmail,
        sender_full_name: this.botFullName,
        timestamp: Math.floor(Date.now() / 1_000),
        content: chunks[chunks.length - 1] ?? "",
        ...(target.kind === "stream"
          ? {
              stream_id: target.streamId,
              subject: target.topic,
              display_recipient: String(target.streamId),
            }
          : { display_recipient: [] }),
      },
    };
  }

  async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage<ZulipRawMessage>> {
    const target = this.decodeThreadId(threadId);
    const numericId = Number(messageId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) {
      throw new Error("Invalid Zulip message ID for edit");
    }
    const chunks = splitZulipText(postableText(message));
    const [firstChunk, ...overflowChunks] = chunks;
    const editedContent = firstChunk ?? "(empty)";
    await this.client.editMessage(numericId, editedContent);
    let lastId = messageId;
    let lastContent = editedContent;
    for (const chunk of overflowChunks) {
      const sent = await this.client.sendMessage(target, chunk);
      lastId = sent.id;
      lastContent = chunk;
    }
    return {
      id: lastId,
      threadId,
      raw: {
        id: Number(lastId) || numericId,
        type: target.kind === "stream" ? "stream" : "private",
        sender_id: Number(this.botUserId) || 0,
        sender_email: this.client.botEmail,
        sender_full_name: this.botFullName,
        timestamp: Math.floor(Date.now() / 1_000),
        content: lastContent,
        ...(target.kind === "stream"
          ? {
              stream_id: target.streamId,
              subject: target.topic,
              display_recipient: String(target.streamId),
            }
          : { display_recipient: [] }),
      },
    };
  }

  async deleteMessage(): Promise<never> {
    throw new Error("Zulip message deletion is not supported");
  }

  async addReaction(
    _threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const numericId = Number(messageId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return;
    await this.client.addReaction(numericId, toZulipEmojiName(emoji));
  }

  async removeReaction(
    _threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const numericId = Number(messageId);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return;
    await this.client.removeReaction(numericId, toZulipEmojiName(emoji));
  }

  async fetchThread(id: string): Promise<ThreadInfo> {
    const parsed = this.decodeThreadId(id);
    const channelId = this.channelIdFromThreadId(id);
    return {
      id,
      channelId,
      channelName:
        this.threadLabels.get(id) ??
        this.channelLabels.get(channelId) ??
        channelId,
      isDM: parsed.kind === "direct",
      metadata:
        parsed.kind === "stream"
          ? { streamId: parsed.streamId, topic: parsed.topic }
          : { userIds: parsed.userIds },
    };
  }

  async fetchChannelInfo(channelId: string): Promise<ChannelInfo> {
    const isDM = channelId.startsWith("zulip:dm:");
    return {
      id: channelId,
      name: this.channelLabels.get(channelId) ?? channelId,
      isDM,
      metadata: {},
    };
  }

  async fetchMessages(
    _id: string,
    _options?: FetchOptions,
  ): Promise<FetchResult<ZulipRawMessage>> {
    return { messages: [], nextCursor: undefined };
  }

  async openDM(userId: string): Promise<string> {
    const numeric = Number(userId);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) {
      throw new Error("Invalid Zulip user ID");
    }
    return this.encodeThreadId({ kind: "direct", userIds: [numeric] });
  }

  async getUser(userId: string): Promise<UserInfo> {
    return {
      userId,
      fullName: userId,
      userName: userId,
      isBot: userId === this.botUserId,
    };
  }

  async handleWebhook(): Promise<Response> {
    return new Response("Zulip uses leased event-queue polling", {
      status: 405,
    });
  }

  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content);
  }
}
