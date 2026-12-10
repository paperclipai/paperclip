import { appBasePath } from "./base-path-boot";
import { withoutBasePath } from "./base-path";
import type { IssueAttachment } from "@paperclipai/shared";
import { isMarkdownAttachmentContent } from "@paperclipai/shared";
import { isImageLikeOutput, isVideoLikeOutput } from "./issue-output";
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
  return attachment.downloadPath ?? `${attachment.contentPath}?download=1`;
}

const LOCAL_ATTACHMENT_CONTENT = /^\/api\/attachments\/([a-zA-Z0-9-]+)\/content\/?$/;

export function localAttachmentContentId(value: string, basePath: string = appBasePath): string | null {
  return LOCAL_ATTACHMENT_CONTENT.exec(withoutBasePath(value, basePath))?.[1] ?? null;
}

export function isLocalAttachmentContentPath(value: string, basePath: string = appBasePath): boolean {
  return localAttachmentContentId(value, basePath) !== null;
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
