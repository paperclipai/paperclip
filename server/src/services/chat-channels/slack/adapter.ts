import { createHash } from "node:crypto";
import { Message, type AdapterPostableMessage, type LinkPreview, type ModalElement, type RawMessage } from "chat";
import { slackDeferredCallbackActive } from "./cloud-callback.js";
import { slackFormOpenContext } from "./cloud-forms.js";
import { SlackCloudReceiptError } from "./cloud-event.js";
import { SlackAdapter, type SlackEvent } from "@chat-adapter/slack";
import { slackSelectionMessage } from "./cards.js";
import {
  extractSlackForwardedMessages,
  extractSlackForwardedOnlyFiles,
  formatSlackForwardedMessage,
  type SlackForwardedMessage,
} from "../../connectors/slack-forwarded-messages.js";

export class PaperclipSlackAdapter extends SlackAdapter {
  private buildForwardedMessage(
    event: SlackEvent,
    parsed: Message<unknown>,
    forwardedMessages: SlackForwardedMessage[],
    renderedBodies: string[],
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
    const teamId = event.team_id ?? event.team;
    const forwardedAttachments = extractSlackForwardedOnlyFiles(event).map(
      (file) =>
        this.createAttachment(
          {
            id: file.id,
            name: file.name ?? file.title,
            mimetype: file.mimetype,
            size: file.size,
            original_w: file.original_w,
            original_h: file.original_h,
            url_private: file.url_private ?? file.url_private_download,
          },
          teamId,
        ),
    );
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
    const { forwardedMessages, nonForwardedRawAttachments } =
      extractSlackForwardedMessages(event);
    if (forwardedMessages.length === 0) {
      return super.parseSlackMessage(event, threadId, options);
    }
    const baseEvent: SlackEvent = {
      ...event,
      attachments: nonForwardedRawAttachments as SlackEvent["attachments"],
    };
    const parsed = await super.parseSlackMessage(baseEvent, threadId, options);
    const renderedBodies = await Promise.all(
      forwardedMessages.map(async (forwarded) => {
        if (!forwarded.text) return "";
        const resolved = await this.resolveInlineMentions(forwarded.text, false);
        return this.formatConverter.toPlainText(resolved);
      }),
    );
    return this.buildForwardedMessage(
      event,
      parsed,
      forwardedMessages,
      renderedBodies,
    );
  }

  protected override parseSlackMessageSync(
    event: SlackEvent,
    threadId: string,
  ): Message<unknown> {
    const { forwardedMessages, nonForwardedRawAttachments } =
      extractSlackForwardedMessages(event);
    if (forwardedMessages.length === 0) {
      return super.parseSlackMessageSync(event, threadId);
    }
    const baseEvent: SlackEvent = {
      ...event,
      attachments: nonForwardedRawAttachments as SlackEvent["attachments"],
    };
    const parsed = super.parseSlackMessageSync(baseEvent, threadId);
    const renderedBodies = forwardedMessages.map((forwarded) =>
      forwarded.text ? this.formatConverter.toPlainText(forwarded.text) : "",
    );
    return this.buildForwardedMessage(
      event,
      parsed,
      forwardedMessages,
      renderedBodies,
    );
  }

  override async openModal(triggerId: string, modal: ModalElement, contextId?: string): Promise<{ viewId: string }> {
    const current = slackFormOpenContext();
    if (!current) {
      if (slackDeferredCallbackActive()) throw new SlackCloudReceiptError("callback_trigger_owner_required", "attention");
      return super.openModal(triggerId, modal, contextId);
    }
    const view = current.operation.view;
    if (!view || current.operation.closed || current.updateAttempted || createHash("sha256").update(triggerId).digest("hex") !== current.operation.triggerDigest)
      throw new SlackCloudReceiptError("form_provider_attempt_changed", "attention");
    current.updateAttempted = true;
    const result = await super.updateModal(view.id, { ...modal, notifyOnClose: true }, { hash: view.hash, externalId: view.externalId, contextId });
    if (result.viewId !== view.id || !result.viewHash) throw new SlackCloudReceiptError("form_update_receipt_invalid", "attention");
    current.updatedView = { ...view, hash: result.viewHash };
    return { viewId: result.viewId };
  }

  override async postMessage(threadId: string, message: AdapterPostableMessage): Promise<RawMessage> {
    const payload = slackSelectionMessage(message);
    if (!payload) return super.postMessage(threadId, message);
    const { channel, threadTs } = this.decodeThreadId(threadId);
    try {
      const result = await this._client.chat.postMessage(await this.withToken({ channel, thread_ts: threadTs || undefined, ...payload, unfurl_links: false, unfurl_media: false }));
      if (!result.ts) throw new Error("Slack did not return a message receipt");
      return { id: result.ts, threadId, raw: result };
    } catch (error) { this.handleSlackError(error); }
  }

  override async editMessage(threadId: string, messageId: string, message: AdapterPostableMessage): Promise<RawMessage> {
    const payload = slackSelectionMessage(message);
    if (!payload) return super.editMessage(threadId, messageId, message);
    const { channel } = this.decodeThreadId(threadId);
    try {
      const result = await this._client.chat.update(await this.withToken({ channel, ts: messageId, ...payload }));
      if (!result.ts) throw new Error("Slack did not return an edit receipt");
      return { id: result.ts, threadId, raw: result };
    } catch (error) { this.handleSlackError(error); }
  }

  // The SDK polls for an optional Slack unfurl for two seconds before it
  // delivers a message containing a URL. Paperclip accepts the message text,
  // links and files directly; preview metadata is not part of task admission.
  protected override async enrichLinks(links: LinkPreview[]): Promise<LinkPreview[]> {
    return links;
  }
}
