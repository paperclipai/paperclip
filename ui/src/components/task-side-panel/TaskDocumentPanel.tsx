import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { DocumentRevision, ExactDocumentRevision, IssueDocument } from "@paperclipai/shared";
import { ArrowUpRight, FileQuestion, Loader2 } from "lucide-react";
import { fromMarkdown } from "mdast-util-from-markdown";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { DocumentDiffModal } from "@/components/DocumentDiffModal";
import { DocumentModePicker, type DocumentTabMode } from "@/components/DocumentModePicker";
import {
  DocumentHistoricalPreviewBanner,
  DocumentRevisionPicker,
  type DocumentRevisionActorMaps,
} from "@/components/DocumentRevisionControls";
import { DocumentAnnotationsCountChip, IssueDocumentAnnotations } from "@/components/IssueDocumentAnnotations";
import { DocumentMarkdownBody } from "@/components/DocumentMarkdownBody";
import {
  LazyMarkdownEditor,
  loadMarkdownEditor,
} from "@/components/LazyMarkdownEditor";
import { QueryErrorState, useQueryView } from "@/components/QueryView";
import { Button } from "@/components/ui/button";
import { TaskPanelPeekContext } from "@/context/TaskPanelPeekContext";
import { deriveDocumentRevisionState } from "@/lib/document-revisions";
import { documentDisplayTitle } from "@/lib/issue-artifacts";
import { createIssueDetailPath } from "@/lib/issueDetailBreadcrumb";
import { queryKeys } from "@/lib/queryKeys";
import { Link, useLocation } from "@/lib/router";
import { uiStyle } from "@/lib/ui-refresh";

const AUTOSAVE_DEBOUNCE_MS = 1200;

function findScrollContainer(element: HTMLElement | null): HTMLElement | null {
  if (!element) return null;
  const sidePanelViewport = element.closest<HTMLElement>('[data-side-panel-content-viewport="true"]');
  if (sidePanelViewport) return sidePanelViewport;
  let current = element.parentElement;
  while (current) {
    const style = window.getComputedStyle(current);
    if (
      (style.overflowY === "auto" || style.overflowY === "scroll")
      && current.scrollHeight > current.clientHeight
    ) {
      return current;
    }
    current = current.parentElement;
  }
  return null;
}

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
  const [mode, setMode] = useState<DocumentTabMode>("viewing");
  const [draftBody, setDraftBody] = useState("");
  const [draftBaseRevisionId, setDraftBaseRevisionId] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictDoc, setConflictDoc] = useState<IssueDocument | null>(null);
  const articleRef = useRef<HTMLElement>(null);
  const savedScrollRef = useRef<{ container: HTMLElement; top: number; left: number } | null>(null);
  const lastSyncedServerBodyRef = useRef<string | null>(null);
  const draftBodyRef = useRef(draftBody);
  draftBodyRef.current = draftBody;
  const draftBaseRevisionIdRef = useRef(draftBaseRevisionId);
  draftBaseRevisionIdRef.current = draftBaseRevisionId;
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeTargetRef = useRef({ issueId, documentKey });
  activeTargetRef.current = { issueId, documentKey };

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearAutosaveTimer();
    setSelection({ mode: "initial" });
    setRestoreError(null);
    setMode("viewing");
    setDraftBody("");
    setDraftBaseRevisionId(null);
    setSaveStatus("idle");
    setSaveError(null);
    setConflictDoc(null);
    lastSyncedServerBodyRef.current = null;
  }, [clearAutosaveTimer, issueId, documentKey, revisionId, revisionNumber]);

  useEffect(() => clearAutosaveTimer, [clearAutosaveTimer]);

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

  const saveMutation = useMutation({
    mutationFn: (vars: {
      targetIssueId: string;
      targetDocumentKey: string;
      targetCompanyId?: string;
      targetDocumentIssueId?: string;
      title: string | null;
      format: IssueDocument["format"];
      body: string;
      baseRevisionId: string | null;
    }) =>
      issuesApi.upsertDocument(vars.targetIssueId, vars.targetDocumentKey, {
        title: vars.title,
        format: vars.format,
        body: vars.body,
        baseRevisionId: vars.baseRevisionId,
      }),
    onSuccess: (saved, vars) => {
      queryClient.setQueryData<IssueDocument | null>(
        [
          ...queryKeys.issues.documents(vars.targetIssueId),
          vars.targetDocumentKey,
          ...(vars.targetDocumentIssueId && vars.targetCompanyId ? ["company", vars.targetCompanyId] : []),
        ],
        saved,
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
        setDraftBaseRevisionId(saved.latestRevisionId);
        lastSyncedServerBodyRef.current = saved.body;
        if (draftBodyRef.current === vars.body) {
          setDraftBody(saved.body);
          setSaveStatus("saved");
        } else {
          setSaveStatus("idle");
        }
        setSaveError(null);
        setConflictDoc(null);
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
  const isDirty = mode === "editing" && currentDoc !== null && draftBody !== currentDoc.body;

  // Keep a clean editing draft synced if the server document updates remotely.
  useEffect(() => {
    if (mode !== "editing" || !currentDoc) return;
    if (
      lastSyncedServerBodyRef.current !== null &&
      draftBodyRef.current === lastSyncedServerBodyRef.current &&
      currentDoc.body !== lastSyncedServerBodyRef.current
    ) {
      setDraftBody(currentDoc.body);
      setDraftBaseRevisionId(currentDoc.latestRevisionId);
      lastSyncedServerBodyRef.current = currentDoc.body;
    }
  }, [currentDoc, mode]);

  // If the document becomes locked or switches to historical preview, leave Editing mode.
  useEffect(() => {
    if (mode === "editing" && (isHistoricalPreview || Boolean(currentDoc?.lockedAt))) {
      clearAutosaveTimer();
      setMode("viewing");
    }
  }, [clearAutosaveTimer, currentDoc?.lockedAt, isHistoricalPreview, mode]);

  const captureScrollPosition = useCallback(() => {
    const container = findScrollContainer(articleRef.current);
    if (!container) {
      savedScrollRef.current = null;
      return;
    }
    savedScrollRef.current = {
      container,
      top: container.scrollTop,
      left: container.scrollLeft,
    };
  }, []);

  useLayoutEffect(() => {
    const saved = savedScrollRef.current;
    if (!saved) return;
    saved.container.scrollTop = saved.top;
    saved.container.scrollLeft = saved.left;
    const rafId = window.requestAnimationFrame(() => {
      saved.container.scrollTop = saved.top;
      saved.container.scrollLeft = saved.left;
      savedScrollRef.current = null;
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [mode]);

  const saveDraft = useCallback(
    async (options?: { overrideBaseRevisionId?: string | null }): Promise<boolean> => {
      if (!currentDoc || saveMutation.isPending) return false;
      clearAutosaveTimer();
      const bodyToSave = draftBodyRef.current;
      if (bodyToSave === currentDoc.body && !options?.overrideBaseRevisionId) {
        setSaveError(null);
        setConflictDoc(null);
        return true;
      }
      setSaveStatus("saving");
      setSaveError(null);
      try {
        await saveMutation.mutateAsync({
          targetIssueId: issueId,
          targetDocumentKey: documentKey,
          targetCompanyId: companyId,
          targetDocumentIssueId: documentIssueId,
          title: currentDoc.title ?? null,
          format: currentDoc.format || "markdown",
          body: bodyToSave,
          baseRevisionId: options?.overrideBaseRevisionId ?? draftBaseRevisionIdRef.current ?? currentDoc.latestRevisionId,
        });
        return true;
      } catch (error) {
        if (
          activeTargetRef.current.issueId !== issueId ||
          activeTargetRef.current.documentKey !== documentKey
        ) {
          return false;
        }
        if (error instanceof ApiError && error.status === 423) {
          setSaveStatus("error");
          setSaveError("Document is locked. Unlock it before editing.");
          void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
          return false;
        }
        if (error instanceof ApiError && error.status === 409) {
          try {
            const latest = await issuesApi.getDocument(issueId, documentKey);
            if (latest.body === bodyToSave) {
              queryClient.setQueryData<IssueDocument | null>(
                [
                  ...queryKeys.issues.documents(issueId),
                  documentKey,
                  ...(documentIssueId && companyId ? ["company", companyId] : []),
                ],
                latest,
              );
              setDraftBaseRevisionId(latest.latestRevisionId);
              lastSyncedServerBodyRef.current = latest.body;
              setSaveStatus("saved");
              setSaveError(null);
              setConflictDoc(null);
              return true;
            }
            setConflictDoc(latest);
            setSaveStatus("error");
            setSaveError(null);
            return false;
          } catch {
            setSaveStatus("error");
            setSaveError("Document changed elsewhere and the latest version could not be loaded.");
            return false;
          }
        }
        setSaveStatus("error");
        setSaveError(describeError(error, { action: "save the document" }).body);
        return false;
      }
    },
    [clearAutosaveTimer, companyId, currentDoc, documentIssueId, documentKey, issueId, queryClient, saveMutation],
  );

  // Debounced autosave while editing.
  useEffect(() => {
    if (mode !== "editing" || !isDirty || conflictDoc || saveMutation.isPending) {
      return;
    }
    clearAutosaveTimer();
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      void saveDraft();
    }, AUTOSAVE_DEBOUNCE_MS);
    return clearAutosaveTimer;
  }, [clearAutosaveTimer, conflictDoc, draftBody, isDirty, mode, saveDraft, saveMutation.isPending]);

  const handleModeChange = useCallback(
    async (nextMode: DocumentTabMode) => {
      if (nextMode === mode || !currentDoc) return;
      if (nextMode === "editing") {
        if (isHistoricalPreview || currentDoc.lockedAt) return;
        captureScrollPosition();
        setDraftBody(currentDoc.body);
        setDraftBaseRevisionId(currentDoc.latestRevisionId);
        lastSyncedServerBodyRef.current = currentDoc.body;
        setSaveStatus("idle");
        setSaveError(null);
        setConflictDoc(null);
        setMode("editing");
        return;
      }
      // Switching to Viewing: flush any unsaved edits first.
      clearAutosaveTimer();
      if (isDirty && !conflictDoc) {
        const saved = await saveDraft();
        if (!saved) return;
      }
      captureScrollPosition();
      setSaveStatus("idle");
      setSaveError(null);
      setConflictDoc(null);
      setMode("viewing");
    },
    [captureScrollPosition, clearAutosaveTimer, conflictDoc, currentDoc, isDirty, isHistoricalPreview, mode, saveDraft],
  );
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
      ref={articleRef}
      className="space-y-4"
      data-document-mode={mode}
      onKeyDown={(event) => {
        if (mode === "editing" && (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
          event.preventDefault();
          void saveDraft();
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
                clearAutosaveTimer();
                setMode("viewing");
                setSelection({ mode: "revision", revisionId: revision.id });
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
            {mode === "editing" ? (
              saveStatus === "saving" ? (
                <span data-testid="document-save-status" className="text-xs text-muted-foreground">
                  Saving…
                </span>
              ) : conflictDoc ? (
                <span
                  data-testid="document-save-status"
                  className={uiStyle("text-xs text-amber-700 dark:text-amber-300", "text-xs text-warning")}
                >
                  Conflict
                </span>
              ) : isDirty ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="document-save-button"
                  className="h-6 px-2 py-0 text-xs"
                  onClick={() => void saveDraft()}
                >
                  Save
                </Button>
              ) : saveStatus === "saved" ? (
                <span data-testid="document-save-status" className="text-xs text-muted-foreground">
                  Saved
                </span>
              ) : null
            ) : null}
            <DocumentModePicker
              mode={mode}
              onModeChange={(nextMode) => void handleModeChange(nextMode)}
              canEdit={canEdit}
              editDisabledReason={editDisabledReason}
              disabled={saveMutation.isPending}
              onPreloadEditor={() => void loadMarkdownEditor()}
            />
          </div>
        </div>
      </header>
      {conflictDoc && mode === "editing" ? (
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
                {`Revision ${conflictDoc.latestRevisionNumber} was saved while you were editing. Autosave is paused.`}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  queryClient.setQueryData<IssueDocument | null>(
                    [
                      ...queryKeys.issues.documents(issueId),
                      documentKey,
                      ...(documentIssueId && companyId ? ["company", companyId] : []),
                    ],
                    conflictDoc,
                  );
                  setDraftBody(conflictDoc.body);
                  setDraftBaseRevisionId(conflictDoc.latestRevisionId);
                  lastSyncedServerBodyRef.current = conflictDoc.body;
                  setConflictDoc(null);
                  setSaveError(null);
                  setSaveStatus("idle");
                }}
              >
                Reload latest
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={saveMutation.isPending}
                onClick={() => void saveDraft({ overrideBaseRevisionId: conflictDoc.latestRevisionId })}
              >
                {saveMutation.isPending ? "Saving…" : "Overwrite"}
              </Button>
            </div>
          </div>
        </div>
      ) : null}
      {saveError && mode === "editing" ? (
        <div
          data-testid="document-edit-error-banner"
          role="alert"
          className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-danger-surface px-3 py-2 text-xs text-destructive"
        >
          <span>{saveError}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-6 px-2 text-xs"
            disabled={saveMutation.isPending}
            onClick={() => void saveDraft()}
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
      {mode === "editing" && !isHistoricalPreview ? (
        <IssueDocumentAnnotations
          issueId={issueId}
          doc={displayedDocument}
          bodyMarkdown={draftBody}
          draftDirty={isDirty || saveStatus === "saving"}
          draftConflicted={Boolean(conflictDoc)}
          historicalPreview={false}
          locationHash={locationHashOverride ?? (isolateUrl ? "" : location.hash)}
          annotationLinkPathname={annotationLinkPathname}
          panelOpen={annotationPanelOpen}
          onPanelOpenChange={setAnnotationPanelOpen}
          panelPlacement="popover"
        >
          <LazyMarkdownEditor
            value={draftBody}
            onChange={(next) => {
              setDraftBody(next);
              if (saveStatus === "saved" || saveStatus === "error") {
                setSaveStatus("idle");
              }
              if (saveError) setSaveError(null);
            }}
            ariaLabel={`Edit ${title}`}
            placeholder="Write document markdown…"
            bordered={false}
            className="paperclip-document-editor bg-transparent"
            contentClassName="paperclip-document-editor-content"
            onSubmit={() => void saveDraft()}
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
