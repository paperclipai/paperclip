import { useEffect, useState, type ReactNode } from "react";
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

import { readTextPreview, TEXT_PREVIEW_MAX_BYTES } from "@/lib/text-preview";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";
export { readTextPreview, TEXT_PREVIEW_MAX_BYTES } from "@/lib/text-preview";

export function TextAttachmentPreview({ title, text, markdown, html = false, csv = false, patch = isPatchFile(title), downloadUrl, actions }: {
  title: string;
  text: string;
  markdown: boolean;
  html?: boolean;
  csv?: boolean;
  patch?: boolean;
  downloadUrl: string;
  actions?: ReactNode;
}) {
  const [mode, setMode] = useState<FilePreviewMode>("rendered");
  useEffect(() => setMode("rendered"), [title]);
  const renderCsv = csv && mode === "rendered" && text.length > 0;
  const renderHtml = html && mode === "rendered" && text.length > 0;
  return (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-col">
      <header className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>{title}</h2>
        {markdown || html || csv ? <FilePreviewModeToggle mode={mode} onChange={setMode} label={html ? "HTML view" : csv ? "CSV view" : "Markdown view"} /> : null}
        {actions}
        <Button asChild variant="ghost" size="icon-sm">
          <a href={downloadUrl} download aria-label={`Download ${title}`} title={`Download ${title}`}><Download aria-hidden /></a>
        </Button>
      </header>
      <div className={cn(renderHtml || renderCsv ? "flex min-h-0 flex-1 flex-col overflow-hidden" : "min-h-0 min-w-0 flex-1 overflow-auto p-4", ANALYTICS_WORK_CONTENT_CLASS)}>
        {text.length === 0 ? <p className="text-sm text-muted-foreground">File is empty.</p>
          : renderCsv ? <CsvPreview text={text} title={title} />
          : renderHtml ? <HtmlArtifactPreview html={text} title={title} />
          : markdown && mode === "rendered" ? <MarkdownBody mediaMode="reference" replayContent="work">{text}</MarkdownBody>
          : patch ? <pre className={cn("paperclip-patch-source m-0 min-w-0 whitespace-pre-wrap wrap-anywhere font-mono text-sm", ANALYTICS_WORK_CONTENT_CLASS)} aria-label={`${title} patch`}><code><PatchLines text={text} /></code></pre>
          : <pre className={cn("whitespace-pre-wrap wrap-anywhere font-mono text-sm", ANALYTICS_WORK_CONTENT_CLASS)} aria-label={`${title} raw text`}>{text}</pre>}
      </div>
    </div>
  );
}

interface AttachmentAuthoring {
  owner: string;
  open: (title: string, text: string) => void;
  verify: () => Promise<void>;
  draft: ReactNode;
  status: ReactNode;
}

function canEditMarkdown(text: string) {
  return Boolean(text.trim()) && !/^(?:---|\+\+\+)\r?\n|\r|!\[|\]\[|^\s*\[[^\]]+\]:|<[^>]+>/m.test(text)
    && [...text.matchAll(/\]\(\s*<?([^\s)>]+)/g)].every((link) => /^https?:\/\//i.test(link[1] ?? ""));
}

export function TaskAttachmentPanel({ issueId, attachmentId, authoring }: {
  issueId: string;
  attachmentId: string;
  authoring?: AttachmentAuthoring;
}) {
  const queryClient = useQueryClient();
  const canonicalIssueId = resolveCanonicalIssueId(queryClient, issueId) ?? issueId;
  const attachments = useQuery({
    queryKey: authoring ? [...queryKeys.issues.attachments(canonicalIssueId), authoring.owner] : queryKeys.issues.attachments(canonicalIssueId),
    queryFn: () => issuesApi.listAttachments(canonicalIssueId),
  });
  // Re-resolve against this task's authorized attachment list; never trust persisted URLs.
  const attachment = attachments.data?.find((item) => item.id === attachmentId);
  const eligible = attachment && isTextAttachment(attachment) && attachment.byteSize <= TEXT_PREVIEW_MAX_BYTES;
  const markdown = Boolean(attachment && isMarkdownAttachment(attachment));
  const authorizedMarkdown = markdown && authoring;
  const content = useQuery({
    queryKey: ["task-text-attachment", canonicalIssueId, attachmentId, ...(authoring ? [authoring.owner] : [])],
    queryFn: async ({ signal }) => {
      const text = await readTextPreview(await fetch(
        '/api/attachments/' + encodeURIComponent(attachmentId) + '/content',
        { signal, credentials: "same-origin", ...(authorizedMarkdown ? { cache: "no-store" } : {}) },
      ));
      if (authorizedMarkdown) await authorizedMarkdown.verify();
      return text;
    },
    enabled: Boolean(eligible),
    refetchOnMount: authorizedMarkdown ? "always" : undefined,
    retry: authorizedMarkdown ? false : undefined,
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
  if (!eligible || contentView.kind === "error" || (authorizedMarkdown && content.isError)) {
    return (
      <div className="space-y-3 p-4" role="alert">
        <p className="text-sm">{eligible ? "Could not preview this file. Retry or download it." : "This file is too large or is not supported for text preview. Download it instead."}</p>
        {eligible ? <Button onClick={() => void content.refetch()}>Retry</Button> : null}
        <Button asChild variant="outline"><a href={downloadUrl} download>Download file</a></Button>
      </div>
    );
  }
  if (content.data === undefined || (authorizedMarkdown && content.isFetching)) {
    return <p className="p-4 text-sm" role="status">Loading file…</p>;
  }
  const name = attachment.originalFilename ?? attachment.id;
  const text = content.data;
  if (authorizedMarkdown && authorizedMarkdown.draft) return <div className="h-full overflow-auto p-3">{authorizedMarkdown.draft}</div>;
  const action = authorizedMarkdown && contentView.kind === "ready" && canEditMarkdown(text)
    ? <Button type="button" variant="outline" size="sm" onClick={() => authorizedMarkdown.open(name, text)}>Continue editing</Button>
    : null;
  return <div className="flex h-full min-h-0 flex-col">
    {authoring?.status}
    <div className="min-h-0 flex-1">
      <TextAttachmentPreview key={attachment.id} title={name} text={text}
        patch={isPatchFile(attachment.originalFilename, attachment.contentType)}
        csv={isCsvFile(attachment.originalFilename ?? "", attachment.contentType)}
        markdown={markdown} html={isHtmlPreview(attachment.contentType, attachment.originalFilename)}
        actions={action} downloadUrl={downloadUrl} />
    </div>
  </div>;
}
