import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  FileText,
  Film,
  Music,
  Paperclip,
  Play,
  Tag,
  Trash2,
} from "lucide-react";
import type {
  RecordAttachmentMetadata,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { ANALYTICS_WORK_CONTENT_CLASS } from "@/lib/analytics/privacy";
import { cn, formatDateTime } from "@/lib/utils";
import { withArtifactThumbnailSize } from "@/components/artifacts/thumbnail-url";
import { RecordAttachmentMetadataPopover } from "./RecordAttachmentMetadataPopover";
import { formatRecordByteSize, parseAttachmentMetadata } from "./record-utils";

export interface RecordMediaPreviewDialogProps {
  attachment?: RecordHydratedAttachment | null;
  attachments?: readonly RecordHydratedAttachment[];
  initialIndex?: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemove?: (attachment: RecordHydratedAttachment) => void;
  removeDisabled?: boolean;
  onUpdateMetadata?: (
    attachment: RecordHydratedAttachment,
    metadata: RecordAttachmentMetadata,
    expectedGeneration?: number,
  ) => void | Promise<void>;
  editMetadataDisabled?: boolean;
  draftGeneration?: number;
  contextLabel?: string;
}

function clampIndex(index: number, length: number): number {
  if (length <= 0) return 0;
  return Math.min(Math.max(index, 0), length - 1);
}

function formatAttachmentTimestamp(createdAt: string | undefined): string | null {
  if (!createdAt) return null;
  const parsed = new Date(createdAt);
  if (Number.isNaN(parsed.getTime())) return null;
  return formatDateTime(parsed);
}

function MediaKindThumbIcon({
  attachment,
  className,
}: {
  attachment: RecordHydratedAttachment;
  className?: string;
}) {
  const cls = cn("size-4 shrink-0 text-muted-foreground", className);
  switch (attachment.mediaKind) {
    case "video":
      return <Film className={cls} aria-hidden="true" />;
    case "audio":
      return <Music className={cls} aria-hidden="true" />;
    case "document":
      return <FileText className={cls} aria-hidden="true" />;
    default:
      return <Paperclip className={cls} aria-hidden="true" />;
  }
}

export function RecordMediaPreviewDialog({
  attachment = null,
  attachments,
  initialIndex = 0,
  open,
  onOpenChange,
  onRemove,
  removeDisabled = false,
  onUpdateMetadata,
  editMetadataDisabled = false,
  draftGeneration,
  contextLabel,
}: RecordMediaPreviewDialogProps) {
  const items = useMemo<readonly RecordHydratedAttachment[]>(() => {
    if (attachments && attachments.length > 0) return attachments;
    return attachment ? [attachment] : [];
  }, [attachments, attachment]);

  const [currentIndex, setCurrentIndex] = useState(() =>
    clampIndex(initialIndex, items.length),
  );
  const [metadataEditorOpen, setMetadataEditorOpen] = useState(false);

  useEffect(() => {
    if (open) {
      setCurrentIndex(clampIndex(initialIndex, items.length));
    } else {
      setMetadataEditorOpen(false);
    }
    // Intentionally sync only when opening or when the caller changes initialIndex.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialIndex]);

  useEffect(() => {
    setCurrentIndex((prev) => clampIndex(prev, items.length));
  }, [items.length]);

  const hasMultiple = items.length > 1;
  const safeIndex = clampIndex(currentIndex, items.length);
  const current = items[safeIndex] ?? null;
  const currentAttachmentKey = current ? current.id || current.assetId : "";

  useEffect(() => {
    setMetadataEditorOpen(false);
  }, [currentAttachmentKey]);

  const goPrev = useCallback(() => {
    if (items.length < 2) return;
    setCurrentIndex((prev) => (prev - 1 + items.length) % items.length);
  }, [items.length]);

  const goNext = useCallback(() => {
    if (items.length < 2) return;
    setCurrentIndex((prev) => (prev + 1) % items.length);
  }, [items.length]);

  useEffect(() => {
    if (!open || !hasMultiple || metadataEditorOpen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (
        target instanceof Element &&
        target.closest("input, textarea, select, video, audio, [contenteditable='true']")
      ) {
        return;
      }
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        goPrev();
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        goNext();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, hasMultiple, metadataEditorOpen, goPrev, goNext]);

  if (!current) return null;

  const formattedSize = formatRecordByteSize(current.byteSize);
  const formattedCreatedAt = formatAttachmentTimestamp(current.createdAt);
  const isVideo = current.mediaKind === "video";
  const parsedMeta = parseAttachmentMetadata(current.metadata);
  const metadataParts = [
    contextLabel?.trim() || null,
    current.contentType || null,
    formattedSize || null,
    formattedCreatedAt,
  ].filter((part): part is string => Boolean(part));

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className={cn(
          "flex flex-col gap-3 p-4 sm:max-w-4xl sm:gap-4 sm:p-6",
          isVideo
            ? "h-(--record-media-dialog-video-h) overflow-hidden"
            : "max-h-(--record-media-dialog-max-h) overflow-y-auto",
          ANALYTICS_WORK_CONTENT_CLASS,
        )}
        aria-describedby={undefined}
      >
        <DialogHeader className="shrink-0 gap-1.5 pr-8 text-left">
          <div className="flex flex-wrap items-center gap-2">
            <DialogTitle
              className="min-w-0 truncate text-base font-semibold text-foreground"
              title={current.filename}
            >
              {current.filename}
            </DialogTitle>
            {parsedMeta.role ? (
              <span
                data-gallery-role
                className="shrink-0 rounded-md border border-border bg-muted px-2 py-0.5 text-xs font-medium text-foreground"
              >
                {parsedMeta.role}
              </span>
            ) : null}
            {hasMultiple ? (
              <span
                data-gallery-counter
                className="shrink-0 rounded-md border border-border bg-muted/60 px-2 py-0.5 font-mono text-xs tabular-nums text-muted-foreground"
              >
                {safeIndex + 1} / {items.length}
              </span>
            ) : null}
          </div>

          {metadataParts.length > 0 ? (
            <div
              data-gallery-metadata
              className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-xs text-muted-foreground"
            >
              {metadataParts.map((part, idx) => (
                <span key={`${idx}-${part}`} className="inline-flex items-center gap-2">
                  {idx > 0 ? <span aria-hidden="true">·</span> : null}
                  <span>{part}</span>
                </span>
              ))}
            </div>
          ) : null}

          {parsedMeta.label || parsedMeta.notes || parsedMeta.customEntries.length > 0 ? (
            <div
              data-gallery-file-metadata
              className="flex flex-wrap items-center gap-x-2.5 gap-y-1 pt-0.5 text-xs text-muted-foreground"
            >
              {parsedMeta.label ? (
                <span className="font-medium text-foreground">{parsedMeta.label}</span>
              ) : null}
              {parsedMeta.notes ? (
                <span className="text-muted-foreground">{parsedMeta.notes}</span>
              ) : null}
              {parsedMeta.customEntries.map(([key, val]) => (
                <span
                  key={key}
                  className="inline-flex items-center gap-1 rounded border border-border/70 bg-muted/40 px-1.5 py-0.5 font-mono text-xs text-foreground/90"
                >
                  <span className="text-muted-foreground">{key}:</span>
                  <span>{String(val)}</span>
                </span>
              ))}
            </div>
          ) : null}
        </DialogHeader>

        <div
          className={cn(
            "flex items-center justify-center gap-1.5 rounded-lg border border-border bg-muted/20 p-2 sm:gap-2 sm:p-3",
            isVideo
              ? "min-h-0 flex-1 overflow-hidden"
              : "min-h-48 shrink-0",
          )}
        >
          {hasMultiple ? (
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={goPrev}
              aria-label="Previous file"
              title="Previous file (←)"
              className="size-8 shrink-0 rounded-full bg-background/80 sm:size-9"
            >
              <ChevronLeft className="size-4" />
            </Button>
          ) : null}

          <div
            className={cn(
              "flex min-w-0 flex-1 items-center justify-center",
              isVideo && "h-full min-h-0 self-stretch overflow-hidden",
            )}
          >
            {current.mediaKind === "image" ? (
              <img
                key={current.assetId}
                src={current.contentPath}
                alt={current.filename}
                className="h-auto max-h-(--record-media-dialog-image-max-h) w-auto max-w-full rounded-md object-contain"
              />
            ) : current.mediaKind === "video" ? (
              <video
                key={current.assetId}
                src={current.contentPath}
                controls
                playsInline
                preload="auto"
                onLoadedMetadata={(e) => {
                  try {
                    if (e.currentTarget.currentTime === 0) {
                      e.currentTarget.currentTime = 0.25;
                    }
                  } catch {
                    // Ignore seek errors on synthetic test streams.
                  }
                }}
                aria-label={`Video player for ${current.filename}`}
                className="h-auto max-h-full w-auto max-w-full rounded-md bg-muted/40 object-contain"
              />
            ) : current.mediaKind === "audio" ? (
              <audio
                key={current.assetId}
                src={current.contentPath}
                controls
                aria-label={`Audio player for ${current.filename}`}
                className="w-full"
              />
            ) : (
              <div className="flex flex-col items-center gap-2 py-8 text-center">
                {current.mediaKind === "document" ? (
                  <FileText className="size-8 text-muted-foreground" aria-hidden="true" />
                ) : (
                  <Paperclip className="size-8 text-muted-foreground" aria-hidden="true" />
                )}
                <div className="space-y-0.5">
                  <p className="text-sm font-medium text-foreground">{current.filename}</p>
                  <p className="font-mono text-xs text-muted-foreground">
                    {[current.contentType, formattedSize].filter(Boolean).join(" · ")}
                  </p>
                </div>
              </div>
            )}
          </div>

          {hasMultiple ? (
            <Button
              type="button"
              variant="outline"
              size="icon"
              onClick={goNext}
              aria-label="Next file"
              title="Next file (→)"
              className="size-8 shrink-0 rounded-full bg-background/80 sm:size-9"
            >
              <ChevronRight className="size-4" />
            </Button>
          ) : null}
        </div>

        {hasMultiple ? (
          <div
            aria-label="Gallery files"
            className="shrink-0 overflow-x-auto px-1 py-1"
          >
            <div className="mx-auto flex w-max items-center gap-2">
              {items.map((item, idx) => {
                const isActive = idx === safeIndex;
                return (
                  <button
                    key={`${item.assetId}-${idx}`}
                    type="button"
                    onClick={() => setCurrentIndex(idx)}
                    aria-label={`View ${item.filename}`}
                    aria-current={isActive ? "true" : undefined}
                    title={item.filename}
                    className={cn(
                      "relative flex h-12 w-16 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted/30 transition-all focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      isActive
                        ? "border-foreground/50 opacity-100 ring-2 ring-ring"
                        : "border-border opacity-60 hover:opacity-100",
                    )}
                  >
                    {item.mediaKind === "image" ? (
                      <img
                        src={withArtifactThumbnailSize(item.contentPath, 128) ?? item.contentPath}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        className="size-full object-cover"
                      />
                    ) : item.mediaKind === "video" ? (
                      <span className="flex flex-col items-center justify-center gap-0.5 text-foreground">
                        <Play className="size-3.5" aria-hidden="true" />
                      </span>
                    ) : (
                      <MediaKindThumbIcon attachment={item} />
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        ) : null}

        <DialogFooter className="shrink-0 flex-row flex-wrap items-center justify-between gap-2 border-t border-border pt-3 sm:flex-row sm:justify-between sm:gap-3 sm:pt-4">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
            {onUpdateMetadata ? (
              <RecordAttachmentMetadataPopover
                key={currentAttachmentKey}
                attachment={current}
                draftGeneration={draftGeneration}
                disabled={editMetadataDisabled}
                onOpenChange={setMetadataEditorOpen}
                align="start"
                onSave={(nextMetadata, expectedGeneration) =>
                  onUpdateMetadata(current, nextMetadata, expectedGeneration)
                }
                trigger={
                  <Button type="button" variant="ghost" size="sm" disabled={editMetadataDisabled}>
                    <Tag className="size-3.5" />
                    <span>{parsedMeta.hasAny ? "Edit metadata" : "Add metadata"}</span>
                  </Button>
                }
              />
            ) : null}
            {onRemove && !removeDisabled ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onRemove(current);
                  if (items.length <= 1) {
                    onOpenChange(false);
                  }
                }}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
                Remove
              </Button>
            ) : null}
          </div>

          <div className="flex items-center gap-2">
            <Button asChild variant="outline" size="sm">
              <a
                href={current.contentPath}
                target="_blank"
                rel="noopener noreferrer"
              >
                <ExternalLink className="size-3.5" />
                Open
              </a>
            </Button>
            <Button asChild size="sm">
              <a
                href={current.contentPath}
                download={current.filename}
                target="_blank"
                rel="noopener noreferrer"
              >
                <Download className="size-3.5" />
                Download
              </a>
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
