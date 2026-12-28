import type { IssueAttachment } from "@paperclipai/shared";
import { sortAttachmentsChronologically } from "@/lib/issue-attachments";

/**
 * How long after a task is created its creator's uploads still count as part
 * of the first message. The new-task dialog creates the task and then uploads
 * its staged files one by one, so they land a little after `issue.createdAt`.
 */
export const DESCRIPTION_ATTACHMENT_WINDOW_MS = 10 * 60 * 1000;

export interface DescriptionAttachmentOwner {
  createdAt?: string | Date | null;
  createdByUserId?: string | null;
  createdByAgentId?: string | null;
  description?: string | null;
}

function timeOf(value: string | Date | null | undefined): number | null {
  if (value == null) return null;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * The files that arrived with a task's first message (its description).
 *
 * They are stored as task-level attachments (`issueLevel`, no comment), so
 * this picks the task-level files its creator uploaded while creating it. Files an agent's run
 * produced, files added later from the Artifacts tab, and files the description
 * already shows inline stay out of the first bubble.
 */
export function descriptionAttachments(
  attachments: readonly IssueAttachment[],
  owner: DescriptionAttachmentOwner,
): IssueAttachment[] {
  const createdAt = timeOf(owner.createdAt);
  if (createdAt === null) return [];
  const byUser = owner.createdByUserId ?? null;
  const byAgent = owner.createdByAgentId ?? null;
  if (!byUser && !byAgent) return [];
  const description = owner.description ?? "";
  const referencedInline = (attachment: IssueAttachment) =>
    description.includes(attachment.contentPath) ||
    description.includes(`/api/attachments/${attachment.id}/`);
  return sortAttachmentsChronologically(
    attachments.filter((attachment) => {
      // Only files added to the task itself. A reply draft's file has no
      // comment yet but is not task-level, so it stays out until it is sent.
      if (attachment.issueLevel !== true || attachment.issueCommentId) return false;
      if (attachment.originatingRunId) return false;
      const sameCreator = byUser
        ? attachment.createdByUserId === byUser
        : attachment.createdByAgentId === byAgent;
      if (!sameCreator) return false;
      const uploadedAt = timeOf(attachment.createdAt);
      if (uploadedAt === null) return false;
      // Small clock skew can put an upload a moment before the task row.
      if (uploadedAt < createdAt - 60_000) return false;
      if (uploadedAt > createdAt + DESCRIPTION_ATTACHMENT_WINDOW_MS) return false;
      return !referencedInline(attachment);
    }),
  );
}
