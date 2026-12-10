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
  extractSlackForwardedMessages,
  formatSlackForwardedMessage,
  formatSlackForwardedOmissionNotice,
  type SlackForwardedMessage,
} from "../../connectors/slack-forwarded-messages.js";

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function forwardedAttachmentType(mimetype?: string): Attachment["type"] {
  if (!mimetype) return "file";
  if (mimetype.startsWith("image/")) return "image";
  if (mimetype.startsWith("video/")) return "video";
  if (mimetype.startsWith("audio/")) return "audio";
  return "file";
}

export function slackCleanupNotFound(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "data" in error &&
    (error as { data?: { error?: unknown } }).data?.error === "message_not_found"
  );
}

/** Prove a top-level placeholder has no thread replies before deleting it.
 * Incomplete or ambiguous metadata retains the message rather than risking a
 * deleted-root tombstone over a user reply. */
export function slackRootReplyProof(
  response: unknown,
  targetTs: string,
): "no_replies" | "retained" {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return "retained";
  }
  const data = response as {
    ok?: unknown;
    messages?: unknown;
    has_more?: unknown;
    response_metadata?: { next_cursor?: unknown };
  };
  if (
    data.response_metadata !== undefined &&
    (!data.response_metadata ||
      typeof data.response_metadata !== "object" ||
      Array.isArray(data.response_metadata))
  ) {
    return "retained";
  }
  if (
    data.ok !== true ||
    data.has_more !== false ||
    !Array.isArray(data.messages) ||
    data.messages.length !== 1 ||
    (data.response_metadata?.next_cursor !== undefined &&
      data.response_metadata.next_cursor !== "")
  ) {
    return "retained";
  }
  const root = data.messages[0];
  if (
    !root ||
    typeof root !== "object" ||
    Array.isArray(root) ||
    root.ts !== targetTs ||
    (root.reply_count !== undefined && root.reply_count !== 0) ||
    (root.latest_reply !== undefined &&
      root.latest_reply !== null &&
      root.latest_reply !== "") ||
    (root.replies !== undefined &&
      (!Array.isArray(root.replies) || root.replies.length !== 0)) ||
    (root.thread_ts !== undefined && root.thread_ts !== targetTs)
  ) {
    return "retained";
  }
  return "no_replies";
}

export class PaperclipSlackAdapter extends SlackAdapter {
  private splitForwardedEvent(event: SlackEvent): {
    forwardedMessages: SlackForwardedMessage[];
    omittedForwardedMessages: number;
    baseEvent: SlackEvent;
  } | null {
    const {
      forwardedMessages,
      omittedForwardedMessages,
      nonForwardedRawAttachments,
    } = extractSlackForwardedMessages(event);
    if (forwardedMessages.length === 0) return null;
    return {
      forwardedMessages,
      omittedForwardedMessages,
      baseEvent: {
        ...event,
        attachments: nonForwardedRawAttachments as SlackEvent["attachments"],
      },
    };
  }

  private buildDeferredForwardedAttachments(
    event: SlackEvent,
    threadId: string,
    forwardedMessages: SlackForwardedMessage[],
  ): Attachment[] {
    const forwardedOnlyFiles = collectSlackForwardedOnlyFiles(
      event,
      forwardedMessages,
    );
    if (forwardedOnlyFiles.length === 0) return [];
    const destinationChannel =
      nonEmptyString(event.channel) ??
      nonEmptyString(this.decodeThreadId(threadId).channel);
    const teamId = nonEmptyString(event.team_id) ?? nonEmptyString(event.team);
    const deferred: Attachment[] = [];
    for (const file of forwardedOnlyFiles) {
      if (!file.id || !/^[A-Za-z0-9]+$/.test(file.id)) continue;
      // Intentionally omit `url` and `fetchData`: bytes cannot be downloaded
      // during parse and must pass post-admission authorization via
      // `connectors/slack-document.ts` (`verifySlackForwardedFileAccess`).
      deferred.push({
        type: forwardedAttachmentType(file.mimetype),
        name: file.name ?? file.title ?? file.id,
        mimeType: file.mimetype,
        size: file.size,
        width: file.original_w,
        height: file.original_h,
        fetchMetadata: {
          kind: "slack_forwarded_file",
          fileId: file.id,
          ...(destinationChannel ? { channel: destinationChannel } : {}),
          ...(teamId ? { teamId } : {}),
        },
      });
    }
    return deferred;
  }

  private buildForwardedMessage(
    event: SlackEvent,
    parsed: Message<unknown>,
    forwardedMessages: SlackForwardedMessage[],
    omittedForwardedMessages: number,
    renderedBodies: string[],
    forwardedAttachments: Attachment[],
  ): Message<unknown> {
    const omissionNotice = formatSlackForwardedOmissionNotice(
      omittedForwardedMessages,
    );
    const blocks = [
      ...forwardedMessages.map((forwarded, index) =>
        formatSlackForwardedMessage(forwarded, renderedBodies[index]),
      ),
      ...(omissionNotice ? [omissionNotice] : []),
    ];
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

  protected override async parseSlackMessage(
    event: SlackEvent,
    threadId: string,
    options?: { skipSelfMention?: boolean },
  ): Promise<Message<unknown>> {
    const split = this.splitForwardedEvent(event);
    if (!split) {
      return super.parseSlackMessage(event, threadId, options);
    }
    const { forwardedMessages, omittedForwardedMessages, baseEvent } = split;
    const parsed = await super.parseSlackMessage(baseEvent, threadId, options);
    const renderedBodies = await Promise.all(
      forwardedMessages.map(async (forwarded) => {
        if (!forwarded.text) return "";
        const resolved = await this.resolveInlineMentions(
          forwarded.text,
          false,
        );
        return this.formatConverter.toPlainText(resolved);
      }),
    );
    const forwardedAttachments = this.buildDeferredForwardedAttachments(
      event,
      threadId,
      forwardedMessages,
    );
    return this.buildForwardedMessage(
      event,
      parsed,
      forwardedMessages,
      omittedForwardedMessages,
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
    const { forwardedMessages, omittedForwardedMessages, baseEvent } = split;
    const parsed = super.parseSlackMessageSync(baseEvent, threadId);
    const renderedBodies = forwardedMessages.map((forwarded) =>
      forwarded.text ? this.formatConverter.toPlainText(forwarded.text) : "",
    );
    const forwardedAttachments = this.buildDeferredForwardedAttachments(
      event,
      threadId,
      forwardedMessages,
    );
    return this.buildForwardedMessage(
      event,
      parsed,
      forwardedMessages,
      omittedForwardedMessages,
      renderedBodies,
      forwardedAttachments,
    );
  }

  async progressRootProof(
    channel: string,
    targetTs: string,
  ): Promise<"no_replies" | "retained" | "already_absent"> {
    try {
      const response = await this._client.conversations.replies(
        await this.withToken({ channel, ts: targetTs, limit: 2 }),
      );
      return slackRootReplyProof(response, targetTs);
    } catch (error) {
      return slackCleanupNotFound(error) ? "already_absent" : "retained";
    }
  }

  /** Delete one exact progress placeholder. Only rate limits propagate for
   * bounded retry; uncertain failures settle as unconfirmed instead of
   * replaying an ambiguous delete. */
  async deleteProgressMessage(
    channel: string,
    targetTs: string,
  ): Promise<"deleted" | "already_absent" | "unconfirmed"> {
    try {
      const response = await this._client.chat.delete(
        await this.withToken({ channel, ts: targetTs }),
      );
      return response.ok === true &&
        response.channel === channel &&
        response.ts === targetTs
        ? "deleted"
        : "unconfirmed";
    } catch (error) {
      if (slackCleanupNotFound(error)) return "already_absent";
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "slack_webapi_rate_limited_error"
      ) {
        throw error;
      }
      return "unconfirmed";
    }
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
