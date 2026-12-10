import { createHash } from "node:crypto";
import {
  Message,
  type AdapterPostableMessage,
  type Attachment,
  type LinkPreview,
  type ModalElement,
  type RawMessage,
} from "chat";
import { slackDeferredCallbackActive } from "./cloud-callback.js";
import { slackFormOpenContext } from "./cloud-forms.js";
import { SlackCloudReceiptError } from "./cloud-event.js";
import { SlackAdapter, type SlackEvent } from "@chat-adapter/slack";
import { slackSelectionMessage } from "./cards.js";
import {
  collectSlackForwardedOnlyFiles,
  extractSlackFileShareChannels,
  extractSlackForwardedMessages,
  formatSlackForwardedMessage,
  normalizeSlackFile,
  type SlackForwardedMessage,
  type SlackMessageFile,
} from "../../connectors/slack-forwarded-messages.js";

type SlackRecord = Record<string, unknown>;

function asRecord(value: unknown): SlackRecord | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as SlackRecord)
    : null;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export class PaperclipSlackAdapter extends SlackAdapter {
  private splitForwardedEvent(event: SlackEvent): {
    forwardedMessages: SlackForwardedMessage[];
    baseEvent: SlackEvent;
  } | null {
    const { forwardedMessages, nonForwardedRawAttachments } =
      extractSlackForwardedMessages(event);
    if (forwardedMessages.length === 0) return null;
    return {
      forwardedMessages,
      baseEvent: {
        ...event,
        attachments: nonForwardedRawAttachments as SlackEvent["attachments"],
      },
    };
  }

  private buildForwardedMessage(
    event: SlackEvent,
    parsed: Message<unknown>,
    forwardedMessages: SlackForwardedMessage[],
    renderedBodies: string[],
    forwardedAttachments: Attachment[],
  ): Message<unknown> {
    const blocks = forwardedMessages.map((forwarded, index) =>
      formatSlackForwardedMessage(forwarded, renderedBodies[index]),
    );
    const combinedText = [parsed.text.trimEnd(), ...blocks]
      .filter((part) => part.length > 0)
      .join("\n\n");
    const formatted = {
      ...parsed.formatted,
      children: [
        ...parsed.formatted.children,
        ...blocks.map((value) => ({
          type: "paragraph" as const,
          children: [{ type: "text" as const, value }],
        })),
      ],
    };
    return new Message({
      id: parsed.id,
      threadId: parsed.threadId,
      text: combinedText,
      formatted,
      raw: event,
      author: parsed.author,
      metadata: parsed.metadata,
      attachments: [...parsed.attachments, ...forwardedAttachments],
      links: this.extractLinks(event),
      isMention: parsed.isMention,
    });
  }

  private async resolveAuthorizedForwardedAttachments(
    event: SlackEvent,
    threadId: string,
    forwardedOnlyFiles: SlackMessageFile[],
  ): Promise<Attachment[]> {
    if (forwardedOnlyFiles.length === 0) return [];
    const destinationChannel =
      nonEmptyString(event.channel) ??
      nonEmptyString(this.decodeThreadId(threadId).channel);
    const isDestinationDm =
      (event as { channel_type?: unknown }).channel_type === "im" ||
      Boolean(destinationChannel?.startsWith("D"));
    const senderUserId = nonEmptyString(event.user);
    const teamId = nonEmptyString(event.team_id) ?? nonEmptyString(event.team);

    let senderUserPromise: Promise<SlackRecord | null> | null = null;
    const channelInfoCache = new Map<string, Promise<SlackRecord | null>>();
    const membershipCache = new Map<string, Promise<boolean>>();

    const loadSenderUser = (): Promise<SlackRecord | null> => {
      if (!senderUserId) return Promise.resolve(null);
      if (!senderUserPromise) {
        senderUserPromise = (async () => {
          try {
            const res = await this._client.users.info(
              await this.withToken({ user: senderUserId }),
            );
            const user = asRecord(res?.user);
            if (
              !user ||
              user.id !== senderUserId ||
              user.deleted === true ||
              user.is_bot === true ||
              (teamId && user.team_id && user.team_id !== teamId)
            ) {
              return null;
            }
            return user;
          } catch {
            return null;
          }
        })();
      }
      return senderUserPromise;
    };

    const loadChannelInfo = (channelId: string): Promise<SlackRecord | null> => {
      let pending = channelInfoCache.get(channelId);
      if (!pending) {
        pending = (async () => {
          try {
            const res = await this._client.conversations.info(
              await this.withToken({ channel: channelId }),
            );
            const channel = asRecord(res?.channel);
            if (
              !channel ||
              channel.id !== channelId ||
              (channel.is_member !== true && channel.is_im !== true)
            ) {
              return null;
            }
            return channel;
          } catch {
            return null;
          }
        })();
        channelInfoCache.set(channelId, pending);
      }
      return pending;
    };

    const senderInChannel = (channelId: string): Promise<boolean> => {
      if (!senderUserId) return Promise.resolve(false);
      let pending = membershipCache.get(channelId);
      if (!pending) {
        pending = (async () => {
          let cursor = "";
          const seen = new Set<string>();
          try {
            do {
              const page = await this._client.conversations.members(
                await this.withToken({
                  channel: channelId,
                  limit: 200,
                  ...(cursor ? { cursor } : {}),
                }),
              );
              if (
                Array.isArray(page?.members) &&
                page.members.includes(senderUserId)
              ) {
                return true;
              }
              const metadata = asRecord(page?.response_metadata);
              cursor = nonEmptyString(metadata?.next_cursor) ?? "";
              if (cursor && seen.has(cursor)) return false;
              seen.add(cursor);
              if (seen.size >= 100 && cursor) return false;
            } while (cursor);
            return false;
          } catch {
            return false;
          }
        })();
        membershipCache.set(channelId, pending);
      }
      return pending;
    };

    const canAccessShareChannels = async (
      destinations: string[],
    ): Promise<boolean> => {
      if (destinations.length === 0) return false;
      if (destinationChannel && destinations.includes(destinationChannel)) {
        return true;
      }
      const user = await loadSenderUser();
      if (!user) return false;
      for (const destChannelId of destinations) {
        const channel = await loadChannelInfo(destChannelId);
        if (!channel) continue;
        if (channel.is_im === true) {
          if (channel.user === senderUserId && isDestinationDm) {
            return true;
          }
          continue;
        }
        const isPrivate =
          channel.is_private === true || channel.is_mpim === true;
        if (
          isPrivate &&
          !isDestinationDm &&
          destChannelId !== destinationChannel
        ) {
          // Do not auto-ingest private-channel-only file bytes into another
          // non-DM channel unless Slack shared the file into that channel.
          continue;
        }
        if (
          isPrivate ||
          channel.is_ext_shared === true ||
          user.is_restricted === true ||
          user.is_ultra_restricted === true
        ) {
          if (await senderInChannel(destChannelId)) {
            return true;
          }
          continue;
        }
        return true;
      }
      return false;
    };

    const authorizedAttachments: Attachment[] = [];
    for (const candidate of forwardedOnlyFiles) {
      if (!candidate.id) continue;
      let rawVerified: SlackRecord | null = null;
      try {
        const res = await this._client.files.info(
          await this.withToken({ file: candidate.id }),
        );
        rawVerified = asRecord(res?.file);
      } catch {
        continue;
      }
      if (!rawVerified) continue;
      const verified = normalizeSlackFile(rawVerified);
      if (!verified || verified.id !== candidate.id) continue;
      const downloadUrl = verified.url_private ?? verified.url_private_download;
      if (!downloadUrl) continue;
      const destinations = extractSlackFileShareChannels(rawVerified);
      if (!(await canAccessShareChannels(destinations))) continue;
      authorizedAttachments.push(
        this.createAttachment(
          {
            id: verified.id,
            name: verified.name ?? verified.title,
            mimetype: verified.mimetype,
            size: verified.size,
            original_w: verified.original_w,
            original_h: verified.original_h,
            url_private: downloadUrl,
          },
          teamId,
        ),
      );
    }
    return authorizedAttachments;
  }

  protected override async parseSlackMessage(
    event: SlackEvent,
    threadId: string,
    options?: { skipSelfMention?: boolean },
  ): Promise<Message<unknown>> {
    const split = this.splitForwardedEvent(event);
    if (!split) {
      return super.parseSlackMessage(event, threadId, options);
    }
    const { forwardedMessages, baseEvent } = split;
    const parsed = await super.parseSlackMessage(baseEvent, threadId, options);
    const [renderedBodies, forwardedAttachments] = await Promise.all([
      Promise.all(
        forwardedMessages.map(async (forwarded) => {
          if (!forwarded.text) return "";
          const resolved = await this.resolveInlineMentions(
            forwarded.text,
            false,
          );
          return this.formatConverter.toPlainText(resolved);
        }),
      ),
      this.resolveAuthorizedForwardedAttachments(
        event,
        threadId,
        collectSlackForwardedOnlyFiles(event, forwardedMessages),
      ),
    ]);
    return this.buildForwardedMessage(
      event,
      parsed,
      forwardedMessages,
      renderedBodies,
      forwardedAttachments,
    );
  }

  protected override parseSlackMessageSync(
    event: SlackEvent,
    threadId: string,
  ): Message<unknown> {
    const split = this.splitForwardedEvent(event);
    if (!split) {
      return super.parseSlackMessageSync(event, threadId);
    }
    const { forwardedMessages, baseEvent } = split;
    const parsed = super.parseSlackMessageSync(baseEvent, threadId);
    const renderedBodies = forwardedMessages.map((forwarded) =>
      forwarded.text ? this.formatConverter.toPlainText(forwarded.text) : "",
    );
    // Sync parsing cannot verify nested attachment file shares with Slack's
    // files.info API, so do not attach unverified download closures here.
    return this.buildForwardedMessage(
      event,
      parsed,
      forwardedMessages,
      renderedBodies,
      [],
    );
  }

  override async openModal(
    triggerId: string,
    modal: ModalElement,
    contextId?: string,
  ): Promise<{ viewId: string }> {
    const current = slackFormOpenContext();
    if (!current) {
      if (slackDeferredCallbackActive())
        throw new SlackCloudReceiptError(
          "callback_trigger_owner_required",
          "attention",
        );
      return super.openModal(triggerId, modal, contextId);
    }
    const view = current.operation.view;
    if (
      !view ||
      current.operation.closed ||
      current.updateAttempted ||
      createHash("sha256").update(triggerId).digest("hex") !==
        current.operation.triggerDigest
    )
      throw new SlackCloudReceiptError(
        "form_provider_attempt_changed",
        "attention",
      );
    current.updateAttempted = true;
    const result = await super.updateModal(
      view.id,
      { ...modal, notifyOnClose: true },
      { hash: view.hash, externalId: view.externalId, contextId },
    );
    if (result.viewId !== view.id || !result.viewHash)
      throw new SlackCloudReceiptError(
        "form_update_receipt_invalid",
        "attention",
      );
    current.updatedView = { ...view, hash: result.viewHash };
    return { viewId: result.viewId };
  }

  override async postMessage(
    threadId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage> {
    const payload = slackSelectionMessage(message);
    if (!payload) return super.postMessage(threadId, message);
    const { channel, threadTs } = this.decodeThreadId(threadId);
    try {
      const result = await this._client.chat.postMessage(
        await this.withToken({
          channel,
          thread_ts: threadTs || undefined,
          ...payload,
          unfurl_links: false,
          unfurl_media: false,
        }),
      );
      if (!result.ts) throw new Error("Slack did not return a message receipt");
      return { id: result.ts, threadId, raw: result };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  override async editMessage(
    threadId: string,
    messageId: string,
    message: AdapterPostableMessage,
  ): Promise<RawMessage> {
    const payload = slackSelectionMessage(message);
    if (!payload) return super.editMessage(threadId, messageId, message);
    const { channel } = this.decodeThreadId(threadId);
    try {
      const result = await this._client.chat.update(
        await this.withToken({ channel, ts: messageId, ...payload }),
      );
      if (!result.ts) throw new Error("Slack did not return an edit receipt");
      return { id: result.ts, threadId, raw: result };
    } catch (error) {
      this.handleSlackError(error);
    }
  }

  // The SDK polls for an optional Slack unfurl for two seconds before it
  // delivers a message containing a URL. Paperclip accepts the message text,
  // links and files directly; preview metadata is not part of task admission.
  protected override async enrichLinks(
    links: LinkPreview[],
  ): Promise<LinkPreview[]> {
    return links;
  }
}
