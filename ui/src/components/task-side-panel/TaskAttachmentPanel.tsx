import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download } from "lucide-react";
import { issuesApi } from "@/api/issues";
import { Button } from "@/components/ui/button";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { CsvPreview } from "@/components/CsvPreview";
import { isCsvFile } from "@/lib/csv-preview";
import { PatchLines } from "@/components/PatchLines";
import { isPatchFile } from "@/lib/patch";
import { MarkdownBody } from "@/components/MarkdownBody";
import { HtmlArtifactPreview } from "@/components/HtmlArtifactPreview";
import { FilePreviewModeToggle, type FilePreviewMode } from "@/components/FilePreviewModeToggle";
import { isHtmlPreview } from "@/lib/html-preview";
import { attachmentDownloadPath, isMarkdownAttachment, isTextAttachment } from "@/lib/issue-attachments";
import { resolveCanonicalIssueId } from "@/lib/issue-alias-cache";
import { queryKeys } from "@/lib/queryKeys";

import {
  HTML_PREVIEW_MAX_BYTES,
  RAW_SOURCE_DISABLED_TITLE,
  readTextPreview,
  TEXT_PREVIEW_MAX_BYTES,
  textExceedsPreviewByteLimit,
} from "@/lib/text-preview";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
export { HTML_PREVIEW_MAX_BYTES, readTextPreview, TEXT_PREVIEW_MAX_BYTES } from "@/lib/text-preview";

export function TextAttachmentPreview({ title, text, byteSize, markdown, html = false, csv = false, patch = isPatchFile(title), downloadUrl }: {
  title: string;
  text: string;
  byteSize?: number | null;
  markdown: boolean;
  html?: boolean;
  csv?: boolean;
  patch?: boolean;
  downloadUrl: string;
}) {
  const [mode, setMode] = useState<FilePreviewMode>("rendered");
  useEffect(() => setMode("rendered"), [title]);
  const rawDisabled = html && textExceedsPreviewByteLimit(text, TEXT_PREVIEW_MAX_BYTES, byteSize);
  const effectiveMode: FilePreviewMode = rawDisabled ? "rendered" : mode;
  const renderHtml = html && effectiveMode === "rendered" && text.length > 0;
  const renderCsv = csv && !renderHtml && effectiveMode === "rendered" && text.length > 0;
  return (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-col">
      <header className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>{title}</h2>
        {markdown || html || csv ? (
          <FilePreviewModeToggle
            mode={effectiveMode}
            onChange={setMode}
            label={html ? "HTML view" : csv ? "CSV view" : "Markdown view"}
            rawDisabled={rawDisabled}
            rawDisabledTitle={RAW_SOURCE_DISABLED_TITLE}
          />
        ) : null}
        <Button asChild variant="ghost" size="icon-sm">
          <a href={downloadUrl} download aria-label={`Download ${title}`} title={`Download ${title}`}><Download aria-hidden /></a>
        </Button>
      </header>
      <div className={cn(renderHtml || renderCsv ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "min-h-0 min-w-0 flex-1 overflow-auto p-4", ANALYTICS_WORK_CONTENT_CLASS)}>
        {text.length === 0 ? <p className="text-sm text-muted-foreground">File is empty.</p>
          : renderHtml ? <HtmlArtifactPreview html={text} title={title} />
          : renderCsv ? <CsvPreview text={text} title={title} />
          : markdown && effectiveMode === "rendered" ? <MarkdownBody mediaMode="reference" replayContent="work">{text}</MarkdownBody>
          : patch ? <pre className={cn("paperclip-patch-source m-0 min-w-0 whitespace-pre-wrap wrap-anywhere font-mono text-sm", ANALYTICS_WORK_CONTENT_CLASS)} aria-label={`${title} patch`}><code><PatchLines text={text} /></code></pre>
          : <pre className={cn("whitespace-pre-wrap wrap-anywhere font-mono text-sm", ANALYTICS_WORK_CONTENT_CLASS)} aria-label={`${title} raw text`}>{text}</pre>}
      </div>
    </div>
  );
}

export function TaskAttachmentPanel({ issueId, attachmentId }: { issueId: string; attachmentId: string }) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolveCanonicalIssueId(queryClient, issueId) ?? issueId;
  const attachments = useQuery({
    queryKey: queryKeys.issues.attachments(canonicalIssueId),
    queryFn: () => issuesApi.listAttachments(canonicalIssueId),
  });
  // Re-resolve against this task's authorized attachment list; never trust persisted URLs.
  const attachment = attachments.data?.find((item) => item.id === attachmentId);
  const isHtml = Boolean(attachment && isHtmlPreview(attachment.contentType, attachment.originalFilename));
  const maxBytes = isHtml ? HTML_PREVIEW_MAX_BYTES : TEXT_PREVIEW_MAX_BYTES;
  const eligible = attachment && isTextAttachment(attachment) && attachment.byteSize <= maxBytes;
  const content = useQuery({
    queryKey: ["task-text-attachment", canonicalIssueId, attachmentId],
    queryFn: async ({ signal }) => readTextPreview(
      await fetch(
        `/api/attachments/${encodeURIComponent(attachmentId)}/content`,
        { signal, credentials: "same-origin" },
      ),
      { maxBytes },
    ),
    enabled: Boolean(eligible),
  });
  const attachmentsView = useQueryView(attachments);
  const contentView = useQueryView(content);
  if (attachments.isLoading || attachmentsView.kind === "reconnecting") return <p className="p-4 text-sm" role="status">Loading file…</p>;
  if (attachmentsView.kind === "error") {
    return (
      <QueryErrorState
        className="m-4"
        error={attachments.error}
        action="load attachment details"
        onRetry={attachmentsView.retry}
        retrying={attachmentsView.isFetching}
      />
    );
  }
  if (!attachment) return <p className="p-4 text-sm" role="status">File no longer available. Close this tab or choose another file.</p>;
  const downloadUrl = attachmentDownloadPath(attachment);
  if (!eligible || contentView.kind === "error") {
    return (
      <div className="space-y-3 p-4" role="alert">
        <p className="text-sm">{contentView.kind === "error" ? "Could not preview this file. Retry or download it." : "This file is too large or is not supported for text preview. Download it instead."}</p>
        {eligible ? <Button onClick={() => void content.refetch()}>Retry</Button> : null}
        <Button asChild variant="outline"><a href={downloadUrl} download>Download file</a></Button>
      </div>
    );
  }
  if (content.data === undefined) return <p className="p-4 text-sm" role="status">Loading file…</p>;
  return <TextAttachmentPreview key={attachment.id} title={attachment.originalFilename ?? attachment.id} text={content.data} byteSize={attachment.byteSize} patch={isPatchFile(attachment.originalFilename, attachment.contentType)} csv={isCsvFile(attachment.originalFilename ?? "", attachment.contentType)} markdown={isMarkdownAttachment(attachment)} html={isHtml} downloadUrl={downloadUrl} />;
}
