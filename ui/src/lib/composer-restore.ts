import type { UndoIssueMessageResult } from "@paperclipai/shared";
import {
  loadDraft,
  loadDraftAttachments,
  saveDraft,
  saveDraftAttachments,
  type ComposerDraftAttachment,
} from "./composer-draft";

export interface RestoredDraft {
  text: string;
  attachments: ComposerDraftAttachment[];
}

const ATTACHMENT_LINE = /^!?\[(?:\\.|[^\]\\])*\]\((\/api\/attachments\/[^)\s]+\/content)\)$/;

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

export function mergeRestoredText(restored: string, current: string): string {
  return [restored, current].filter((part) => part.trim()).join("\n\n");
}

const mountedComposers = new Map<string, (draft: RestoredDraft) => void>();

export function acceptRestoredDrafts(draftKey: string, accept: (draft: RestoredDraft) => void): () => void {
  mountedComposers.set(draftKey, accept);
  return () => {
    if (mountedComposers.get(draftKey) === accept) mountedComposers.delete(draftKey);
  };
}

export function restoreToComposer(draftKey: string, draft: RestoredDraft) {
  const accept = mountedComposers.get(draftKey);
  if (accept) {
    accept(draft);
    return;
  }
  saveDraft(draftKey, mergeRestoredText(draft.text, loadDraft(draftKey)));
  saveDraftAttachments(draftKey, [...draft.attachments, ...loadDraftAttachments(draftKey)]);
}
