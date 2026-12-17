import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import {
  Download,
  FileDiff,
  FilePenLine,
  FileText,
  Film,
  History,
  ImageIcon,
  ImageOff,
  Music,
  Paperclip,
  RotateCcw,
  X,
} from "lucide-react";
import type {
  DocumentRevision,
  RecordDocumentRevisionSummary,
  RecordDocumentSummary,
  RecordHydratedAttachment,
} from "@paperclipai/shared";
import { recordsApi } from "@/api/records";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import { MarkdownBody } from "@/components/MarkdownBody";
import {
  MarkdownEditor,
  type MarkdownEditorRef,
  type MentionOption,
} from "@/components/MarkdownEditor";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  stripArtifactThumbnailSize,
  withArtifactThumbnailSize,
} from "@/components/artifacts/thumbnail-url";
import { useResolvedTheme } from "@/context/ThemeContext";
import { queryKeys } from "@/lib/queryKeys";
import { relativeTime } from "@/lib/utils";
import { RecordMediaPreviewDialog } from "./RecordMediaPreviewDialog";
import { formatRecordByteSize } from "./record-utils";
import {
  buildRecordMarkdownImageIndex,
  extractResolvedMarkdownImageAssetIds,
  isRelativeMarkdownImagePath,
  resolveRelativeRecordImage,
  type RecordMarkdownImageCandidate,
} from "./record-markdown-images";

const RECORD_DOCUMENT_CONTENT_CLASS =
  "paperclip-edit-in-place-content min-h-(--sz-220px) text-sm leading-7";

function RecordUnresolvedImagePlaceholder({
  src,
  alt,
  title,
}: {
  src: string;
  alt: string;
  title?: string;
}) {
  return (
    <span
      data-unresolved-markdown-image="true"
      data-unresolved-markdown-image-src={src}
      title={title}
      className="my-2 flex items-start gap-2.5 rounded-md border border-dashed border-border/80 bg-muted/25 px-3 py-2.5 text-xs text-muted-foreground"
    >
      <ImageOff className="mt-0.5 size-4 shrink-0 text-muted-foreground/80" aria-hidden="true" />
      <span className="min-w-0 flex-1 space-y-0.5">
        {alt.trim() ? (
          <span className="block font-medium text-foreground/85">{alt}</span>
        ) : null}
        <span className="block truncate font-mono text-xs text-muted-foreground">
          {src}
        </span>
        <span className="block text-xs text-muted-foreground/80">
          Relative image path — attach a matching image or link an asset record to preview.
        </span>
      </span>
    </span>
  );
}

export interface RecordDocumentDiffRequest {
  leftRevisionNumber?: number | null;
  rightRevisionNumber?: number | null;
  nonce: number;
}

interface RecordDocumentSectionProps {
  companyId?: string;
  recordId: string;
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
  onSaveBody: (nextBody: string, changeSummary: string | null) => void | Promise<void>;
  onRestoreRevision?: (revisionId: string) => void | Promise<void>;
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

function resolveRevisionAuthor(
  revision: RecordDocumentRevisionSummary,
  userLabels?: ReadonlyMap<string, string>,
  agentLabels?: ReadonlyMap<string, string>,
): string {
  if (revision.createdByAgentId) {
    return agentLabels?.get(revision.createdByAgentId) ?? "Agent";
  }
  if (revision.createdByUserId) {
    return userLabels?.get(revision.createdByUserId) ?? "User";
  }
  return "System";
}

function toDocumentDiffRevisions(
  companyId: string,
  revisions: readonly RecordDocumentRevisionSummary[],
): DocumentRevision[] {
  return revisions.map((rev) => ({
    id: rev.id,
    companyId,
    documentId: rev.documentId,
    issueId: rev.documentId,
    key: "notes",
    revisionNumber: rev.revisionNumber,
    title: rev.title,
    format: "markdown" as const,
    body: rev.body ?? "",
    changeSummary: rev.changeSummary,
    createdByAgentId: rev.createdByAgentId,
    createdByUserId: rev.createdByUserId,
    createdByRunId: rev.createdByRunId,
    createdAt: new Date(rev.createdAt),
  }));
}

function RecordDocumentHistoryMenu({
  companyId,
  recordId,
  latestRevNumber,
  userLabels,
  agentLabels,
  pending,
  readOnly,
  externalDiffRequest,
  onRestoreRevision,
}: {
  companyId: string;
  recordId: string;
  latestRevNumber: number;
  userLabels?: ReadonlyMap<string, string>;
  agentLabels?: ReadonlyMap<string, string>;
  pending: boolean;
  readOnly: boolean;
  externalDiffRequest?: RecordDocumentDiffRequest | null;
  onRestoreRevision?: (revisionId: string) => void | Promise<void>;
}) {
  const [historyOpen, setHistoryOpen] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffSelection, setDiffSelection] = useState<{
    left?: number | null;
    right?: number | null;
  }>({});
  const [restoringRevisionId, setRestoringRevisionId] = useState<string | null>(null);

  const revisionsQuery = useInfiniteQuery({
    queryKey: queryKeys.records.documentRevisions(companyId, recordId, false),
    queryFn: ({ pageParam }) =>
      recordsApi.listDocumentRevisions(companyId, recordId, {
        includeBody: false,
        limit: 30,
        cursor: typeof pageParam === "string" ? pageParam : undefined,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (lastPage) => lastPage.nextCursor ?? undefined,
    enabled: historyOpen,
  });

  const revisions = useMemo(
    () => revisionsQuery.data?.pages.flatMap((page) => page.revisions) ?? [],
    [revisionsQuery.data],
  );

  useEffect(() => {
    if (!externalDiffRequest) return;
    setDiffSelection({
      left: externalDiffRequest.leftRevisionNumber ?? null,
      right: externalDiffRequest.rightRevisionNumber ?? null,
    });
    setDiffOpen(true);
  }, [externalDiffRequest]);

  const handleOpenDiff = (leftRev?: number | null, rightRev?: number | null) => {
    setHistoryOpen(false);
    setDiffSelection({ left: leftRev ?? null, right: rightRev ?? null });
    setDiffOpen(true);
  };

  const handleRestore = async (revisionId: string) => {
    if (!onRestoreRevision || restoringRevisionId) return;
    setRestoringRevisionId(revisionId);
    try {
      await onRestoreRevision(revisionId);
      setHistoryOpen(false);
    } finally {
      setRestoringRevisionId(null);
    }
  };

  return (
    <>
      <DropdownMenu open={historyOpen} onOpenChange={setHistoryOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            aria-label="Document history"
            className="font-mono text-xs text-muted-foreground hover:text-foreground"
          >
            <History className="size-3.5" />
            <span>v{latestRevNumber}</span>
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-80 p-1.5">
          <div className="flex items-center justify-between border-b border-border/60 px-2 py-1.5">
            <span className="text-xs font-medium text-foreground">
              Document revisions
            </span>
            {latestRevNumber >= 2 ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => handleOpenDiff(latestRevNumber - 1, latestRevNumber)}
                className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
              >
                <FileDiff className="size-3" />
                Compare
              </Button>
            ) : null}
          </div>

          <div className="max-h-72 overflow-y-auto py-1">
            {revisions.length > 0 ? (
              <>
                <ul className="space-y-0.5">
                  {revisions.map((rev) => {
                    const author = resolveRevisionAuthor(rev, userLabels, agentLabels);
                    const isRestoringThis = restoringRevisionId === rev.id;
                    return (
                      <li
                        key={rev.id}
                        className="flex items-start justify-between gap-2 rounded-md px-2 py-1.5 text-xs hover:bg-muted/50"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono font-medium text-foreground">
                              v{rev.revisionNumber}
                            </span>
                            {rev.isLatest ? (
                              <span className="rounded bg-muted px-1 py-0.5 text-xs font-medium text-muted-foreground">
                                Latest
                              </span>
                            ) : null}
                            <span className="truncate text-muted-foreground">
                              {author}
                            </span>
                            <span className="shrink-0 text-muted-foreground">
                              · {relativeTime(rev.createdAt)}
                            </span>
                          </div>
                          {rev.changeSummary ? (
                            <p className="mt-0.5 truncate text-xs text-muted-foreground">
                              {rev.changeSummary}
                            </p>
                          ) : null}
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {rev.revisionNumber > 1 ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              aria-label={`Diff revision v${rev.revisionNumber}`}
                              onClick={() =>
                                handleOpenDiff(rev.revisionNumber - 1, rev.revisionNumber)
                              }
                              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                              Diff
                            </Button>
                          ) : null}
                          {!rev.isLatest && !readOnly && onRestoreRevision ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="xs"
                              disabled={pending || Boolean(restoringRevisionId)}
                              aria-label={`Restore revision v${rev.revisionNumber}`}
                              onClick={() => void handleRestore(rev.id)}
                              className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground"
                            >
                              <RotateCcw className="size-3" />
                              {isRestoringThis ? "…" : "Restore"}
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {revisionsQuery.hasNextPage ? (
                  <div className="border-t border-border/60 px-2 pt-1.5">
                    <Button
                      type="button"
                      variant="ghost"
                      size="xs"
                      disabled={revisionsQuery.isFetchingNextPage}
                      onClick={() => void revisionsQuery.fetchNextPage()}
                      className="w-full text-xs text-muted-foreground hover:text-foreground"
                    >
                      {revisionsQuery.isFetchingNextPage
                        ? "Loading older revisions…"
                        : "Load older revisions"}
                    </Button>
                  </div>
                ) : null}
              </>
            ) : revisionsQuery.isLoading ? (
              <div className="px-2 py-4 text-center text-xs text-muted-foreground">
                Loading revisions…
              </div>
            ) : revisionsQuery.error ? (
              <div className="px-2 py-4 text-center text-xs text-destructive">
                Could not load revisions.
              </div>
            ) : (
              <div className="px-2 py-4 text-center text-xs text-muted-foreground">
                No revisions yet.
              </div>
            )}
          </div>
        </DropdownMenuContent>
      </DropdownMenu>

      <DocumentDiffModal
        documentKey="notes"
        latestRevisionNumber={latestRevNumber}
        open={diffOpen}
        onOpenChange={setDiffOpen}
        initialLeftRevisionNumber={diffSelection.left}
        initialRightRevisionNumber={diffSelection.right}
        revisionsQueryKey={[
          ...queryKeys.records.documentRevisions(companyId, recordId, true),
          diffSelection.left ?? null,
          diffSelection.right ?? null,
        ]}
        revisionsQueryFn={async () => {
          const collected: RecordDocumentRevisionSummary[] = [];
          let cursor: string | undefined;
          const targetMin =
            diffSelection.left != null && diffSelection.right != null
              ? Math.min(diffSelection.left, diffSelection.right)
              : diffSelection.left ?? diffSelection.right ?? null;

          for (let page = 0; page < 10; page += 1) {
            const res = await recordsApi.listDocumentRevisions(companyId, recordId, {
              includeBody: true,
              limit: 50,
              cursor,
            });
            collected.push(...res.revisions);
            if (!res.nextCursor) break;
            const loadedMin = collected.reduce(
              (min, r) => Math.min(min, r.revisionNumber),
              Number.POSITIVE_INFINITY,
            );
            if (targetMin === null || loadedMin <= targetMin) break;
            cursor = res.nextCursor;
          }
          return toDocumentDiffRevisions(companyId, collected);
        }}
      />
    </>
  );
}

export function RecordDocumentSection({
  companyId,
  recordId,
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
  onSaveBody,
  onRestoreRevision,
  onUploadInlineAttachment,
  onRemoveInlineAttachment,
}: RecordDocumentSectionProps) {
  const theme = useResolvedTheme();
  const savedBody = document?.body ?? body ?? "";
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState(savedBody);
  const [uploadingInline, setUploadingInline] = useState(false);
  const [previewAttachment, setPreviewAttachment] =
    useState<RecordHydratedAttachment | null>(null);
  const editorRef = useRef<MarkdownEditorRef>(null);
  const attachInputRef = useRef<HTMLInputElement | null>(null);

  const activeRecordIdRef = useRef(recordId);

  const canShowHistory = Boolean(
    companyId && document && document.latestRevisionNumber >= 1,
  );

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

  const resolveRecordMarkdownImageSrc = useCallback(
    (src: string): string | null => {
      if (isRelativeMarkdownImagePath(src)) {
        const matched = resolveRelativeRecordImage(src, markdownImageIndex, {
          theme: theme === "dark" ? "dark" : "light",
        });
        if (!matched) return null;
        return withArtifactThumbnailSize(matched.contentPath, 512) ?? matched.contentPath;
      }
      return withArtifactThumbnailSize(src, 512) ?? src;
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

  if (savedBody.trim() || inlineMediaAttachments.length > 0 || canShowHistory) {
    const latestRevNumber = document?.latestRevisionNumber ?? 0;
    const isEmptyNotes = !savedBody.trim() && inlineMediaAttachments.length === 0;
    return (
      <section aria-label="Record notes" className="group/doc space-y-3">
        {!readOnly || canShowHistory ? (
          <div className="flex items-center justify-end gap-1">
            {canShowHistory && companyId ? (
              <RecordDocumentHistoryMenu
                companyId={companyId}
                recordId={recordId}
                latestRevNumber={latestRevNumber}
                userLabels={userLabels}
                agentLabels={agentLabels}
                pending={pending}
                readOnly={readOnly}
                externalDiffRequest={externalDiffRequest}
                onRestoreRevision={onRestoreRevision}
              />
            ) : null}

            {!readOnly && !isEmptyNotes ? (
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
            ) : null}
          </div>
        ) : null}

        {isEmptyNotes && !readOnly ? (
          <button
            type="button"
            onClick={startEditing}
            className="min-h-24 w-full rounded-md px-1.5 py-2 text-left text-sm text-muted-foreground/60 transition-colors hover:bg-muted/25 hover:text-muted-foreground"
          >
            Add notes…
          </button>
        ) : null}

        {savedBody.trim() ? (
          <div className="px-1.5">
            <MarkdownBody
              className="paperclip-edit-in-place-content text-sm leading-7"
              linkIssueReferences
              resolveImageSrc={resolveRecordMarkdownImageSrc}
              renderUnresolvedImage={renderUnresolvedRecordImage}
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
