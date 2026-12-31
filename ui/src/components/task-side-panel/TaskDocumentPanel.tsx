import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocumentRevision, ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { ArrowUpRight, FileQuestion, Loader2 } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import { DocumentModePicker } from "@/components/DocumentModePicker";
import {
  DocumentHistoricalPreviewBanner,
  DocumentRevisionPicker,
  type DocumentRevisionActorMaps,
} from "@/components/DocumentRevisionControls";
import { DocumentAnnotationsCountChip, IssueDocumentAnnotations } from "@/components/IssueDocumentAnnotations";
import { DocumentMarkdownBody } from "@/components/DocumentMarkdownBody";
import { LazyMarkdownEditor, loadMarkdownEditor } from "@/components/LazyMarkdownEditor";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { TaskPanelPeekContext } from "@/context/TaskPanelPeekContext";
import { deriveDocumentRevisionState } from "@/lib/document-revisions";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { uiStyle } from "@/lib/ui-refresh";
import { useDocumentTabEditor } from "./useDocumentTabEditor";

type HeadingNode = { type: string; value?: string; children?: HeadingNode[] };

type RevisionSelection =
  | { mode: "initial" }
  | { mode: "latest" }
  | { mode: "revision"; revisionId: string };

function headingText(node: HeadingNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value ?? "";
  if (node.type === "break") return " ";
  return node.children?.map(headingText).join("") ?? "";
}

function startsWithMatchingHeading(body: string, title: string): boolean {
  if (!body || !title) return false;
  const first = fromMarkdown(body).children.find((node) =>
    node.type !== "definition" && !(node.type === "html" && /^<!--[\s\S]*-->$/.test(node.value.trim())),
  );
  const normalize = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase();
  return first?.type === "heading" && normalize(headingText(first)) === normalize(title);
}

function projectRevisionAsDocument(
  current: IssueDocument,
  revision: Pick<DocumentRevision | ExactDocumentRevision, "id" | "revisionNumber" | "title" | "format" | "body" | "createdAt">,
): IssueDocument {
  return {
    ...current,
    title: revision.title,
    body: revision.body,
    format: revision.format,
    latestRevisionId: revision.id,
    latestRevisionNumber: revision.revisionNumber,
    updatedAt: revision.createdAt,
  };
}

export function TaskDocumentSourceLink({ taskRef }: { taskRef: string }) {
  return (
    <TaskPanelPeekContext.Provider value={null}>
      <Link to={createIssueDetailPath(encodeURIComponent(taskRef))} disableIssueQuicklook
        className="inline-flex w-fit items-center gap-1.5 rounded-sm text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        Open source task <ArrowUpRight className="size-4" aria-hidden />
      </Link>
    </TaskPanelPeekContext.Provider>
  );
}

export function TaskDocumentPanel({
  companyId,
  issueId,
  documentKey,
  initialDocument,
  revisionId,
  revisionNumber,
  documentIssueId,
  currentIssueId = issueId,
  agentMap,
  userProfileMap,
  isolateUrl = false,
  locationHash: locationHashOverride,
  annotationLinkPathname,
}: {
  companyId?: string;
  issueId: string;
  documentKey: string;
  initialDocument?: IssueDocument;
  revisionId?: string;
  revisionNumber?: number;
  documentIssueId?: string;
  currentIssueId?: string;
  agentMap?: DocumentRevisionActorMaps["agentMap"];
  userProfileMap?: DocumentRevisionActorMaps["userProfileMap"];
  /** Keep URL/hash untouched when rendered inside an embedded right-panel task view. */
  isolateUrl?: boolean;
  /** Local annotation hash to focus a thread/comment without reading or mutating the center URL. */
  locationHash?: string;
  /** Owning task route pathname for copying annotation links when embedded in a right panel. */
  annotationLinkPathname?: string;
}) {
  const location = useLocation();
  const queryClient = useQueryClient();
  const [annotationPanelOpen, setAnnotationPanelOpen] = useState(false);
  const [revisionMenuOpen, setRevisionMenuOpen] = useState(false);
  const [diffModalOpen, setDiffModalOpen] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [selection, setSelection] = useState<RevisionSelection>({ mode: "initial" });
  const activeTargetRef = useRef({ issueId, documentKey });
  activeTargetRef.current = { issueId, documentKey };

  useEffect(() => {
    setSelection({ mode: "initial" });
    setRestoreError(null);
  }, [issueId, documentKey, revisionId, revisionNumber]);

  const currentDocQuery = useQuery<IssueDocument | null>({
    queryKey: [
      ...queryKeys.issues.documents(issueId),
      documentKey,
      ...(documentIssueId && companyId ? ["company", companyId] : []),
    ],
    queryFn: async () => {
      try {
        const current = await issuesApi.getDocument(issueId, documentKey);
        if (companyId && current.companyId !== companyId) return null;
        return current;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    initialData: initialDocument,
  });

  const needsPinnedRevision = selection.mode === "initial" && Boolean(revisionId);
  const pinnedRevisionQuery = useQuery<ExactDocumentRevision | null>({
    queryKey: [
      ...queryKeys.issues.documents(issueId),
      documentKey,
      "revision",
      revisionId ?? "",
      ...(documentIssueId && companyId ? ["company", companyId] : []),
    ],
    queryFn: async () => {
      if (!revisionId) return null;
      try {
        return await issuesApi.getDocumentRevision(issueId, documentKey, revisionId);
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: needsPinnedRevision && Boolean(currentDocQuery.data),
  });

  const needsRevisionList =
    revisionMenuOpen ||
    (selection.mode === "initial" && revisionNumber != null && !revisionId) ||
    selection.mode === "revision";

  const revisionsQuery = useQuery<DocumentRevision[]>({
    queryKey: queryKeys.issues.documentRevisions(issueId, documentKey),
    queryFn: () => issuesApi.listDocumentRevisions(issueId, documentKey),
    enabled: needsRevisionList && Boolean(currentDocQuery.data),
  });

  const restoreMutation = useMutation({
    mutationFn: (vars: {
      targetIssueId: string;
      targetDocumentKey: string;
      targetCompanyId?: string;
      targetDocumentIssueId?: string;
      targetRevisionId: string;
    }) =>
      issuesApi.restoreDocumentRevision(vars.targetIssueId, vars.targetDocumentKey, vars.targetRevisionId),
    onSuccess: (restored, vars) => {
      queryClient.setQueryData<IssueDocument | null>(
        [
          ...queryKeys.issues.documents(vars.targetIssueId),
          vars.targetDocumentKey,
          ...(vars.targetDocumentIssueId && vars.targetCompanyId ? ["company", vars.targetCompanyId] : []),
        ],
        restored,
      );
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(vars.targetIssueId) });
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(vars.targetIssueId) });
      void queryClient.invalidateQueries({
        queryKey: queryKeys.issues.documentRevisions(vars.targetIssueId, vars.targetDocumentKey),
      });
      if (
        activeTargetRef.current.issueId === vars.targetIssueId &&
        activeTargetRef.current.documentKey === vars.targetDocumentKey
      ) {
        setRestoreError(null);
        setSelection({ mode: "latest" });
      }
    },
    onError: (error, vars) => {
      if (
        activeTargetRef.current.issueId === vars.targetIssueId &&
        activeTargetRef.current.documentKey === vars.targetDocumentKey
      ) {
        setRestoreError(describeError(error, { action: "restore the revision" }).body);
      }
    },
  });

  const currentView = useQueryView(currentDocQuery);
  const pinnedView = useQueryView(pinnedRevisionQuery);
  const revisionsView = useQueryView(revisionsQuery);
  const currentDoc = currentDocQuery.data ?? null;

  const revisionState = useMemo(
    () => (currentDoc ? deriveDocumentRevisionState(currentDoc, revisionsQuery.data ?? []) : null),
    [currentDoc, revisionsQuery.data],
  );

  const selectedHistoricalRevision = useMemo<Pick<DocumentRevision | ExactDocumentRevision, "id" | "revisionNumber" | "title" | "format" | "body" | "createdAt"> | null>(() => {
    if (!currentDoc) return null;
    if (selection.mode === "latest") return null;
    if (selection.mode === "revision") {
      const match = revisionState?.revisions.find((r) => r.id === selection.revisionId) ?? null;
      if (!match || match.id === revisionState?.currentRevision.id) return null;
      return match;
    }
    if (revisionId) {
      const pinned = pinnedRevisionQuery.data ?? null;
      if (!pinned) return null;
      if (pinned.id === currentDoc.latestRevisionId) return null;
      return pinned;
    }
    if (revisionNumber != null) {
      const match = revisionState?.revisions.find((r) => r.revisionNumber === revisionNumber) ?? null;
      if (!match || match.id === revisionState?.currentRevision.id) return null;
      return match;
    }
    return null;
  }, [currentDoc, pinnedRevisionQuery.data, revisionId, revisionNumber, revisionState, selection]);

  const displayedDocument = useMemo(() => {
    if (!currentDoc) return null;
    if (selectedHistoricalRevision) {
      return projectRevisionAsDocument(currentDoc, selectedHistoricalRevision);
    }
    if (revisionState?.currentRevision && revisionState.currentRevision.id !== currentDoc.latestRevisionId) {
      return projectRevisionAsDocument(currentDoc, revisionState.currentRevision);
    }
    return currentDoc;
  }, [currentDoc, revisionState, selectedHistoricalRevision]);

  const isHistoricalPreview = Boolean(selectedHistoricalRevision);
  const editor = useDocumentTabEditor({
    companyId,
    issueId,
    documentKey,
    documentIssueId,
    revisionId,
    revisionNumber,
    currentDoc,
    isHistoricalPreview,
  });

  const effectiveRevisionId = selectedHistoricalRevision?.id
    ?? (selection.mode === "initial" && revisionId && pinnedRevisionQuery.data ? pinnedRevisionQuery.data.id : undefined);
  const title = displayedDocument ? documentDisplayTitle(displayedDocument) : "";
  const body = displayedDocument?.body ?? "";
  const hasMatchingHeading = useMemo(() => startsWithMatchingHeading(body, title), [body, title]);

  const waitingForPinned = needsPinnedRevision && Boolean(currentDoc) && (pinnedRevisionQuery.isLoading || pinnedView.kind === "reconnecting");
  const waitingForNumberedRevision =
    selection.mode === "initial" &&
    revisionNumber != null &&
    !revisionId &&
    Boolean(currentDoc) &&
    (revisionsQuery.isLoading || revisionsView.kind === "reconnecting");

  if (currentDocQuery.isLoading || currentView.kind === "reconnecting" || waitingForPinned || waitingForNumberedRevision) {
    return (
      <div className="flex items-center gap-2 py-8 text-sm text-muted-foreground" role="status">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        Loading document…
      </div>
    );
  }
  if (currentView.kind === "error") {
    return (
      <div className="py-6">
        <QueryErrorState error={currentDocQuery.error} action="load the document" onRetry={currentView.retry} retrying={currentView.isFetching} />
      </div>
    );
  }
  if (needsPinnedRevision && pinnedView.kind === "error") {
    return (
      <div className="py-6">
        <QueryErrorState error={pinnedRevisionQuery.error} action="load the document revision" onRetry={pinnedView.retry} retrying={pinnedView.isFetching} />
      </div>
    );
  }
  if (selection.mode === "initial" && revisionNumber != null && !revisionId && revisionsView.kind === "error") {
    return (
      <div className="py-6">
        <QueryErrorState error={revisionsQuery.error} action="load document revisions" onRetry={revisionsView.retry} retrying={revisionsView.isFetching} />
      </div>
    );
  }
  if (!currentDoc || !displayedDocument) {
    return (
      <div className="flex items-start gap-3 py-8 text-sm" role="status">
        <FileQuestion className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="space-y-1">
          <p className="font-medium">{revisionId ? "Reviewed revision unavailable" : "Document no longer available"}</p>
          <p className="text-muted-foreground">
            {revisionId ? "The exact reviewed revision could not be found. The current version has not been substituted." : "Close this tab or choose another document."}
          </p>
        </div>
      </div>
    );
  }
  if (needsPinnedRevision && !pinnedRevisionQuery.data) {
    return (
      <div className="flex items-start gap-3 py-8 text-sm" role="status">
        <FileQuestion className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="space-y-1">
          <p className="font-medium">Reviewed revision unavailable</p>
          <p className="text-muted-foreground">
            The exact reviewed revision could not be found. The current version has not been substituted.
          </p>
          <div className="pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setSelection({ mode: "latest" })}>
              View latest revision
            </Button>
          </div>
        </div>
      </div>
    );
  }
  if (
    selection.mode === "initial" &&
    revisionNumber != null &&
    !revisionId &&
    revisionsQuery.isFetched &&
    !revisionState?.revisions.some((r) => r.revisionNumber === revisionNumber)
  ) {
    return (
      <div className="flex items-start gap-3 py-8 text-sm" role="status">
        <FileQuestion className="mt-0.5 size-5 shrink-0 text-muted-foreground" aria-hidden />
        <div className="space-y-1">
          <p className="font-medium">{`Revision ${revisionNumber} unavailable`}</p>
          <p className="text-muted-foreground">
            That document revision could not be found. The current version has not been substituted.
          </p>
          <div className="pt-2">
            <Button type="button" variant="outline" size="sm" onClick={() => setSelection({ mode: "latest" })}>
              View latest revision
            </Button>
          </div>
        </div>
      </div>
    );
  }

  const displayedRevisionNumber = displayedDocument.latestRevisionNumber ?? 1;
  const canRestore = (!documentIssueId || documentIssueId === currentIssueId) && !currentDoc.lockedAt;
  const canEdit = !isHistoricalPreview && !currentDoc.lockedAt;
  const editDisabledReason = isHistoricalPreview
    ? "Return to latest revision to edit"
    : currentDoc.lockedAt
      ? "Document is locked"
      : null;

  return (
    <article
      ref={editor.articleRef}
      className="space-y-4"
      data-document-mode={editor.mode}
      onKeyDown={(event) => {
        if (editor.mode === "editing" && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void editor.saveDraft();
        }
      }}
    >
      <header className="space-y-1">
        {!hasMatchingHeading ? <h2 className="text-lg font-semibold">{title}</h2> : null}
        <div className="flex min-h-6 flex-wrap items-center gap-1 text-xs text-muted-foreground">
          <DocumentRevisionPicker
            currentDocument={currentDoc}
            revisions={revisionsQuery.data ?? []}
            loading={revisionsQuery.isFetching}
            error={revisionsQuery.error}
            onRetry={() => void revisionsQuery.refetch()}
            open={revisionMenuOpen}
            onOpenChange={setRevisionMenuOpen}
            displayedRevisionNumber={displayedRevisionNumber}
            selectedRevisionId={selectedHistoricalRevision?.id ?? null}
            historicalPreview={isHistoricalPreview}
            onSelectRevision={(revision, isCurrentRevision) => {
              setRestoreError(null);
              if (isCurrentRevision) {
                setSelection({ mode: "latest" });
              } else {
                void editor.exitEditingMode(() => {
                  setSelection({ mode: "revision", revisionId: revision.id });
                });
              }
            }}
            onOpenDiff={() => setDiffModalOpen(true)}
            agentMap={agentMap}
            userProfileMap={userProfileMap}
          />
          <span aria-hidden>·</span>
          <span>{`Updated ${new Date(displayedDocument.updatedAt).toLocaleString()}`}</span>
          {!isHistoricalPreview ? (
            <DocumentAnnotationsCountChip
              issueId={issueId}
              docKey={displayedDocument.key}
              panelOpen={annotationPanelOpen}
              onToggle={() => setAnnotationPanelOpen((open) => !open)}
            />
          ) : revisionId && selection.mode === "initial" ? (
            <span>· Earlier revision</span>
          ) : null}
          <div className="ml-auto flex items-center gap-1.5">
            {editor.mode === "editing" ? (
              editor.saveStatus === "saving" ? (
                <span data-testid="document-save-status" className="text-xs text-muted-foreground">
                  Saving…
                </span>
              ) : editor.conflictDoc ? (
                <span
                  data-testid="document-save-status"
                  className={uiStyle("text-xs text-amber-700 dark:text-amber-300", "text-xs text-warning")}
                >
                  Conflict
                </span>
              ) : editor.isDirty ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="document-save-button"
                  className="h-6 px-2 py-0 text-xs"
                  onClick={() => void editor.saveDraft()}
                >
                  Save
                </Button>
              ) : editor.saveStatus === "saved" ? (
                <span data-testid="document-save-status" className="text-xs text-muted-foreground">
                  Saved
                </span>
              ) : null
            ) : null}
            <DocumentModePicker
              mode={editor.mode}
              onModeChange={(nextMode) => void editor.handleModeChange(nextMode)}
              canEdit={canEdit}
              editDisabledReason={editDisabledReason}
              disabled={editor.isSaving}
              onPreloadEditor={() => void loadMarkdownEditor()}
            />
          </div>
        </div>
      </header>
      {editor.conflictDoc && editor.mode === "editing" ? (
        <div
          data-testid="document-edit-conflict-banner"
          className={`rounded-md border px-3 py-3 ${uiStyle(
            "border-amber-500/30 bg-amber-500/5",
            "border-warning/30 bg-warning-surface",
          )}`}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-0.5">
              <p className={uiStyle("text-sm font-medium text-amber-800 dark:text-amber-200", "text-sm font-medium text-warning")}>
                Document changed elsewhere
              </p>
              <p className="text-xs text-muted-foreground">
                {`Revision ${editor.conflictDoc.latestRevisionNumber} was saved while you were editing. Autosave is paused.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={editor.reloadLatestFromConflict}
              >
                Reload latest
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={editor.isSaving}
                onClick={() => void editor.saveDraft({ overrideBaseRevisionId: editor.conflictDoc?.latestRevisionId })}
              >
                {editor.isSaving ? "Saving…" : "Overwrite"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {editor.saveError && editor.mode === "editing" ? (
        <div
          data-testid="document-edit-error-banner"
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-danger-surface px-3 py-2 text-xs text-destructive"
        >
          <span>{editor.saveError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={editor.isSaving}
            onClick={() => void editor.saveDraft()}
          >
            Retry
          </Button>
        </div>
      ) : null}
      {isHistoricalPreview && selectedHistoricalRevision ? (
        <DocumentHistoricalPreviewBanner
          revisionNumber={selectedHistoricalRevision.revisionNumber}
          onReturnToLatest={() => {
            setRestoreError(null);
            setSelection({ mode: "latest" });
          }}
          canRestore={canRestore}
          onRestore={() =>
            restoreMutation.mutate({
              targetIssueId: issueId,
              targetDocumentKey: documentKey,
              targetCompanyId: companyId,
              targetDocumentIssueId: documentIssueId,
              targetRevisionId: selectedHistoricalRevision.id,
            })
          }
          restoring={restoreMutation.isPending}
          restoreError={restoreError}
        />
      ) : null}
      <div
        ref={editor.bodyContainerRef}
        style={editor.preservedBodyMinHeight ? { minHeight: editor.preservedBodyMinHeight } : undefined}
      >
        {editor.mode === "editing" && !isHistoricalPreview ? (
          <IssueDocumentAnnotations
            issueId={issueId}
            doc={displayedDocument}
            bodyMarkdown={editor.draftBody}
            draftDirty={editor.isDirty || editor.saveStatus === "saving"}
            draftConflicted={Boolean(editor.conflictDoc)}
            historicalPreview={false}
            locationHash={locationHashOverride ?? (isolateUrl ? "" : location.hash)}
            annotationLinkPathname={annotationLinkPathname}
            panelOpen={annotationPanelOpen}
            onPanelOpenChange={setAnnotationPanelOpen}
            panelPlacement="popover"
          >
            <LazyMarkdownEditor
              value={editor.draftBody}
              onChange={editor.updateDraftBody}
              ariaLabel={`Edit ${title}`}
              placeholder="Write document markdown…"
              bordered={false}
              className="paperclip-document-editor bg-transparent"
              contentClassName="paperclip-document-editor-content"
              onSubmit={() => void editor.saveDraft()}
            />
          </IssueDocumentAnnotations>
        ) : displayedDocument.body.trim() ? (
          <IssueDocumentAnnotations
            issueId={issueId}
            doc={displayedDocument}
            bodyMarkdown={displayedDocument.body}
            draftDirty={false}
            draftConflicted={false}
            historicalPreview={isHistoricalPreview}
            locationHash={locationHashOverride ?? (isolateUrl ? "" : location.hash)}
            annotationLinkPathname={annotationLinkPathname}
            panelOpen={annotationPanelOpen}
            onPanelOpenChange={setAnnotationPanelOpen}
            panelPlacement="popover"
          >
            <DocumentMarkdownBody
              documentKey={displayedDocument.key}
              revisionId={effectiveRevisionId}
              documentIssueId={documentIssueId}
              currentIssueId={currentIssueId}
              isolateUrl={isolateUrl}
            >
              {displayedDocument.body}
            </DocumentMarkdownBody>
          </IssueDocumentAnnotations>
        ) : (
          <p className="text-sm text-muted-foreground">Document is empty.</p>
        )}
      </div>
      <DocumentDiffModal
        issueId={issueId}
        documentKey={currentDoc.key}
        latestRevisionNumber={currentDoc.latestRevisionNumber}
        open={diffModalOpen}
        onOpenChange={setDiffModalOpen}
        initialLeftRevisionNumber={isHistoricalPreview ? displayedRevisionNumber : undefined}
        initialRightRevisionNumber={isHistoricalPreview ? currentDoc.latestRevisionNumber : undefined}
      />
    </article>
  );
}
