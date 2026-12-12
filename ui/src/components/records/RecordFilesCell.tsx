import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import {
  Download,
  FileText,
  Film,
  Music,
  Paperclip,
  Play,
  Plus,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import type {
  CompanyRecord,
  RecordColumn,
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
import { cn } from "@/lib/utils";
import {
  acceptAttributeForFilesColumn,
  formatRecordByteSize,
  getRecordAttachmentItems,
} from "./record-utils";

export function RecordMediaPreviewDialog({
  attachment,
  open,
  onOpenChange,
  onRemove,
  removeDisabled = false,
}: {
  attachment: RecordHydratedAttachment | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRemove?: (attachment: RecordHydratedAttachment) => void;
  removeDisabled?: boolean;
}) {
  if (!attachment) return null;
  const formattedSize = formatRecordByteSize(attachment.byteSize);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl" aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-baseline gap-2 pr-6 text-base">
            <span className="truncate">{attachment.filename}</span>
            {formattedSize ? (
              <span className="shrink-0 font-mono text-xs font-normal text-muted-foreground">
                {formattedSize}
              </span>
            ) : null}
          </DialogTitle>
        </DialogHeader>

        <div className="flex min-h-40 items-center justify-center rounded-lg border border-border bg-muted/20 p-3">
          {attachment.mediaKind === "image" ? (
            <img
              src={attachment.contentPath}
              alt={attachment.filename}
              className="max-h-96 w-auto max-w-full rounded-md object-contain"
            />
          ) : attachment.mediaKind === "video" ? (
            <video
              src={attachment.contentPath}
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
              aria-label={`Video player for ${attachment.filename}`}
              className="max-h-96 w-full rounded-md bg-muted/40"
            />
          ) : attachment.mediaKind === "audio" ? (
            <audio
              src={attachment.contentPath}
              controls
              aria-label={`Audio player for ${attachment.filename}`}
              className="w-full"
            />
          ) : (
            <div className="flex flex-col items-center gap-2 py-6 text-center">
              {attachment.mediaKind === "document" ? (
                <FileText className="size-8 text-muted-foreground" aria-hidden="true" />
              ) : (
                <Paperclip className="size-8 text-muted-foreground" aria-hidden="true" />
              )}
              <div className="space-y-0.5">
                <p className="text-sm font-medium text-foreground">{attachment.filename}</p>
                <p className="font-mono text-xs text-muted-foreground">
                  {[attachment.contentType, formattedSize].filter(Boolean).join(" · ")}
                </p>
              </div>
            </div>
          )}
        </div>

        <DialogFooter className="flex-row items-center justify-between gap-3 border-t border-border pt-4 sm:flex-row sm:justify-between">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => onOpenChange(false)}
            >
              Close
            </Button>
            {onRemove && !removeDisabled ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => {
                  onRemove(attachment);
                  onOpenChange(false);
                }}
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                <Trash2 className="size-3.5" />
                Remove
              </Button>
            ) : null}
          </div>

          <Button asChild size="sm">
            <a
              href={attachment.contentPath}
              download={attachment.filename}
              target="_blank"
              rel="noopener noreferrer"
            >
              <Download className="size-3.5" />
              Download
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function AttachmentMediaGlyph({
  attachment,
  className,
}: {
  attachment: RecordHydratedAttachment;
  className?: string;
}) {
  const cls = cn("size-3.5 shrink-0 text-muted-foreground", className);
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

export interface RecordFilesCellProps {
  record: CompanyRecord;
  column: RecordColumn;
  variant?: "table" | "detail";
  wrapContent?: boolean;
  showEmptyPlaceholder?: boolean;
  disabled?: boolean;
  uploading?: boolean;
  onUploadFiles?: (
    record: CompanyRecord,
    columnKey: string,
    files: File[],
  ) => void | Promise<void>;
  onRemoveAttachment?: (
    record: CompanyRecord,
    columnKey: string,
    assetId: string,
  ) => void | Promise<void>;
}

export function RecordFilesCell({
  record,
  column,
  variant = "table",
  wrapContent = false,
  showEmptyPlaceholder = false,
  disabled = false,
  uploading = false,
  onUploadFiles,
  onRemoveAttachment,
}: RecordFilesCellProps) {
  const items = getRecordAttachmentItems(record, column);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [previewItem, setPreviewItem] = useState<RecordHydratedAttachment | null>(null);

  const allowMultiple = column.config?.multiple !== false;
  const acceptAttr = acceptAttributeForFilesColumn(column.config?.accept);
  const canUpload = !disabled && Boolean(onUploadFiles);
  const canRemove = !disabled && Boolean(onRemoveAttachment);

  const openFilePicker = () => {
    if (!canUpload) return;
    inputRef.current?.click();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length === 0 || !onUploadFiles) return;
    const filesToSend = allowMultiple ? selected : selected.slice(0, 1);
    void onUploadFiles(record, column.key, filesToSend);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canUpload) return;
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    if (!dragActive) setDragActive(true);
  };

  const handleDragLeave = () => {
    if (dragActive) setDragActive(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canUpload) return;
    if (!event.dataTransfer.types.includes("Files")) return;
    event.preventDefault();
    event.stopPropagation();
    setDragActive(false);
    const dropped = Array.from(event.dataTransfer.files ?? []);
    if (dropped.length === 0 || !onUploadFiles) return;
    const filesToSend = allowMultiple ? dropped : dropped.slice(0, 1);
    void onUploadFiles(record, column.key, filesToSend);
  };

  if (variant === "detail") {
    return (
      <div
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={cn(
          "space-y-1.5 rounded-md px-1.5 py-0.5 transition-colors",
          dragActive && "bg-accent/40 ring-1 ring-ring",
        )}
      >
        <input
          ref={inputRef}
          type="file"
          multiple={allowMultiple}
          accept={acceptAttr}
          aria-label={`Upload files to ${column.name} for ${record.title}`}
          onChange={handleFileInputChange}
          className="sr-only"
        />

        {items.length > 0 ? (
          <div className="flex flex-wrap items-center gap-2">
            {items.map((item) => {
              const sizeText = formatRecordByteSize(item.byteSize);
              return (
                <div
                  key={`${column.id}-${item.assetId}`}
                  className="group/file inline-flex max-w-full items-center gap-2 rounded-md border border-border bg-card p-1.5 pr-2 text-xs transition-colors hover:bg-accent/30"
                >
                  <button
                    type="button"
                    aria-label={`Preview ${item.filename}`}
                    onClick={() => setPreviewItem(item)}
                    className="inline-flex min-w-0 items-center gap-2 text-left"
                  >
                    {item.mediaKind === "image" ? (
                      <img
                        src={item.contentPath}
                        alt=""
                        className="h-9 w-12 shrink-0 rounded border border-border/60 bg-muted/30 object-cover"
                      />
                    ) : item.mediaKind === "video" ? (
                      <span className="flex h-9 w-12 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/40 text-foreground">
                        <Play className="size-3.5" aria-hidden="true" />
                      </span>
                    ) : (
                      <span className="flex size-8 shrink-0 items-center justify-center rounded border border-border/60 bg-muted/30">
                        <AttachmentMediaGlyph attachment={item} className="size-4" />
                      </span>
                    )}
                    <span className="min-w-0">
                      <span className="block max-w-52 truncate font-medium text-foreground">
                        {item.filename}
                      </span>
                      {sizeText ? (
                        <span className="block font-mono text-xs text-muted-foreground">
                          {sizeText}
                        </span>
                      ) : null}
                    </span>
                  </button>

                  {canRemove ? (
                    <button
                      type="button"
                      aria-label={`Remove ${item.filename}`}
                      onClick={() =>
                        void onRemoveAttachment?.(record, column.key, item.assetId)
                      }
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                    >
                      <X className="size-3" />
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        ) : null}

        {canUpload ? (
          <div className="flex items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={uploading}
              aria-label={`Upload file to ${column.name}`}
              onClick={openFilePicker}
              className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
            >
              <Upload className="size-3" />
              <span>{uploading ? "Uploading…" : items.length === 0 ? "Upload file" : "Add file"}</span>
            </Button>
          </div>
        ) : items.length === 0 && showEmptyPlaceholder ? (
          <span className="text-xs text-muted-foreground/50">Empty</span>
        ) : null}

        <RecordMediaPreviewDialog
          attachment={previewItem}
          open={Boolean(previewItem)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPreviewItem(null);
          }}
          onRemove={
            canRemove
              ? (att) => void onRemoveAttachment?.(record, column.key, att.assetId)
              : undefined
          }
          removeDisabled={disabled}
        />
      </div>
    );
  }

  const shown = wrapContent ? items : items.slice(0, 2);
  const overflow = items.length - shown.length;

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={cn(
        "group/files flex min-h-6 w-full items-center gap-1.5 rounded px-1.5 py-0.5 transition-colors",
        wrapContent ? "flex-wrap" : "flex-nowrap overflow-hidden whitespace-nowrap",
        canUpload && items.length === 0 && "hover:bg-muted/50",
        dragActive && "bg-accent/40 ring-1 ring-ring",
      )}
    >
      <input
        ref={inputRef}
        type="file"
        multiple={allowMultiple}
        accept={acceptAttr}
        aria-label={`Upload files to ${column.name} for ${record.title}`}
        onChange={handleFileInputChange}
        className="sr-only"
      />

      {items.length === 0 ? (
        canUpload ? (
          <button
            type="button"
            disabled={uploading}
            aria-label={`Add file to ${column.name} for ${record.title}`}
            onClick={openFilePicker}
            className="flex min-h-5 w-full items-center gap-1 text-left text-xs text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100 group-hover/files:opacity-100 focus-visible:opacity-100"
          >
            <Plus className="size-3 shrink-0" />
            <span>{uploading ? "Uploading…" : "Upload"}</span>
          </button>
        ) : showEmptyPlaceholder ? (
          <span className="text-xs text-muted-foreground/50">Empty</span>
        ) : null
      ) : (
        <>
          {shown.map((item) => (
            <span
              key={`${column.id}-${item.assetId}`}
              className="group/chip inline-flex max-w-44 items-center gap-1 rounded border border-border/70 bg-muted/35 px-1.5 py-0.5 text-xs text-foreground transition-colors hover:bg-accent/60"
            >
              <button
                type="button"
                aria-label={`Preview ${item.filename}`}
                onClick={(e) => {
                  e.stopPropagation();
                  setPreviewItem(item);
                }}
                className="inline-flex min-w-0 items-center gap-1.5 text-left"
              >
                {item.mediaKind === "image" ? (
                  <img
                    src={item.contentPath}
                    alt=""
                    className="size-4 shrink-0 rounded-xs object-cover"
                  />
                ) : (
                  <AttachmentMediaGlyph attachment={item} className="size-3" />
                )}
                <span className="truncate">{item.filename}</span>
              </button>

              {canRemove ? (
                <button
                  type="button"
                  aria-label={`Remove ${item.filename}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    void onRemoveAttachment?.(record, column.key, item.assetId);
                  }}
                  className="hidden size-3.5 shrink-0 items-center justify-center rounded-xs text-muted-foreground group-hover/chip:inline-flex hover:text-foreground focus-visible:inline-flex"
                >
                  <X className="size-2.5" />
                </button>
              ) : null}
            </span>
          ))}

          {overflow > 0 ? (
            <span className="shrink-0 font-mono text-xs text-muted-foreground">
              +{overflow}
            </span>
          ) : null}

          {canUpload && (allowMultiple || items.length === 0) ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              disabled={uploading}
              aria-label={`Add file to ${column.name} for ${record.title}`}
              onClick={(e) => {
                e.stopPropagation();
                openFilePicker();
              }}
              className="shrink-0 opacity-0 transition-opacity group-hover:opacity-100 group-hover/files:opacity-100 focus-visible:opacity-100"
            >
              <Plus className="size-3" />
            </Button>
          ) : null}
        </>
      )}

      <RecordMediaPreviewDialog
        attachment={previewItem}
        open={Boolean(previewItem)}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setPreviewItem(null);
        }}
        onRemove={
          canRemove
            ? (att) => void onRemoveAttachment?.(record, column.key, att.assetId)
            : undefined
        }
        removeDisabled={disabled}
      />
    </div>
  );
}
