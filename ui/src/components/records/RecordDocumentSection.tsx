import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  Download,
  FilePenLine,
  FileText,
  Film,
  ImageIcon,
  Music,
  Paperclip,
  X,
} from "lucide-react";
import type {
  RecordDocumentSummary,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { MarkdownBody } from "@/components/MarkdownBody";
import {
  MarkdownEditor,
  type MarkdownEditorRef,
  type MentionOption,
} from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import {
  stripArtifactThumbnailSize,
  withArtifactThumbnailSize,
} from "@/components/artifacts/thumbnail-url";
import { RecordMediaPreviewDialog } from "./RecordMediaPreviewDialog";
import { formatRecordByteSize } from "./record-utils";

const RECORD_DOCUMENT_CONTENT_CLASS =
  "paperclip-edit-in-place-content min-h-(--sz-220px) text-sm leading-7";

function resolveRecordMarkdownImageSrc(src: string): string {
  return withArtifactThumbnailSize(src, 512) ?? src;
}

interface RecordDocumentSectionProps {
  recordId: string;
  body: string | null;
  document: RecordDocumentSummary | null;
  attachments?: readonly RecordHydratedAttachment[];
  mentions?: MentionOption[];
  pending?: boolean;
  readOnly?: boolean;
  onSaveBody: (nextBody: string, changeSummary: string | null) => void | Promise<void>;
  onUploadInlineAttachment?: (file: File) => Promise<RecordHydratedAttachment>;
  onRemoveInlineAttachment?: (assetId: string) => void | Promise<void>;
}

function seekInitialVideoFrame(video: HTMLVideoElement) {
  try {
    if (video.currentTime === 0) {
      video.currentTime = 0.25;
    }
  } catch {
    // Ignore seek errors on synthetic test streams.
  }
}

function InlineAttachmentGlyph({ mediaKind }: { mediaKind: RecordHydratedAttachment["mediaKind"] }) {
  const cls = "size-4 shrink-0 text-muted-foreground";
  switch (mediaKind) {
    case "video":
      return <Film className={cls} aria-hidden="true" />;
    case "audio":
      return <Music className={cls} aria-hidden="true" />;
    case "image":
      return <ImageIcon className={cls} aria-hidden="true" />;
    case "document":
      return <FileText className={cls} aria-hidden="true" />;
    default:
      return <Paperclip className={cls} aria-hidden="true" />;
  }
}

function InlineAttachmentMetaRow({
  attachment,
  sizeLabel,
  canRemove,
  onPreview,
  onRemove,
}: {
  attachment: RecordHydratedAttachment;
  sizeLabel: string | null;
  canRemove: boolean;
  onPreview?: () => void;
  onRemove?: () => void;
}) {
  const labelContent = (
    <>
      <InlineAttachmentGlyph mediaKind={attachment.mediaKind} />
      <span className="truncate font-medium text-foreground">{attachment.filename}</span>
      {sizeLabel ? (
        <span className="shrink-0 font-mono text-muted-foreground">{sizeLabel}</span>
      ) : null}
    </>
  );

  return (
    <div className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
      {onPreview ? (
        <button
          type="button"
          aria-label={`Preview ${attachment.filename}`}
          onClick={onPreview}
          className="flex min-w-0 flex-1 items-center gap-2.5 text-left"
        >
          {labelContent}
        </button>
      ) : (
        <div className="flex min-w-0 flex-1 items-center gap-2.5">{labelContent}</div>
      )}

      <div className="flex shrink-0 items-center gap-1">
        <a
          href={attachment.contentPath}
          download={attachment.filename}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Download ${attachment.filename}`}
          className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
        >
          <Download className="size-3.5" />
          <span>Download</span>
        </a>
        {canRemove && onRemove ? (
          <button
            type="button"
            aria-label={`Remove ${attachment.filename}`}
            onClick={onRemove}
            className="inline-flex size-6 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
          >
            <X className="size-3.5" />
          </button>
        ) : null}
      </div>
    </div>
  );
}

export function RecordDocumentSection({
  recordId,
  body,
  document,
  attachments = [],
  mentions,
  pending = false,
  readOnly = false,
  onSaveBody,
  onUploadInlineAttachment,
  onRemoveInlineAttachment,
}: RecordDocumentSectionProps) {
  const savedBody = document?.body ?? body ?? "";
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState(savedBody);
  const [uploadingInline, setUploadingInline] = useState(false);
  const [previewAttachment, setPreviewAttachment] =
    useState<RecordHydratedAttachment | null>(null);
  const editorRef = useRef<MarkdownEditorRef>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);

  const activeRecordIdRef = useRef(recordId);

  useEffect(() => {
    if (activeRecordIdRef.current !== recordId) {
      activeRecordIdRef.current = recordId;
      setEditing(false);
      setDraftBody(savedBody);
      return;
    }
    if (!editing) {
      setDraftBody(savedBody);
    }
  }, [editing, recordId, savedBody]);

  useEffect(() => {
    if (!editing) return;
    const frame = requestAnimationFrame(() => {
      editorRef.current?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  const attachmentByContentPath = useMemo(() => {
    const map = new Map<string, RecordHydratedAttachment>();
    for (const att of attachments) {
      map.set(att.contentPath, att);
    }
    return map;
  }, [attachments]);

  /**
   * Unified notes gallery list: all unique attachments bound to the page
   * (`columnId === null`) or explicitly referenced in `savedBody`.
   */
  const notesGalleryAttachments = useMemo(() => {
    const seen = new Set<string>();
    const items: RecordHydratedAttachment[] = [];
    for (const att of attachments) {
      const referencedInBody = savedBody.includes(att.contentPath);
      const isPageLevel = att.columnId === null;
      if (!isPageLevel && !referencedInBody) continue;
      if (seen.has(att.assetId)) continue;
      seen.add(att.assetId);
      items.push(att);
    }
    return items;
  }, [attachments, savedBody]);

  /**
   * Inline note media embeds to render below/with the Markdown prose:
   * excludes images already rendered inline via `![...](path)` in `savedBody`.
   */
  const inlineMediaAttachments = useMemo(
    () =>
      notesGalleryAttachments.filter(
        (att) => !(att.mediaKind === "image" && savedBody.includes(att.contentPath)),
      ),
    [notesGalleryAttachments, savedBody],
  );

  const handleCancel = () => {
    setDraftBody(savedBody);
    setEditing(false);
  };

  const handleSave = async () => {
    try {
      await onSaveBody(draftBody, null);
      setEditing(false);
    } catch {
      // Keep the active draft open so failed saves or 409 conflicts never discard user edits.
    }
  };

  const startEditing = () => {
    setDraftBody(savedBody);
    setEditing(true);
  };

  const handleAttachFileSelection = async (event: ChangeEvent<HTMLInputElement>) => {
    const selected = Array.from(event.target.files ?? []);
    event.target.value = "";
    if (selected.length === 0 || !onUploadInlineAttachment) return;
    setUploadingInline(true);
    try {
      for (const file of selected) {
        const uploaded = await onUploadInlineAttachment(file);
        if (uploaded.mediaKind === "image") {
          const safeName = uploaded.filename.replace(/[[\]]/g, "") || "Image";
          const snippet = `\n\n![${safeName}](${uploaded.contentPath})\n`;
          if (editorRef.current) {
            editorRef.current.insertMarkdown(snippet);
          } else {
            setDraftBody((prev) => `${prev}${snippet}`);
          }
        }
      }
    } finally {
      setUploadingInline(false);
    }
  };

  const handleDropNonImageFile = async (file: File) => {
    if (!onUploadInlineAttachment) return;
    setUploadingInline(true);
    try {
      await onUploadInlineAttachment(file);
    } finally {
      setUploadingInline(false);
    }
  };

  const handleImageClick = (src: string) => {
    const normalizedSrc = stripArtifactThumbnailSize(src);
    const matched =
      attachmentByContentPath.get(src) ??
      attachmentByContentPath.get(normalizedSrc);
    if (matched) {
      setPreviewAttachment(matched);
      return;
    }
    const filenameSegment = normalizedSrc.split(/[?#]/, 1)[0]?.split("/").pop();
    setPreviewAttachment({
      id: normalizedSrc,
      assetId: normalizedSrc,
      columnId: null,
      filename: filenameSegment || "Image",
      contentType: "image/png",
      byteSize: 0,
      mediaKind: "image",
      contentPath: normalizedSrc,
      createdAt: "",
    });
  };

  if (editing) {
    return (
      <section
        aria-label="Record notes editor"
        className="space-y-3"
        onKeyDown={(event) => {
          if (event.key === "Escape" && draftBody === savedBody) {
            event.preventDefault();
            handleCancel();
          }
        }}
      >
        <input
          ref={attachInputRef}
          type="file"
          multiple
          aria-label="Attach file to notes"
          onChange={(e) => void handleAttachFileSelection(e)}
          className="sr-only"
        />

        <div className="rounded-md px-1.5 py-1">
          <MarkdownEditor
            ref={editorRef}
            value={draftBody}
            onChange={setDraftBody}
            ariaLabel="Record document Markdown body"
            placeholder="Write notes, or drop images, videos, and files…"
            bordered={false}
            className="bg-transparent"
            contentClassName={RECORD_DOCUMENT_CONTENT_CLASS}
            mentions={mentions}
            imageUploadHandler={
              onUploadInlineAttachment
                ? async (file) => {
                    setUploadingInline(true);
                    try {
                      const uploaded = await onUploadInlineAttachment(file);
                      return uploaded.contentPath;
                    } finally {
                      setUploadingInline(false);
                    }
                  }
                : undefined
            }
            onDropFile={onUploadInlineAttachment ? handleDropNonImageFile : undefined}
            onSubmit={handleSave}
          />
        </div>

        {inlineMediaAttachments.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 px-1.5">
            {inlineMediaAttachments.map((att) => (
              <span
                key={att.assetId}
                className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/35 px-2 py-1 text-xs text-foreground"
              >
                <Paperclip className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="max-w-48 truncate">{att.filename}</span>
                {onRemoveInlineAttachment && att.columnId === null ? (
                  <button
                    type="button"
                    aria-label={`Remove ${att.filename}`}
                    onClick={() => void onRemoveInlineAttachment(att.assetId)}
                    className="inline-flex size-4 items-center justify-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
                  >
                    <X className="size-3" />
                  </button>
                ) : null}
              </span>
            ))}
          </div>
        ) : null}

        <div className="flex items-center justify-between gap-3 border-t border-border/60 pt-3">
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={pending || uploadingInline}
              onClick={handleCancel}
            >
              Cancel
            </Button>
            {onUploadInlineAttachment ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={pending || uploadingInline}
                aria-label="Attach file"
                onClick={() => attachInputRef.current?.click()}
              >
                <Paperclip className="size-3.5" />
                <span>{uploadingInline ? "Uploading…" : "Attach"}</span>
              </Button>
            ) : null}
          </div>

          <Button
            type="button"
            size="sm"
            disabled={pending || uploadingInline}
            onClick={handleSave}
          >
            {pending ? "Saving…" : "Save"}
          </Button>
        </div>
      </section>
    );
  }

  if (savedBody.trim() || inlineMediaAttachments.length > 0) {
    return (
      <section aria-label="Record notes" className="group/doc space-y-3">
        {!readOnly ? (
          <div className="flex items-center justify-end">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-label="Edit notes"
              onClick={startEditing}
              className="text-muted-foreground hover:text-foreground"
            >
              <FilePenLine className="size-3.5" />
              Edit
            </Button>
          </div>
        ) : null}

        {savedBody.trim() ? (
          <div className="px-1.5">
            <MarkdownBody
              className="paperclip-edit-in-place-content text-sm leading-7"
              linkIssueReferences
              resolveImageSrc={resolveRecordMarkdownImageSrc}
              onImageClick={handleImageClick}
            >
              {savedBody}
            </MarkdownBody>
          </div>
        ) : null}

        {inlineMediaAttachments.length > 0 ? (
          <div className="space-y-2.5 px-1.5" aria-label="Attached media and files">
            {inlineMediaAttachments.map((att) => {
              const sizeLabel = formatRecordByteSize(att.byteSize);
              const canRemove = Boolean(
                !readOnly && onRemoveInlineAttachment && att.columnId === null,
              );
              const handleRemove = canRemove
                ? () => void onRemoveInlineAttachment?.(att.assetId)
                : undefined;

              if (att.mediaKind === "video") {
                return (
                  <figure
                    key={att.assetId}
                    className="overflow-hidden rounded-lg border border-border bg-card"
                  >
                    <video
                      src={att.contentPath}
                      controls
                      playsInline
                      preload="auto"
                      onLoadedMetadata={(e) => seekInitialVideoFrame(e.currentTarget)}
                      aria-label={`Video player for ${att.filename}`}
                      className="block max-h-96 w-full bg-muted/30"
                    />
                    <figcaption className="border-t border-border/60">
                      <InlineAttachmentMetaRow
                        attachment={att}
                        sizeLabel={sizeLabel}
                        canRemove={canRemove}
                        onRemove={handleRemove}
                      />
                    </figcaption>
                  </figure>
                );
              }

              if (att.mediaKind === "image") {
                return (
                  <figure
                    key={att.assetId}
                    className="overflow-hidden rounded-lg border border-border bg-card"
                  >
                    <button
                      type="button"
                      aria-label={`Preview ${att.filename}`}
                      onClick={() => setPreviewAttachment(att)}
                      className="block w-full bg-muted/20 p-2"
                    >
                      <img
                        src={withArtifactThumbnailSize(att.contentPath, 512) ?? att.contentPath}
                        alt={att.filename}
                        loading="lazy"
                        decoding="async"
                        className="mx-auto max-h-80 w-auto max-w-full rounded object-contain"
                      />
                    </button>
                    <figcaption className="border-t border-border/60">
                      <InlineAttachmentMetaRow
                        attachment={att}
                        sizeLabel={sizeLabel}
                        canRemove={canRemove}
                        onPreview={() => setPreviewAttachment(att)}
                        onRemove={handleRemove}
                      />
                    </figcaption>
                  </figure>
                );
              }

              if (att.mediaKind === "audio") {
                return (
                  <figure
                    key={att.assetId}
                    className="overflow-hidden rounded-lg border border-border bg-card"
                  >
                    <div className="p-3">
                      <audio
                        src={att.contentPath}
                        controls
                        aria-label={`Audio player for ${att.filename}`}
                        className="w-full"
                      />
                    </div>
                    <figcaption className="border-t border-border/60">
                      <InlineAttachmentMetaRow
                        attachment={att}
                        sizeLabel={sizeLabel}
                        canRemove={canRemove}
                        onRemove={handleRemove}
                      />
                    </figcaption>
                  </figure>
                );
              }

              return (
                <div
                  key={att.assetId}
                  className="rounded-lg border border-border bg-card transition-colors hover:bg-accent/25"
                >
                  <InlineAttachmentMetaRow
                    attachment={att}
                    sizeLabel={sizeLabel}
                    canRemove={canRemove}
                    onPreview={() => setPreviewAttachment(att)}
                    onRemove={handleRemove}
                  />
                </div>
              );
            })}
          </div>
        ) : null}

        <RecordMediaPreviewDialog
          {...(() => {
            if (!previewAttachment) {
              return { attachment: null };
            }
            const galleryIdx = notesGalleryAttachments.findIndex(
              (item) => item.assetId === previewAttachment.assetId,
            );
            if (galleryIdx >= 0) {
              return {
                attachments: notesGalleryAttachments,
                initialIndex: galleryIdx,
                contextLabel: "Attachments",
              };
            }
            return { attachment: previewAttachment };
          })()}
          open={Boolean(previewAttachment)}
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setPreviewAttachment(null);
          }}
        />
      </section>
    );
  }

  if (readOnly) {
    return null;
  }

  return (
    <section aria-label="Record notes">
      <button
        type="button"
        onClick={startEditing}
        className="min-h-24 w-full rounded-md px-1.5 py-2 text-left text-sm text-muted-foreground/60 transition-colors hover:bg-muted/25 hover:text-muted-foreground"
      >
        Add notes…
      </button>
    </section>
  );
}
