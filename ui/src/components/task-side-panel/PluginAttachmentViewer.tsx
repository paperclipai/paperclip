import { useCallback, useMemo } from "react";
import { Download } from "lucide-react";
import type { IssueAttachment } from "@paperclipai/shared";
import type { PluginAttachmentViewerProps } from "@paperclipai/plugin-sdk/ui";
import { Button } from "@/components/ui/button";
import { PluginSlotMount, type PluginSlotContext, type ResolvedPluginSlot } from "@/plugins/slots";
import { attachmentDownloadPath, attachmentFilename } from "@/lib/issue-attachments";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn } from "@/lib/utils";

export function PluginAttachmentViewer({ slot, attachment }: { slot: ResolvedPluginSlot; attachment: IssueAttachment }) {
  const title = attachmentFilename(attachment);
  const downloadUrl = attachmentDownloadPath(attachment);
  const readContent = useCallback(async (options?: { signal?: AbortSignal }) => {
    const response = await fetch(`/api/attachments/${encodeURIComponent(attachment.id)}/content`, {
      signal: options?.signal,
      credentials: "same-origin",
    });
    if (!response.ok) throw new Error(`Could not read ${title} (HTTP ${response.status})`);
    return response.blob();
  }, [attachment.id, title]);
  const context = useMemo<PluginSlotContext>(() => ({
    companyId: attachment.companyId,
    entityId: attachment.issueId,
    entityType: "issue",
  }), [attachment.companyId, attachment.issueId]);
  const viewerAttachment = useMemo<PluginAttachmentViewerProps["attachment"]>(() => ({
    id: attachment.id,
    issueId: attachment.issueId,
    filename: title,
    contentType: attachment.contentType,
    byteSize: attachment.byteSize,
    readContent,
  }), [attachment.byteSize, attachment.contentType, attachment.id, attachment.issueId, readContent, title]);
  return (
    <div className="flex h-full min-h-0 min-w-0 max-w-full flex-col">
      <header className="flex min-w-0 items-center gap-2 border-b border-border px-3 py-2">
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium" title={title}>{title}</h2>
        <span className="shrink-0 text-xs text-muted-foreground">{slot.pluginDisplayName}</span>
        <Button asChild variant="ghost" size="icon-sm">
          <a href={downloadUrl} download aria-label={`Download ${title}`} title={`Download ${title}`}><Download aria-hidden /></a>
        </Button>
      </header>
      <div className={cn("min-h-0 min-w-0 flex-1 overflow-auto", ANALYTICS_WORK_CONTENT_CLASS)}>
        <PluginSlotMount
          slot={slot}
          context={context}
          componentProps={{ attachment: viewerAttachment }}
          fallback={<p className="p-4 text-sm" role="alert">{slot.pluginDisplayName} could not show this file. Download it instead.</p>}
        />
      </div>
    </div>
  );
}
