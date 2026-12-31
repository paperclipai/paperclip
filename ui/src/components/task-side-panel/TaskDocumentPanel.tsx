import { useEffect, useMemo, useRef, useState } from "react";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocumentRevision, ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { ArrowUpRight, FileQuestion, Loader2 } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import {
  DocumentHistoricalPreviewBanner,
  DocumentRevisionPicker,
  type DocumentRevisionActorMaps,
} from "@/components/DocumentRevisionControls";
import { IssueDocumentAnnotations } from "@/components/IssueDocumentAnnotations";
import { IssueDocumentEditor } from "@/components/IssueDocumentEditor";
import type { DocumentEditorMode } from "@/components/document-editor/review/types";
import type { MentionOption } from "@/components/LazyMarkdownEditor";
import { DocumentMarkdownBody } from "@/components/DocumentMarkdownBody";
import { useCopyToast } from "@/lib/use-copy-action";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { TaskPanelPeekContext } from "@/context/TaskPanelPeekContext";
import { issuePlanDocumentQueryOptions } from "@/hooks/useIssuePlanDocument";
import { deriveDocumentRevisionState } from "@/lib/document-revisions";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "@/lib/document-annotation-hash";
import { documentDisplayTitle, isGeneralTaskDocumentKey } from "@/lib/issue-artifacts";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { documentAnnotationsQuery } from "@/lib/document-annotations-query";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { uiStyle } from "@/lib/ui-refresh";
import { cn } from "@/lib/utils";
import { DocumentDialogs, DocumentMenuItems, useDocumentActions } from "./TaskDocumentActions";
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
  mentions,
  documents,
  onOpenDocument,
  onDocumentDeleted,
  defaultMode,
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
  mentions?: MentionOption[];
  documents?: readonly Pick<IssueDocument, "key" | "title">[];
  onOpenDocument?: (document: Pick<IssueDocument, "key" | "title">) => void;
  onDocumentDeleted?: (documentKey: string) => void;
  defaultMode?: DocumentEditorMode;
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

  const currentDocQuery = useQuery({
    ...(documentKey === "plan" && !documentIssueId
      ? issuePlanDocumentQueryOptions(queryClient, issueId)
      : queryOptions<IssueDocument | null>({
        queryKey: [
          ...queryKeys.issues.documents(issueId),
          documentKey,
          ...(documentIssueId && companyId ? ["company", companyId] : []),
        ],
        queryFn: async () => {
          try {
            return await issuesApi.getDocument(issueId, documentKey);
          } catch (error) {
            if (error instanceof ApiError && error.status === 404) return null;
            throw error;
          }
        },
      })),
    initialData: initialDocument,
    refetchOnMount: revisionId || revisionNumber ? "always" : true,
  });
  const isOtherCompany = Boolean(companyId && currentDocQuery.data && currentDocQuery.data.companyId !== companyId);
  const currentDoc = isOtherCompany ? null : currentDocQuery.data ?? null;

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
    enabled: needsPinnedRevision && currentDoc !== null,
  });

  const needsRevisionList =
    revisionMenuOpen ||
    (selection.mode === "initial" && revisionNumber != null && !revisionId) ||
    selection.mode === "revision";

  const revisionsQuery = useQuery<DocumentRevision[]>({
    queryKey: queryKeys.issues.documentRevisions(issueId, documentKey),
    queryFn: () => issuesApi.listDocumentRevisions(issueId, documentKey),
    enabled: needsRevisionList && currentDoc !== null,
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

  const { data: threads } = useQuery({
    ...documentAnnotationsQuery({ kind: "issue", issueId, documentKey }),
    enabled: revisionMenuOpen || Boolean(revisionId) || revisionNumber != null || selection.mode === "revision",
  });
  const askedAt = useMemo(
    () => (threads ?? []).flatMap(({ comments }) => comments.filter(({ askedAgentId }) => askedAgentId).map(({ createdAt }) => createdAt)),
    [threads],
  );

  const currentView = useQueryView(currentDocQuery);
  const pinnedView = useQueryView(pinnedRevisionQuery);
  const revisionsView = useQueryView(revisionsQuery);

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
  const opensLatest = selection.mode === "initial" && currentDoc !== null && currentDocQuery.isFetchedAfterMount && !currentDocQuery.isFetching && (
    revisionId ? revisionId === currentDoc.latestRevisionId : revisionNumber === currentDoc.latestRevisionNumber
  );
  useEffect(() => {
    if (opensLatest) setSelection({ mode: "latest" });
  }, [opensLatest]);
  useEffect(() => {
    if (selection.mode !== "latest" || isolateUrl) return;
    const target = parseDocumentAnnotationHash(window.location.hash);
    if (target?.documentKey !== documentKey || (!target.revisionId && !target.revisionNumber)) return;
    const hash = buildDocumentAnnotationHash({ ...target, revisionId: undefined, revisionNumber: undefined });
    window.history.replaceState(window.history.state, "", hash);
  }, [documentKey, isolateUrl, selection.mode]);
  const editor = useDocumentTabEditor({
    companyId,
    issueId,
    documentKey,
    documentIssueId,
    currentDoc,
    isHistoricalPreview,
    defaultMode,
  });
  const siblingDocuments = (documents ?? []).filter(
    ({ key }) => key === "plan" || key === documentKey || isGeneralTaskDocumentKey(key),
  );
  const actions = useDocumentActions({
    issueId,
    document: currentDoc,
    editor,
    onOpenDocument,
    onDocumentDeleted,
    getNextDocument: () => siblingDocuments.find(({ key }) => key !== documentKey),
  });
  const copyToClipboard = useCopyToast();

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
  const isOwnDocument = !documentIssueId || documentIssueId === currentIssueId;
  const hash = locationHashOverride ?? (isolateUrl ? "" : location.hash);
  const linkPathname = annotationLinkPathname ?? location.pathname;
  const tabs = onOpenDocument && isOwnDocument
    ? [
      ...siblingDocuments,
      ...(siblingDocuments.some(({ key }) => key === documentKey) ? [] : [currentDoc]),
    ].map((document) => ({
      key: document.key,
      title: document.key === documentKey ? documentDisplayTitle(currentDoc) : documentDisplayTitle(document),
    }))
    : undefined;
  const revisionPicker = (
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
          return;
        }
        void editor.flush().then(() => setSelection({ mode: "revision", revisionId: revision.id }));
      }}
      onOpenDiff={() => setDiffModalOpen(true)}
      askedAt={askedAt}
      agentMap={agentMap}
      userProfileMap={userProfileMap}
    />
  );
  const saveLabel = editor.conflictDoc
    ? "Conflict"
    : editor.saveError
      ? "Not saved"
      : editor.isDirty || editor.saveStatus === "saving"
        ? "Saving…"
        : editor.saveStatus === "saved"
          ? "Saved"
          : null;

  return (
    <article
      className={isHistoricalPreview ? "space-y-4" : "space-y-2"}
      data-document-mode={editor.mode}
      onKeyDown={(event) => {
        if (!isHistoricalPreview && (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void editor.saveDraft();
        }
      }}
    >
      {isHistoricalPreview ? (
        <header className="space-y-1">
          {!hasMatchingHeading ? <h2 className="text-lg font-semibold">{title}</h2> : null}
          <div className="flex min-h-6 flex-wrap items-center gap-1 text-xs text-muted-foreground">
            {revisionPicker}
            <span aria-hidden>·</span>
            <span>{`Updated ${new Date(displayedDocument.updatedAt).toLocaleString()}`}</span>
            {revisionId && selection.mode === "initial" ? <span>· Earlier revision</span> : null}
          </div>
        </header>
      ) : null}
      {editor.conflictDoc && !isHistoricalPreview ? (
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
      {editor.saveError && !isHistoricalPreview ? (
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
          openCommentCount={threads?.filter(({ status }) => status === "open").length}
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
      {!isHistoricalPreview ? (
        <IssueDocumentEditor
          key={`${issueId}:${documentKey}`}
          issueId={issueId}
          document={currentDoc}
          getDocument={editor.getDocument}
          value={editor.draftBody}
          onChange={editor.updateDraftBody}
          mode={editor.mode}
          readOnly={!editor.canEdit}
          layout="page"
          ariaLabel={`Edit ${title}`}
          onFlush={editor.flush}
          acceptSuggestions={editor.acceptSuggestions}
          live={editor.live}
          mentions={mentions}
          agentMap={agentMap}
          userProfileMap={userProfileMap}
          locationHash={hash}
          linkPathname={linkPathname}
          currentIssueId={currentIssueId}
          isolateUrl={isolateUrl}
          chrome={{
            title,
            tabs,
            activeTab: documentKey,
            onSelectTab: (key) => {
              const next = documents?.find((document) => document.key === key);
              if (next) void editor.flush().then(() => onOpenDocument?.(next));
            },
            onCreateTab: onOpenDocument && isOwnDocument ? actions.createDocument : undefined,
            onModeChange: (mode) => void editor.changeMode(mode),
            canEdit: editor.canEdit,
            canSuggest: true,
            editDisabledReason: currentDoc.lockedAt ? "Document is locked" : null,
            status: (
              <>
                {saveLabel ? (
                  <span
                    data-testid="document-save-status"
                    role="status"
                    data-settled={editor.conflictDoc || editor.saveError ? undefined : ""}
                    className={cn("document-save-status px-1 text-xs text-muted-foreground", (editor.conflictDoc || editor.saveError) && "text-warning")}
                  >
                    {saveLabel}
                  </span>
                ) : null}
                {revisionPicker}
              </>
            ),
            onCopyLink: () => void copyToClipboard(
              `${window.location.origin}${linkPathname}${buildDocumentAnnotationHash({ documentKey, threadId: null, commentId: null })}`,
              "Link copied",
            ),
            menuItems: (
              <DocumentMenuItems
                document={currentDoc}
                actions={actions}
                canDuplicate={Boolean(onOpenDocument && isOwnDocument)}
                canDelete={isOwnDocument && documentKey !== "plan"}
                onOpenHistory={() => setRevisionMenuOpen(true)}
                onCompare={currentDoc.latestRevisionNumber > 1 ? () => setDiffModalOpen(true) : undefined}
              />
            ),
          }}
        />
      ) : displayedDocument.body.trim() ? (
        <IssueDocumentAnnotations
          issueId={issueId}
          doc={displayedDocument}
          bodyMarkdown={displayedDocument.body}
          draftDirty={false}
          draftConflicted={false}
          historicalPreview
          locationHash={hash}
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
      <DocumentDialogs document={currentDoc} actions={actions} />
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
