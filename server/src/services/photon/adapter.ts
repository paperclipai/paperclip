import { createOwnedPhotonClient } from "./owned-client.js";
import { PhotonUsefulClient, type PhotonUsefulCloseReceipt } from "./useful-client.js";
import { PhotonRecoveryTransport } from "./recovery-transport.js";
import { createHash } from "node:crypto";
import {
  type GrpcAdvancedIMessage,
  type Message as PhotonMessage,
  type MessageReaction as PhotonMessageReaction,
  type SettableMessageReaction as PhotonSettableReaction,
  type Chat as PhotonChat,
} from "@photon-ai/advanced-imessage";
import {
  Message,
  parseMarkdown,
  stringifyMarkdown,
  type Adapter,
  type AdapterPostableMessage,
  type ChatInstance,
  type EmojiValue,
  type FileUpload,
  type FormattedContent,
  type FetchOptions,
  type ThreadInfo,
  type Attachment,
} from "chat";
import {
  PhotonLineAuthentication,
  PhotonError,
  photonFailure,
} from "./cloud.js";
import { PhotonState } from "./state.js";
import {
  downloadPhotonAttachment,
  type PhotonAttachmentLocator,
} from "./attachments.js";
import { MAX_BUFFERED_ATTACHMENT_BYTES } from "../../attachment-types.js";
import {
  extractPhotonLinkPreviewUrls,
  isStandalonePhotonRichLinkText,
} from "./rich-links.js";

export interface PhotonThread {
  lineId: string;
  chatGuid: string;
  isGroup: boolean;
}
interface SendRecord {
  schema: 1;
  digest: string;
  phase: "prepared" | "uploading" | "uploaded" | "sending" | "sent";
  attachmentGuid?: string;
  messageGuid?: string;
}
export function photonThreadId(value: PhotonThread): string {
  return `imessage-photon:${value.lineId}:${value.isGroup ? "g" : "d"}:${Buffer.from(value.chatGuid).toString("base64url")}`;
}
export function parsePhotonThreadId(value: string): PhotonThread {
  const match =
    /^imessage-photon:([a-zA-Z0-9-]{1,63}):(d|g):([a-zA-Z0-9_-]{1,1024})$/.exec(
      value,
    );
  if (!match) throw new Error("Invalid Photon conversation identity");
  const chatGuid = Buffer.from(match[3], "base64url").toString("utf8");
  if (!chatGuid || Buffer.from(chatGuid).toString("base64url") !== match[3])
    throw new Error("Invalid Photon chat identity");
  return { lineId: match[1], chatGuid, isGroup: match[2] === "g" };
}
/** Closed quote context survives durable admission without retaining SDK objects. */
export function photonReplyReference(
  raw: unknown,
): { guid: string; part?: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Partial<PhotonMessage>;
  const guid = value.replyTargetGuid ?? value.threadOriginatorGuid;
  if (typeof guid !== "string" || !guid || guid.length > 512) return null;
  return {
    guid,
    ...(typeof value.threadOriginatorPart === "string" &&
    value.threadOriginatorPart.length <= 64
      ? { part: value.threadOriginatorPart }
      : {}),
  };
}
export function splitPhotonText(text: string, maximum = 4000): string[] {
  const points = Array.from(text);
  const result: string[] = [];
  while (points.length > maximum) {
    const candidate = points.slice(0, maximum).join("");
    const paragraph = candidate.lastIndexOf("\n\n");
    const count =
      paragraph >= maximum / 2
        ? Array.from(candidate.slice(0, paragraph + 2)).length
        : maximum;
    result.push(points.splice(0, count).join(""));
  }
  if (points.length) result.push(points.join(""));
  return result;
}
export function formatPhotonPlainText(input: string): string {
  const normalized = input.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const out: string[] = [];
  let inCodeBlock = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) {
      out.push(line);
      continue;
    }
    const codeSpans: string[] = [];
    let next = line.replace(/`([^`\n]+)`/g, (_m, code: string) => {
      const token = `\uE000PHOTONCODE${codeSpans.length}\uE001`;
      codeSpans.push(code);
      return token;
    });
    next = next
      .replace(/^(\s*)#{1,6}\s+/, "$1")
      .replace(/^(\s*)>\s?/, "$1")
      .replace(/^(\s*)[-*]\s+/, "$1• ");
    next = next.replace(/!\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g, (_m, alt: string, url: string) => {
      const label = alt.trim();
      return label && label !== url ? `${label} (${url})` : url;
    });
    next = next.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_m, label: string, url: string) => {
      const clean = label.trim();
      return clean && clean !== url ? `${clean} (${url})` : url;
    });
    next = next.replace(/\*\*([^*\n]+)\*\*/g, "$1");
    next = next.replace(/(^|[\s([{"'])__([^_\n]+)__(?=$|[\s)\]}"'.,!?;:])/g, "$1$2");
    next = next.replace(/~~([^~\n]+)~~/g, "$1");
    next = next.replace(/(^|[\s([{"'])\*([^*\n]+)\*(?=$|[\s)\]}"'.,!?;:])/g, "$1$2");
    next = next.replace(/(^|[\s([{"'])_([^_\n]+)_(?=$|[\s)\]}"'.,!?;:])/g, "$1$2");
    if (codeSpans.length > 0) {
      next = next.replace(/\uE000PHOTONCODE(\d+)\uE001/g, (_m, idx: string) => codeSpans[Number(idx)] ?? "");
    }
    out.push(next);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

function rawTextOf(message: AdapterPostableMessage): { text: string; formatMarkdown: boolean } {
  if (typeof message === "string") return { text: message, formatMarkdown: true };
  if ("markdown" in message) return { text: message.markdown, formatMarkdown: true };
  if ("raw" in message) return { text: message.raw, formatMarkdown: false };
  if ("ast" in message) return { text: stringifyMarkdown(message.ast), formatMarkdown: true };
  if ("fallbackText" in message) return { text: message.fallbackText ?? "", formatMarkdown: true };
  throw new Error("Photon requires a reviewed text or poll publication");
}

export function toPhotonReaction(
  emoji: EmojiValue | string,
): PhotonSettableReaction {
  const raw = (typeof emoji === "string" ? emoji : emoji.name).trim();
  const normalized = raw.replace(/^:+|:+$/g, "").toLowerCase();
  switch (normalized) {
    case "eyes":
    case "👀":
      return { kind: "emoji", emoji: "👀" };
    case "thumbs_up":
    case "thumbsup":
    case "+1":
    case "like":
    case "👍":
      return { kind: "like" };
    case "thumbs_down":
    case "thumbsdown":
    case "-1":
    case "dislike":
    case "👎":
      return { kind: "dislike" };
    case "heart":
    case "love":
    case "❤️":
    case "❤":
      return { kind: "love" };
    case "laugh":
    case "laughing":
    case "joy":
    case "😂":
      return { kind: "laugh" };
    case "exclamation":
    case "emphasize":
    case "‼️":
    case "‼":
      return { kind: "emphasize" };
    case "question":
    case "❓":
      return { kind: "question" };
    case "white_check_mark":
    case "check":
    case "✅":
      return { kind: "emoji", emoji: "✅" };
    case "warning":
    case "⚠️":
      return { kind: "emoji", emoji: "⚠️" };
    case "x":
    case "❌":
      return { kind: "emoji", emoji: "❌" };
    case "hourglass":
    case "hourglass_flowing_sand":
    case "⏳":
      return { kind: "emoji", emoji: "⏳" };
    default:
      if (/[^\x00-\x7F]/.test(raw)) return { kind: "emoji", emoji: raw };
      return { kind: "like" };
  }
}

export function fromPhotonReaction(
  reaction: PhotonMessageReaction,
): { name: string; rawEmoji: string } | null {
  switch (reaction.kind) {
    case "love":
      return { name: "heart", rawEmoji: "❤️" };
    case "like":
      return { name: "thumbs_up", rawEmoji: "👍" };
    case "dislike":
      return { name: "thumbs_down", rawEmoji: "👎" };
    case "laugh":
      return { name: "laugh", rawEmoji: "😂" };
    case "emphasize":
      return { name: "exclamation", rawEmoji: "‼️" };
    case "question":
      return { name: "question", rawEmoji: "❓" };
    case "emoji": {
      const emoji = reaction.emoji?.trim();
      if (!emoji) return null;
      if (emoji === "👀") return { name: "eyes", rawEmoji: emoji };
      if (emoji === "✅") return { name: "white_check_mark", rawEmoji: emoji };
      if (emoji === "👍") return { name: "thumbs_up", rawEmoji: emoji };
      if (emoji === "👎") return { name: "thumbs_down", rawEmoji: emoji };
      if (emoji === "❤️" || emoji === "❤") return { name: "heart", rawEmoji: emoji };
      return { name: emoji, rawEmoji: emoji };
    }
    default:
      return null;
  }
}

export class PhotonChatAdapter implements Adapter<PhotonThread, PhotonMessage> {
  readonly name = "imessage-photon";
  readonly lockScope = "channel" as const;
  readonly botUserId: string;
  private localClient?: GrpcAdvancedIMessage;
  private usefulClient?: PhotonUsefulClient<GrpcAdvancedIMessage>;
  onUsefulClientDebt?: () => Promise<void>;
  async drainUsefulClient(afterClose?: PhotonUsefulCloseReceipt): Promise<void> {
    if (afterClose) await this.externalClientOwner().drain(afterClose);
    else await this.usefulClient?.drain();
  }
  hasUnrecordedUsefulClientDebt(): boolean { return this.usefulClient?.hasUnrecordedCleanupDebt() ?? false; }
  inspectPhysicalIdle(): "none" | "present" | "unknown" {
    if (this.disconnectRunning) return "unknown";
    if (this.localClient || this.recovery || this.typing.size) return "present";
    // A missing lazy owner is not evidence that the initial client was joined.
    return this.usefulClient?.inspectIdle() ?? "unknown";
  }
  private makeClient(): GrpcAdvancedIMessage {
    return createOwnedPhotonClient({ address: this.authentication.address, token: () => this.authentication.token(), tls: true,
      retry: false, autoIdempotency: false, timeout: 25_000,
      channelOptions: { "grpc.max_receive_message_length": MAX_BUFFERED_ATTACHMENT_BYTES + 1024 * 1024 } });
  }
  get client(): GrpcAdvancedIMessage {
    if (this.usefulClient) throw new Error("External Photon unary calls require their useful-operation owner");
    if (!this.localClient) throw new Error("Photon local client is closed");
    return this.localClient;
  }
  private externalClientOwner(): PhotonUsefulClient<GrpcAdvancedIMessage> {
    if (!this.usefulClient) {
      if (!this.localClient) throw new Error("Photon useful cleanup has no original client owner");
      this.usefulClient = new PhotonUsefulClient(() => this.makeClient(), this.localClient, async () => { if (!this.onUsefulClientDebt) throw new Error("Photon physical debt owner is unavailable"); await this.onUsefulClientDebt(); });
      this.localClient = undefined;
    }
    return this.usefulClient;
  }
  async useExternalIntake(): Promise<void> {
    await this.externalClientOwner().drain();
  }
  withClient<T>(action: (client: GrpcAdvancedIMessage) => Promise<T>): Promise<T> {
    return this.usefulClient ? this.usefulClient.run(action) : action(this.client);
  }
  private closed = false;
  private recovery?: PhotonRecoveryTransport;
  private readonly typing = new Map<string, ReturnType<typeof setTimeout>>();
  typingGuard?: (activeThreadId?: string) => Promise<void>;
  recoveryStream(sequence?: number) {
    this.recovery ??= new PhotonRecoveryTransport(this.authentication);
    return this.recovery.catchUp(sequence);
  }
  constructor(
    readonly userName: string,
    readonly authentication: PhotonLineAuthentication,
    readonly state: PhotonState,
    client?: GrpcAdvancedIMessage,
  ) {
    this.botUserId = authentication.identity.phoneNumber;
    this.localClient = client ?? this.makeClient();
  }
  async initialize(_chat: ChatInstance): Promise<void> {
    await this.authentication.token();
  }
  private disconnectAttempt?: Promise<void>;
  private disconnectRunning = false;
  /** Observe exactly the normal Chat SDK's last disconnect invocation. This
   * does not start another close or convert missing ownership into success. */
  async joinDisconnectAttempt(): Promise<void> {
    if (!this.disconnectAttempt) throw new Error("Photon normal adapter disconnect was not attempted");
    await this.disconnectAttempt;
  }
  async disconnect(): Promise<void> {
    if (this.disconnectRunning) return await this.disconnectAttempt;
    const attempt = this.disconnectResources();
    this.disconnectAttempt = attempt;
    this.disconnectRunning = true;
    try { await attempt; }
    finally { if (this.disconnectAttempt === attempt) this.disconnectRunning = false; }
  }
  private async disconnectResources(): Promise<void> {
    this.closed = true;
    for (const timer of this.typing.values()) clearTimeout(timer);
    this.typing.clear();
    this.authentication.retire();
    const localClient = this.localClient;
    const closed = await Promise.allSettled([
      ...(this.recovery ? [this.recovery.close()] : []),
      ...(this.usefulClient ? [this.usefulClient.close()] : localClient ? [localClient.close().then(() => { if (this.localClient === localClient) this.localClient = undefined; })] : []),
    ]);
    const errors = closed.flatMap(result => result.status === "rejected" ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, "Photon receiver and useful sender shutdown remain incomplete");
  }
  encodeThreadId(value: PhotonThread): string {
    if (value.isGroup && this.authentication.identity.allocation === "shared")
      throw new PhotonError("rejected", "Photon shared channels support direct messages only");
    if (value.lineId !== this.authentication.identity.lineId)
      throw new Error("Wrong Photon line");
    return photonThreadId(value);
  }
  decodeThreadId(id: string): PhotonThread {
    const value = parsePhotonThreadId(id);
    if (value.isGroup && this.authentication.identity.allocation === "shared")
      throw new PhotonError("rejected", "Photon shared channels support direct messages only");
    if (value.lineId !== this.authentication.identity.lineId)
      throw new Error("Wrong Photon line");
    return value;
  }
  channelIdFromThreadId(id: string): string {
    this.decodeThreadId(id);
    return id;
  }
  isDM(id: string): boolean {
    return !this.decodeThreadId(id).isGroup;
  }
  async chatInfo(id: string): Promise<PhotonChat> {
    if (this.closed) throw new Error("Photon runtime retired");
    const identity = this.decodeThreadId(id);
    const chat = await this.withClient(client => client.chats
      .get(identity.chatGuid)
      .catch((error) => {
        throw photonFailure(error);
      }));
    if (
      chat.guid !== identity.chatGuid ||
      chat.isGroup !== identity.isGroup ||
      chat.service !== "iMessage"
    )
      throw new Error("Photon conversation identity changed");
    return chat;
  }
  async fetchThread(id: string): Promise<ThreadInfo> {
    const chat = await this.chatInfo(id);
    return {
      id,
      channelId: id,
      channelName:
        chat.displayName || chat.participants.map((p) => p.address).join(", "),
      isDM: !chat.isGroup,
      metadata: {
        participants: chat.participants.map((p) => ({
          address: p.address,
          service: p.service,
        })),
        isArchived: chat.isArchived,
      },
    };
  }
  async fetchChannelInfo(id: string) {
    const info = await this.fetchThread(id);
    return {
      id,
      name: info.channelName,
      isDM: info.isDM,
      metadata: info.metadata,
    };
  }
  parseMessage(raw: PhotonMessage): Message<PhotonMessage> {
    if (raw.chatGuids.length !== 1)
      throw new Error(
        "Photon message must have one authenticated conversation",
      );
    // The receiver supplies the authoritative chat shape; fetch paths set it too.
    const isGroup = (raw as PhotonMessage & { paperclipIsGroup?: boolean })
      .paperclipIsGroup;
    if (typeof isGroup !== "boolean")
      throw new Error("Photon message is missing its authenticated chat shape");
    const chatGuid = raw.chatGuids[0];
    const threadId = this.encodeThreadId({
      lineId: this.authentication.identity.lineId,
      chatGuid,
      isGroup,
    });
    const address = raw.sender?.address ?? (raw.isFromMe ? this.botUserId : "");
    const service = raw.sender?.service;
    const authorId = raw.isFromMe ? this.botUserId : `${service}:${address}`;
    const attachments: Attachment[] = raw.content.attachments
      .filter((a) => !a.isHidden && !a.isSticker)
      .map((a) => {
        const locator: PhotonAttachmentLocator = {
          kind: "photon_attachment",
          lineId: this.authentication.identity.lineId,
          chatGuid,
          messageGuid: raw.guid,
          attachmentGuid: a.guid,
        };
        return {
          type: a.mimeType.startsWith("image/")
            ? "image"
            : a.mimeType.startsWith("audio/")
              ? "audio"
              : a.mimeType.startsWith("video/")
                ? "video"
                : "file",
          name: a.fileName,
          mimeType: a.mimeType,
          size: a.totalBytes,
          fetchMetadata: {
            kind: locator.kind,
            lineId: locator.lineId,
            chatGuid: locator.chatGuid,
            messageGuid: locator.messageGuid,
            attachmentGuid: locator.attachmentGuid,
          },
          fetchData: () =>
            this.withClient(client => downloadPhotonAttachment(
              client,
              this.authentication.identity.lineId,
              locator,
              this.authentication.identity.allocation,
            )),
        };
      });
    const rawText = raw.content.text ?? "";
    const text = rawText.includes("\uFFFC")
      ? rawText.replace(/\uFFFC/g, "").trim()
      : rawText;
    return new Message({
      id: raw.guid,
      threadId,
      text,
      formatted: parseMarkdown(text),
      raw,
      attachments,
      author: {
        userId: authorId,
        userName: address,
        fullName: address,
        isBot: false,
        isMe: raw.isFromMe,
        isSystem:
          raw.isSystemMessage ||
          raw.isServiceMessage ||
          !address ||
          (service !== "iMessage" && !raw.isFromMe),
      },
      metadata: {
        dateSent: new Date(raw.dateCreated),
        edited: !!raw.dateEdited,
        editedAt: raw.dateEdited ? new Date(raw.dateEdited) : undefined,
      },
    });
  }
  normalize(raw: PhotonMessage, chat: PhotonChat): Message<PhotonMessage> {
    if (!raw.chatGuids.includes(chat.guid))
      throw new Error("Photon message belongs to another chat");
    return this.parseMessage({
      ...raw,
      chatGuids: [chat.guid],
      paperclipIsGroup: chat.isGroup,
    } as PhotonMessage);
  }
  async fetchMessage(id: string, messageId: string) {
    const chat = await this.chatInfo(id);
    return this.normalize(
      await this.withClient(client => client.messages.get(messageId).catch((error) => {
        throw photonFailure(error);
      })),
      chat,
    );
  }
  async fetchMessages(id: string, options?: FetchOptions) {
    const chat = await this.chatInfo(id);
    const page = await this.withClient(client => client.messages
      .listInChat(chat.guid, {
        pageSize: Math.min(options?.limit ?? 50, 100),
        pageToken: options?.cursor,
      })
      .catch((error) => {
        throw photonFailure(error);
      }));
    return {
      messages: page.messages
        .map((message) => this.normalize(message, chat))
        .sort(
          (a, b) =>
            a.metadata.dateSent.getTime() - b.metadata.dateSent.getTime(),
        ),
      nextCursor: page.nextPageToken,
    };
  }
  async getUser(userId: string) {
    return {
      userId,
      fullName: userId.replace(/^iMessage:/, ""),
      userName: userId.replace(/^iMessage:/, ""),
      isBot: false,
    };
  }
  async handleWebhook(): Promise<Response> {
    return new Response("Photon uses authenticated streams", { status: 405 });
  }
  renderFormatted(content: FormattedContent): string {
    return stringifyMarkdown(content);
  }
  async startTyping(id: string): Promise<void> {
    await this.refreshTyping(id, false);
  }
  private async refreshTyping(id: string, refresh: boolean): Promise<void> {
    if (this.closed) return;
    if (this.typing.has(id)) clearTimeout(this.typing.get(id));
    await this.typingGuard?.(refresh ? id : undefined);
    await this.withClient(client => client.chats
      .setTyping(this.decodeThreadId(id).chatGuid, true)
      .catch((error) => {
        throw photonFailure(error);
      }));
    if (this.closed) return;
    // Refresh while work is running; final/prompt publication or runtime
    // retirement clears this timer. Every refresh checks endpoint ownership.
    const timer = setTimeout(() => {
      this.typing.delete(id);
      void this.refreshTyping(id, true).catch(() => {});
    }, 8_000);
    timer.unref();
    this.typing.set(id, timer);
  }
  async endTyping(id: string): Promise<void> {
    if (this.typing.has(id)) clearTimeout(this.typing.get(id));
    this.typing.delete(id);
    if (!this.closed)
      await this.withClient(client => client.chats
        .setTyping(this.decodeThreadId(id).chatGuid, false)
        .catch(() => {}));
  }
  async postMessage(
    _id: string,
    _message: AdapterPostableMessage,
  ): Promise<never> {
    throw new Error(
      "Photon sends require an immutable Paperclip publication identity",
    );
  }
  async editMessage(
    _id: string,
    _messageId: string,
    _message: AdapterPostableMessage,
  ): Promise<never> {
    throw new Error(
      "Photon edits require an immutable Paperclip publication identity",
    );
  }
  async deleteMessage(): Promise<never> {
    throw new Error("Photon message deletion is not supported");
  }
  async addReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const { chatGuid } = this.decodeThreadId(threadId);
    const reaction = toPhotonReaction(emoji);
    await this.withClient((client) =>
      client.messages.setReaction(chatGuid, messageId, reaction, true),
    );
  }
  async removeReaction(
    threadId: string,
    messageId: string,
    emoji: EmojiValue | string,
  ): Promise<void> {
    const { chatGuid } = this.decodeThreadId(threadId);
    const reaction = toPhotonReaction(emoji);
    await this.withClient((client) =>
      client.messages.setReaction(chatGuid, messageId, reaction, false),
    );
  }

  async publish(
    id: string,
    publicationId: string,
    message: AdapterPostableMessage,
    options: {
      replyTo?: string;
      replaceMessageId?: string;
      retryUnknown?: boolean;
      resolvePreviewUrl?: (url: string) => Promise<string>;
      assertCurrent(): Promise<void>;
    },
  ): Promise<{ id: string; messageIds: string[] }> {
    const chat = await this.chatInfo(id);
    if (chat.isArchived) throw new Error("Photon conversation is unavailable");
    const extracted = rawTextOf(message);
    const renderedKey = `rendered-text:${publicationId}`;
    let text = extracted.text;
    if (extracted.formatMarkdown) {
      const sourceDigest = createHash("sha256")
        .update(extracted.text)
        .digest("hex");
      const existingRendered = await this.state.read<{
        schema: 1;
        sourceDigest: string;
        text: string;
      }>(renderedKey);
      if (existingRendered) {
        if (existingRendered.sourceDigest !== sourceDigest) {
          throw new Error("Photon publication payload changed after preparation");
        }
        text = existingRendered.text;
      } else {
        const formatted = formatPhotonPlainText(extracted.text);
        let chosen = formatted;
        if (formatted !== extracted.text) {
          const existingFirstPart = await this.state.read<SendRecord>(
            `send:${publicationId}:text-0`,
          );
          if (existingFirstPart) {
            const rawFirstPart = splitPhotonText(extracted.text)[0];
            const rawDigest = createHash("sha256")
              .update(
                JSON.stringify({
                  chatGuid: chat.guid,
                  text: rawFirstPart,
                  replyTo: options.replyTo,
                  replaceMessageId: options.replaceMessageId,
                }),
              )
              .digest("hex");
            if (existingFirstPart.digest === rawDigest) {
              chosen = extracted.text;
            }
          }
        }
        const pinned = await this.state.update<{
          schema: 1;
          sourceDigest: string;
          text: string;
        }>(renderedKey, (current) => {
          if (current) {
            if (current.sourceDigest !== sourceDigest) {
              throw new Error(
                "Photon publication payload changed after preparation",
              );
            }
            return current;
          }
          return { schema: 1, sourceDigest, text: chosen };
        });
        text = pinned.text;
      }
    }
    const files =
      typeof message !== "string" && "files" in message
        ? (message.files ?? [])
        : [];
    const parts = splitPhotonText(text);
    if (options.replaceMessageId && (parts.length !== 1 || files.length))
      throw new Error("Photon cannot edit a multipart publication");
    const singleStandaloneLink =
      !options.replaceMessageId &&
      parts.length === 1 &&
      isStandalonePhotonRichLinkText(parts[0]!);
    const previewUrls = options.replaceMessageId
      ? []
      : extractPhotonLinkPreviewUrls(text);
    const urlsToResolve = singleStandaloneLink
      ? [parts[0]!]
      : previewUrls;
    let resolvedPreviewMap: Record<string, string> = {};
    if (options.resolvePreviewUrl && urlsToResolve.length > 0) {
      const previewSourceDigest = createHash("sha256")
        .update(JSON.stringify(urlsToResolve))
        .digest("hex");
      const previewLinksKey = `rendered-preview-links:${publicationId}`;
      const existingLinks = await this.state.read<{
        schema: 1;
        sourceDigest: string;
        urls: Record<string, string>;
      }>(previewLinksKey);
      if (existingLinks) {
        if (existingLinks.sourceDigest !== previewSourceDigest) {
          throw new Error("Photon publication payload changed after preparation");
        }
        resolvedPreviewMap = existingLinks.urls;
      } else {
        const hasLegacySendRecord = Boolean(
          await this.state.read<SendRecord>(
            singleStandaloneLink
              ? `send:${publicationId}:text-0`
              : `send:${publicationId}:link-0`,
          ),
        );
        const resolved: Record<string, string> = {};
        if (!hasLegacySendRecord) {
          for (const candidate of urlsToResolve) {
            try {
              const substituted = await options.resolvePreviewUrl(candidate);
              if (substituted && substituted !== candidate) {
                resolved[candidate] = substituted;
              }
            } catch {
            }
          }
        }
        const pinnedLinks = await this.state.update<{
          schema: 1;
          sourceDigest: string;
          urls: Record<string, string>;
        }>(previewLinksKey, (current) => {
          if (current) {
            if (current.sourceDigest !== previewSourceDigest) {
              throw new Error(
                "Photon publication payload changed after preparation",
              );
            }
            return current;
          }
          return {
            schema: 1,
            sourceDigest: previewSourceDigest,
            urls: resolved,
          };
        });
        resolvedPreviewMap = pinnedLinks.urls;
      }
    }
    let lastId: string | undefined;
    const messageIds: string[] = [];
    for (let index = 0; index < parts.length; index++) {
      const partText =
        singleStandaloneLink && index === 0
          ? (resolvedPreviewMap[parts[0]!] ?? parts[0]!)
          : parts[index]!;
      lastId = await this.sendPart(
        publicationId,
        `text-${index}`,
        {
          chatGuid: chat.guid,
          text: partText,
          replyTo: options.replyTo,
          replaceMessageId: options.replaceMessageId,
        },
        undefined,
        singleStandaloneLink
          ? { ...options, enableLinkPreview: true }
          : options,
      );
      messageIds.push(lastId);
    }
    for (let index = 0; index < previewUrls.length; index++) {
      const previewUrl = resolvedPreviewMap[previewUrls[index]!] ?? previewUrls[index]!;
      lastId = await this.sendPart(
        publicationId,
        `link-${index}`,
        {
          chatGuid: chat.guid,
          text: previewUrl,
          replyTo: options.replyTo,
        },
        undefined,
        { ...options, enableLinkPreview: true },
      );
      messageIds.push(lastId);
    }
    for (let index = 0; index < files.length; index++) {
      const file = files[index];
      const bytes =
        file.data instanceof Blob
          ? Buffer.from(await file.data.arrayBuffer())
          : Buffer.from(file.data as ArrayBuffer);
      if (bytes.length > MAX_BUFFERED_ATTACHMENT_BYTES)
        throw new Error("Attachment exceeds the configured size limit");
      lastId = await this.sendPart(
        publicationId,
        `file-${index}`,
        {
          chatGuid: chat.guid,
          filename: file.filename,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          replyTo: options.replyTo,
        },
        { ...file, data: bytes },
        options,
      );
      messageIds.push(lastId);
    }
    if (!lastId) throw new Error("Photon publication is empty");
    await this.endTyping(id);
    return { id: lastId, messageIds };
  }
  private async sendPart(
    publicationId: string,
    part: string,
    payload: {
      chatGuid: string;
      text?: string;
      filename?: string;
      sha256?: string;
      replyTo?: string;
      replaceMessageId?: string;
    },
    file: FileUpload | undefined,
    options: {
      retryUnknown?: boolean;
      enableLinkPreview?: boolean;
      assertCurrent(): Promise<void>;
    },
  ): Promise<string> {
    const key = `send:${publicationId}:${part}`;
    const digest = createHash("sha256")
      .update(JSON.stringify(payload))
      .digest("hex");
    let record = await this.state.update<SendRecord>(key, (current) => {
      if (current && current.digest !== digest)
        throw new Error("Photon publication payload changed after preparation");
      return current ?? { schema: 1, digest, phase: "prepared" };
    });
    if (record.phase === "sent" && record.messageGuid)
      return record.messageGuid;
    if (
      (record.phase === "sending" || record.phase === "uploading") &&
      !options.retryUnknown
    )
      throw new PhotonError(
        "delivery_unknown",
        "Photon delivery is unknown; resolve this publication before retrying",
      );
    const save = async (patch: Partial<SendRecord>) => {
      record = await this.state.update<SendRecord>(key, (current) => {
        if (!current || current.digest !== digest)
          throw new Error("Photon send identity changed");
        return { ...current, ...patch };
      });
    };
    if (file && !record.attachmentGuid) {
      await options.assertCurrent();
      await save({ phase: "uploading" });
      try {
        const uploaded = await this.withClient(client => client.attachments.upload({
          fileName: file.filename,
          data: file.data as Buffer,
        }));
        if (!uploaded.attachment.guid)
          throw new PhotonError(
            "delivery_unknown",
            "Photon upload receipt is missing",
          );
        await save({
          phase: "uploaded",
          attachmentGuid: uploaded.attachment.guid,
        });
      } catch (error) {
        const failure = photonFailure(error, true);
        if (failure.code !== "delivery_unknown")
          await save({ phase: "prepared" });
        throw failure;
      }
    }
    await options.assertCurrent();
    const replaceMessageId = payload.replaceMessageId;
    if (replaceMessageId) {
      const original = await this.withClient(client => client.messages.get(replaceMessageId));
      if (
        !original.isFromMe ||
        !original.chatGuids.includes(payload.chatGuid) ||
        Date.now() - new Date(original.dateCreated).getTime() >= 15 * 60_000
      )
        throw new PhotonError(
          "rejected",
          "The iMessage edit window expired; stage a correction as a new publication",
        );
    }
    await save({ phase: "sending" });
    const clientMessageId = createHash("sha256")
      .update(`${this.state.scope.endpointId}:${publicationId}:${part}`)
      .digest("hex");
    const attachmentGuid = record.attachmentGuid;
    try {
      const result = attachmentGuid
        ? await this.withClient(client => client.messages.sendAttachment(
            payload.chatGuid,
            attachmentGuid,
            { clientMessageId, replyTo: payload.replyTo },
          ))
        : replaceMessageId
          ? await this.withClient(client => client.messages.edit(
              payload.chatGuid,
              replaceMessageId,
              payload.text!,
              { clientMessageId },
            ))
          : await this.withClient(client => client.messages.sendText(
              payload.chatGuid,
              payload.text!,
              {
                clientMessageId,
                replyTo: payload.replyTo,
                ...(options.enableLinkPreview ? { enableLinkPreview: true } : {}),
              },
            ));
      if (!result.guid || !result.chatGuids.includes(payload.chatGuid))
        throw new Error("Photon returned an invalid send receipt");
      await save({ phase: "sent", messageGuid: result.guid });
      return result.guid;
    } catch (error) {
      const failure = photonFailure(error, true);
      if (failure.code !== "delivery_unknown")
        await save({ phase: record.attachmentGuid ? "uploaded" : "prepared" });
      throw failure;
    }
  }
}
