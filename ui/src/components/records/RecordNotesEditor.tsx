import { useCallback, useMemo, type ReactNode, type Ref } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { RecordDocumentSummary } from "@paperclipai/shared";
import { DocumentSaveNotices, DocumentSaveStatus } from "@/components/DocumentSaveState";
import type { MentionOption } from "@/components/LazyMarkdownEditor";
import { LazyDocumentEditor, type DocumentEditorRef } from "@/components/document-editor/LazyDocumentEditor";
import { useDocumentLinks } from "@/hooks/useDocumentLinks";
import { useDocumentReview } from "@/hooks/useDocumentReview";
import { buildCompanyUserProfileMap } from "@/lib/company-members";
import { applyCompanyPrefix } from "@/lib/company-routes";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { queryKeys } from "@/lib/queryKeys";
import { useActiveCompanyPrefix, useLocation } from "@/lib/router";
import { useCopyToast } from "@/lib/use-copy-action";
import {
  recordAgentsDirectoryQueryOptions,
  recordMembersDirectoryQueryOptions,
} from "@/pages/records/records-queries";
import { RecordDocumentHistoryMenu, type RecordDocumentHistoryMenuProps } from "./RecordDocumentHistoryMenu";
import { useRecordNotes } from "./useRecordNotes";

const DOCUMENT_KEY = "notes";

export interface RecordNotesEditorProps
  extends Omit<RecordDocumentHistoryMenuProps, "latestRevNumber" | "onRestoreRevision"> {
  onRestoreRevision?: (revisionId: string, baseRevisionId: string | null) => void | Promise<void>;
  recordTitle: string;
  document: RecordDocumentSummary | null;
  body: string | null;
  mentions?: MentionOption[];
  autoFocus?: boolean;
  fallback: ReactNode;
  tools?: ReactNode;
  editorRef?: Ref<DocumentEditorRef>;
  resolveMediaSource: (source: string) => string | null;
  onOpenImage: (source: string) => void;
  onUploadImage?: (file: File) => Promise<string>;
  onDropFile?: (file: File) => Promise<void>;
}

export function RecordNotesEditor({
  companyId,
  recordId,
  recordTitle,
  document: notes,
  body,
  readOnly,
  mentions,
  autoFocus,
  fallback,
  tools,
  editorRef,
  resolveMediaSource,
  onOpenImage,
  onUploadImage,
  onDropFile,
  onRestoreRevision,
  ...history
}: RecordNotesEditorProps) {
  const queryClient = useQueryClient();
  const location = useLocation();
  const companyPrefix = useActiveCompanyPrefix();
  const copyToClipboard = useCopyToast();
  const { openHref, resolveHref } = useDocumentLinks();
  const { data: agents } = useQuery(recordAgentsDirectoryQueryOptions(companyId));
  const { data: members } = useQuery(recordMembersDirectoryQueryOptions(companyId));
  const userProfileMap = useMemo(() => buildCompanyUserProfileMap(members?.users), [members?.users]);
  const editor = useRecordNotes({ companyId, recordId, document: notes, body, isReadOnly: readOnly });
  const { flush } = editor;

  const pathname = applyCompanyPrefix(`/databases/item/${recordId}`, companyPrefix);
  const target = useMemo(
    () => ({ kind: "record" as const, companyId, recordId, documentKey: DOCUMENT_KEY as "notes" }),
    [companyId, recordId],
  );
  const review = useDocumentReview({
    companyId,
    target,
    context: { entityId: recordId, params: [{ label: "Record", value: recordTitle }] },
    title: `Notes of ${recordTitle}`,
    getDocument: editor.getDocument,
    refreshDocument: () => queryClient.invalidateQueries({ queryKey: queryKeys.records.detail(companyId, recordId) }),
    agents: agents ?? [],
    userProfileMap,
    defaultAgentId: null,
    linkPathname: pathname,
    changesOwnThreadsOnly: readOnly,
    canSuggest: editor.canEdit || editor.readersCanSuggest,
    acceptSuggestions: editor.canEdit ? editor.acceptSuggestions : undefined,
  });
  const focusTarget = useMemo(() => {
    const parsed = location.pathname === pathname ? parseDocumentAnnotationHash(location.hash) : null;
    if (parsed?.documentKey !== DOCUMENT_KEY || (!parsed.threadId && !parsed.heading)) return null;
    return { threadId: parsed.threadId, commentId: parsed.commentId, heading: parsed.heading ?? null };
  }, [location.hash, location.pathname, pathname]);
  const linkTo = useCallback(
    (heading?: string) =>
      `${window.location.origin}${pathname}${buildDocumentAnnotationHash({ documentKey: DOCUMENT_KEY, threadId: null, commentId: null, heading })}`,
    [pathname],
  );

  return (
    <div
      className="space-y-2"
      onKeyDown={(event) => {
        if ((event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void editor.saveDraft();
        }
      }}
    >
      <DocumentSaveNotices editor={editor} />
      <LazyDocumentEditor
        ref={editorRef}
        value={editor.draftBody}
        onChange={editor.updateDraftBody}
        mode={editor.mode}
        readOnly={!editor.canEdit && !(editor.readersCanSuggest && editor.mode === "suggesting")}
        ariaLabel="Record notes"
        placeholder="Write notes, type / for commands, or drop files…"
        autoFocus={autoFocus}
        fallback={fallback}
        companyId={companyId}
        mentions={mentions}
        openHref={openHref}
        resolveHref={resolveHref}
        headingHref={linkTo}
        resolveMediaSource={resolveMediaSource}
        openImage={(image) => onOpenImage(image.getAttribute("src")!)}
        imageUploadHandler={editor.canEdit ? onUploadImage : undefined}
        onDropFile={editor.canEdit ? onDropFile : undefined}
        review={review}
        onFlush={flush}
        focusTarget={focusTarget}
        documentRef={notes?.documentId}
        live={editor.live}
        chrome={{
          title: "Notes",
          onModeChange: (mode) => void editor.changeMode(mode),
          canEdit: editor.canEdit,
          canSuggest: true,
          readersCanSuggest: editor.readersCanSuggest,
          status: (
            <>
              <DocumentSaveStatus editor={editor} />
              {tools}
              {notes && notes.latestRevisionNumber >= 1 ? (
                <RecordDocumentHistoryMenu
                  {...history}
                  companyId={companyId}
                  recordId={recordId}
                  readOnly={readOnly}
                  latestRevNumber={notes.latestRevisionNumber}
                  onRestoreRevision={onRestoreRevision
                    ? async (revisionId) => {
                      if (await flush()) await onRestoreRevision(revisionId, editor.getDocument().latestRevisionId);
                    }
                    : undefined}
                />
              ) : null}
            </>
          ),
          onCopyLink: () => void copyToClipboard(linkTo(), "Link copied"),
        }}
      />
    </div>
  );
}
