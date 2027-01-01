import { useCallback, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
  Download,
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
import type { DocumentEditorRef } from "@/components/document-editor/LazyDocumentEditor";
import type { MentionOption } from "@/components/LazyMarkdownEditor";
import { Button } from "@/components/ui/button";
import {
  stripArtifactThumbnailSize,
  withArtifactThumbnailSize,
} from "@/components/artifacts/thumbnail-url";
import { useResolvedTheme } from "@/context/ThemeContext";
import type { RecordDocumentDiffRequest } from "./RecordDocumentHistoryMenu";
import { RecordMediaPreviewDialog } from "./RecordMediaPreviewDialog";
import { RecordNotesEditor } from "./RecordNotesEditor";
import { RecordUnresolvedImagePlaceholder } from "./RecordUnresolvedImagePlaceholder";
import { formatRecordByteSize } from "./record-utils";
import {
  buildRecordMarkdownImageIndex,
  extractResolvedMarkdownImageAssetIds,
  isRelativeMarkdownImagePath,
  resolveRelativeRecordImage,
  type RecordMarkdownImageCandidate,
} from "./record-markdown-images";

interface RecordDocumentSectionProps {
  companyId: string;
  recordId: string;
  recordTitle: string;
  body: string | null;
  document: RecordDocumentSummary | null;
  attachments?: readonly RecordHydratedAttachment[];
  relatedImageCandidates?: readonly RecordMarkdownImageCandidate[];
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  mentions?: MentionOption[];
  pending?: boolean;
  readOnly?: boolean;
  externalDiffRequest?: RecordDocumentDiffRequest | null;
  onRestoreRevision?: (revisionId: string, baseRevisionId: string | null) => void | Promise<void>;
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
  companyId,
  recordId,
  recordTitle,
  body,
  document,
  attachments = [],
  relatedImageCandidates = [],
  userLabels,
  agentLabels,
  mentions,
  pending = false,
  readOnly = false,
  externalDiffRequest,
  onRestoreRevision,
  onUploadInlineAttachment,
  onRemoveInlineAttachment,
}: RecordDocumentSectionProps) {
  const theme = useResolvedTheme();
  const savedBody = document?.body ?? body ?? "";
  const [startedRecordId, setStartedRecordId] = useState<string | null>(null);
  const [uploadingInline, setUploadingInline] = useState(false);
  const [previewAttachment, setPreviewAttachment] =
    useState<RecordHydratedAttachment | null>(null);
  const editorRef = useRef<DocumentEditorRef>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);

  const markdownImageIndex = useMemo(
    () => buildRecordMarkdownImageIndex(attachments, relatedImageCandidates),
    [attachments, relatedImageCandidates],
  );

  const attachmentByContentPath = useMemo(() => {
    const map = new Map<string, RecordHydratedAttachment>(markdownImageIndex.byContentPath);
    for (const att of attachments) {
      map.set(att.contentPath, att);
    }
    return map;
  }, [attachments, markdownImageIndex]);

  const resolveMediaSource = useCallback(
    (src: string): string | null => {
      if (isRelativeMarkdownImagePath(src)) {
        const matched = resolveRelativeRecordImage(src, markdownImageIndex, {
          theme: theme === "dark" ? "dark" : "light",
        });
        return matched?.contentPath ?? null;
      }
      return src;
    },
    [markdownImageIndex, theme],
  );

  const renderUnresolvedRecordImage = useCallback(
    ({ src, alt, title }: { src: string; alt: string; title?: string }) => {
      if (!isRelativeMarkdownImagePath(src)) return null;
      return <RecordUnresolvedImagePlaceholder src={src} alt={alt} title={title} />;
    },
    [],
  );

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

  const resolvedInlineAssetIds = useMemo(
    () =>
      extractResolvedMarkdownImageAssetIds(savedBody, markdownImageIndex, {
        theme: theme === "dark" ? "dark" : "light",
      }),
    [markdownImageIndex, savedBody, theme],
  );

  /**
   * Inline note media embeds to render below/with the Markdown prose:
   * excludes images already rendered inline via `![...](path)` in `savedBody`
   * (whether referenced by canonical contentPath or resolved relative path).
   */
  const inlineMediaAttachments = useMemo(
    () =>
      notesGalleryAttachments.filter(
        (att) =>
          !(
            att.mediaKind === "image" &&
            (savedBody.includes(att.contentPath) || resolvedInlineAssetIds.has(att.assetId))
          ),
      ),
    [notesGalleryAttachments, resolvedInlineAssetIds, savedBody],
  );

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
          editorRef.current?.insertMarkdown(snippet);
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

  const uploadImage = async (file: File) => {
    setUploadingInline(true);
    try {
      return (await onUploadInlineAttachment!(file)).contentPath;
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

  const isStarted = startedRecordId === recordId;
  if (document || savedBody.trim() || inlineMediaAttachments.length > 0 || isStarted) {
    return (
      <section aria-label="Record notes" className="space-y-3">
        <input
          ref={attachInputRef}
          type="file"
          multiple
          aria-label="Attach file to notes"
          onChange={(e) => void handleAttachFileSelection(e)}
          className="sr-only"
          tabIndex={-1}
        />
        <RecordNotesEditor
          key={recordId}
          companyId={companyId}
          recordId={recordId}
          recordTitle={recordTitle}
          document={document}
          body={body}
          readOnly={readOnly}
          pending={pending}
          userLabels={userLabels}
          agentLabels={agentLabels}
          mentions={mentions}
          externalDiffRequest={externalDiffRequest}
          onRestoreRevision={onRestoreRevision}
          autoFocus={isStarted}
          editorRef={editorRef}
          resolveMediaSource={resolveMediaSource}
          onOpenImage={handleImageClick}
          onUploadImage={onUploadInlineAttachment ? uploadImage : undefined}
          onDropFile={onUploadInlineAttachment ? handleDropNonImageFile : undefined}
          fallback={
            <div className="px-1.5">
              <MarkdownBody
                replayContent="work"
                className="paperclip-edit-in-place-content text-sm leading-7"
                linkIssueReferences
                resolveImageSrc={(src) => {
                  const source = resolveMediaSource(src);
                  return source && (withArtifactThumbnailSize(source, 512) ?? source);
                }}
                renderUnresolvedImage={renderUnresolvedRecordImage}
                onImageClick={handleImageClick}
              >
                {savedBody}
              </MarkdownBody>
            </div>
          }
          tools={!readOnly && onUploadInlineAttachment ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={uploadingInline}
              aria-label="Attach file"
              title="Attach file"
              className="text-muted-foreground hover:text-foreground"
              onClick={() => attachInputRef.current?.click()}
            >
              <Paperclip className="size-3.5" />
              {uploadingInline ? "Uploading…" : null}
            </Button>
          ) : null}
        />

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
        onClick={() => setStartedRecordId(recordId)}
        className="min-h-24 w-full rounded-md px-1.5 py-2 text-left text-sm text-muted-foreground/60 transition-colors hover:bg-muted/25 hover:text-muted-foreground"
      >
        Add notes…
      </button>
    </section>
  );
}
