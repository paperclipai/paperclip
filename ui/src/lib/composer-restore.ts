import type { UndoIssueMessageResult } from "@paperclipai/shared";
import {
  loadDraft,
  loadDraftAttachments,
  saveDraft,
  saveDraftAttachments,
  type ComposerDraftAttachment,
} from "./composer-draft";

/** Text and files that go back into a composer. */
export interface RestoredDraft {
  text: string;
  attachments: ComposerDraftAttachment[];
}

const ATTACHMENT_LINE = /^!?\[(?:\\.|[^\]\\])*\]\((\/api\/attachments\/[^)\s]+\/content)\)$/;

/**
 * Turns a sent message back into the draft that produced it. The composer adds
 * its file chips to the end of the text as links, so those lines become chips
 * again. A file the person placed inside the text stays there.
 */
export function messageToDraft(
  message: Pick<UndoIssueMessageResult, "attachments" | "nativeCommand"> & { body: string },
): RestoredDraft {
  const paths = new Set(message.attachments.map((attachment) => attachment.contentPath));
  const lines = message.body.split("\n");
  while (lines.length > 0) {
    const last = lines.at(-1)!.trim();
    const path = ATTACHMENT_LINE.exec(last)?.[1];
    if (last && !(path && paths.has(path))) break;
    lines.pop();
  }
  const text = lines.join("\n");
  return {
    text: message.nativeCommand === "swarm" ? `/swarm ${text}` : text,
    attachments: message.attachments.map((attachment) => ({
      attachmentId: attachment.id,
      name: attachment.originalFilename?.trim() || "attachment",
      size: attachment.byteSize,
      contentType: attachment.contentType,
      contentPath: attachment.contentPath,
      inline: text.includes(attachment.contentPath),
    })),
  };
}

/** What the person has typed since stays, after the restored message. */
export function mergeRestoredText(restored: string, current: string): string {
  return [restored, current].filter((part) => part.trim()).join("\n\n");
}

const mountedComposers = new Map<string, (draft: RestoredDraft) => void>();

/** Lets the mounted composer for `draftKey` take restored drafts directly. */
export function acceptRestoredDrafts(draftKey: string, accept: (draft: RestoredDraft) => void): () => void {
  mountedComposers.set(draftKey, accept);
  return () => {
    if (mountedComposers.get(draftKey) === accept) mountedComposers.delete(draftKey);
  };
}

/**
 * Puts a draft into the composer for `draftKey`. When that composer is not on
 * screen (the person moved on, or a question has its place), the saved draft
 * takes it, and the composer shows it when it opens.
 */
export function restoreToComposer(draftKey: string, draft: RestoredDraft) {
  const accept = mountedComposers.get(draftKey);
  if (accept) {
    accept(draft);
    return;
  }
  saveDraft(draftKey, mergeRestoredText(draft.text, loadDraft(draftKey)));
  saveDraftAttachments(draftKey, [...draft.attachments, ...loadDraftAttachments(draftKey)]);
}
