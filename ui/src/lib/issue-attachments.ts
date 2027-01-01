import type { IssueAttachment, IssueWorkProduct } from "@paperclipai/shared";
import { isMarkdownAttachmentContent } from "@paperclipai/shared";
import type { GalleryMediaItem } from "@/components/ImageGalleryModal";
import { getIssueOutputs, isImageLikeOutput, isVideoLikeOutput } from "./issue-output";
import { isPatchFile } from "./patch";
import { isHtmlPreview } from "./html-preview";

type AttachmentPathLike = {
  contentPath: string;
  openPath?: string;
  downloadPath?: string;
};

function normalizedContentType(attachment: Pick<IssueAttachment, "contentType">) {
  return attachment.contentType.toLowerCase().split(";")[0]?.trim() ?? "";
}

export function attachmentFilename(attachment: Pick<IssueAttachment, "id" | "originalFilename">) {
  return attachment.originalFilename ?? attachment.id;
}

export function attachmentOpenPath(attachment: AttachmentPathLike) {
  return attachment.openPath ?? attachment.contentPath;
}

export function attachmentDownloadPath(attachment: AttachmentPathLike) {
  if (attachment.downloadPath) return attachment.downloadPath;
  if (/^(?:blob|data):/i.test(attachment.contentPath)) return attachment.contentPath;
  return `${attachment.contentPath}?download=1`;
}

export function isImageAttachment(attachment: Pick<IssueAttachment, "contentType"> & Partial<Pick<IssueAttachment, "originalFilename">>) {
  const type = normalizedContentType(attachment);
  return isImageLikeOutput(type, attachment.originalFilename) && !/^image\/hei[cf](?:-sequence)?$/.test(type);
}

export function isVideoAttachment(
  attachment: Pick<IssueAttachment, "contentType" | "originalFilename">,
) {
  return isVideoLikeOutput(attachment.contentType, attachment.originalFilename);
}

export function isMarkdownAttachment(
  attachment: Pick<IssueAttachment, "contentType" | "originalFilename">,
) {
  return isMarkdownAttachmentContent(attachment);
}

export function isTextAttachment(attachment: {
  contentType: string;
  originalFilename?: string | null;
}) {
  const type = attachment.contentType.toLowerCase().split(";")[0].trim();
  return isMarkdownAttachmentContent(attachment)
    || isHtmlPreview(type, attachment.originalFilename)
    || type.startsWith("text/")
    || (["", "application/octet-stream"].includes(type) && isPatchFile(attachment.originalFilename))
    || /^(application\/(json|xml|javascript|x-yaml|yaml)|application\/[\w.-]+\+json)$/.test(type)
    || (["", "application/octet-stream"].includes(type)
      && /\.(txt|log|csv|json|yaml|yml|toml|ini|sh|ts|tsx|js|jsx|py|css|html)$/i.test(attachment.originalFilename ?? ""));
}

export type IssueMediaGalleryItem = GalleryMediaItem & {
  assetId?: string;
};

function toCreatedAtMs(value: string | Date | null | undefined): number {
  if (!value) return 0;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? 0 : ms;
}

/**
 * Sort issue attachments chronologically (oldest first) with a deterministic ID
 * tie-breaker, matching the top-to-bottom / left-to-right reading order of the
 * issue thread.
 */
export function sortAttachmentsChronologically<T extends Pick<IssueAttachment, "id" | "createdAt">>(
  attachments: readonly T[],
): T[] {
  return [...attachments].sort(
    (a, b) => toCreatedAtMs(a.createdAt) - toCreatedAtMs(b.createdAt) || a.id.localeCompare(b.id),
  );
}

/**
 * Build the deduplicated media gallery list for an issue in chronological
 * (oldest-first) order so pressing Next/Right advances in the same order images
 * appear in the conversation thread and image grids.
 */
export function buildIssueMediaGalleryItems(
  attachments: readonly IssueAttachment[] | null | undefined,
  workProducts: readonly IssueWorkProduct[] | null | undefined,
): IssueMediaGalleryItem[] {
  const entries: Array<{ item: IssueMediaGalleryItem; createdAtMs: number }> = [];
  const seen = new Set<string>();

  const mark = (
    attachmentId: string | null | undefined,
    contentPath: string,
  ) => {
    if (attachmentId) seen.add(`attachment:${attachmentId}`);
    seen.add(`content:${contentPath}`);
  };

  const hasSeen = (
    attachmentId: string | null | undefined,
    contentPath: string,
  ) =>
    Boolean(attachmentId && seen.has(`attachment:${attachmentId}`)) ||
    seen.has(`content:${contentPath}`);

  for (const attachment of attachments ?? []) {
    if (!isImageAttachment(attachment) && !isVideoAttachment(attachment)) {
      continue;
    }
    entries.push({
      item: attachment,
      createdAtMs: toCreatedAtMs(attachment.createdAt),
    });
    mark(attachment.id, attachment.contentPath);
  }

  for (const output of getIssueOutputs(workProducts ? [...workProducts] : null).items) {
    const meta = output.metadata;
    if (!meta) continue;
    const isMedia =
      isImageLikeOutput(meta.contentType, meta.originalFilename ?? output.title) ||
      isVideoLikeOutput(meta.contentType, meta.originalFilename);
    if (!isMedia || hasSeen(meta.attachmentId, meta.contentPath)) continue;
    entries.push({
      item: {
        id: `work-product-${output.id}`,
        contentPath: meta.contentPath,
        openPath: meta.openPath,
        downloadPath: meta.downloadPath,
        contentType: meta.contentType,
        originalFilename: meta.originalFilename ?? output.title,
      },
      createdAtMs: toCreatedAtMs(output.createdAt),
    });
    mark(meta.attachmentId, meta.contentPath);
  }

  entries.sort(
    (a, b) => a.createdAtMs - b.createdAtMs || a.item.id.localeCompare(b.item.id),
  );

  return entries.map((entry) => entry.item);
}
