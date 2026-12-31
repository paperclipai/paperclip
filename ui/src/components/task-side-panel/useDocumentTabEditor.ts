import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { IssueDocument } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import type { DocumentTabMode } from "@/components/DocumentModePicker";
import { queryKeys } from "@/lib/queryKeys";

const AUTOSAVE_DEBOUNCE_MS = 1200;

type StoredDocumentTabDraft = {
  body: string;
  baseRevisionId: string | null;
};

function documentTabDraftStorageKey(issueId: string, documentKey: string): string {
  return `paperclip:doc-tab-draft:${issueId}:${documentKey}`;
}

export function loadStoredTabDraft(issueId: string, documentKey: string): StoredDocumentTabDraft | null {
  try {
    const raw = window.localStorage.getItem(documentTabDraftStorageKey(issueId, documentKey));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredDocumentTabDraft>;
    if (typeof parsed.body !== "string") return null;
    return {
      body: parsed.body,
      baseRevisionId: typeof parsed.baseRevisionId === "string" ? parsed.baseRevisionId : null,
    };
  } catch {
    return null;
  }
}

export function saveStoredTabDraft(issueId: string, documentKey: string, draft: StoredDocumentTabDraft): void {
  try {
    window.localStorage.setItem(documentTabDraftStorageKey(issueId, documentKey), JSON.stringify(draft));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

export function clearStoredTabDraft(issueId: string, documentKey: string): void {
  try {
    window.localStorage.removeItem(documentTabDraftStorageKey(issueId, documentKey));
  } catch {
    // Ignore storage errors.
  }
}

function isLockedDocumentApiError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 423 || (error.status === 409 && /\blocked\b/i.test(error.message)))
  );
}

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

export interface UseDocumentTabEditorOptions {
  companyId?: string;
  issueId: string;
  documentKey: string;
  documentIssueId?: string;
  revisionId?: string;
  revisionNumber?: number;
  currentDoc: IssueDocument | null;
  isHistoricalPreview: boolean;
}

export function useDocumentTabEditor({
  companyId,
  issueId,
  documentKey,
  documentIssueId,
  revisionId,
  revisionNumber,
  currentDoc,
  isHistoricalPreview,
}: UseDocumentTabEditorOptions) {
  const queryClient = useQueryClient();
  const [mode, setMode] = useState<DocumentTabMode>("viewing");
  const [draftBody, setDraftBody] = useState("");
  const [draftBaseRevisionId, setDraftBaseRevisionId] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflictDoc, setConflictDoc] = useState<IssueDocument | null>(null);
  const [preservedBodyMinHeight, setPreservedBodyMinHeight] = useState<number | null>(null);

  const articleRef = useRef<HTMLElement>(null);
  const bodyContainerRef = useRef<HTMLDivElement>(null);
  const savedScrollRef = useRef<{ container: HTMLElement; top: number; left: number } | null>(null);
  const lastSyncedServerBodyRef = useRef<string | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const draftBodyRef = useRef(draftBody);
  draftBodyRef.current = draftBody;
  const draftBaseRevisionIdRef = useRef(draftBaseRevisionId);
  draftBaseRevisionIdRef.current = draftBaseRevisionId;
  const conflictDocRef = useRef(conflictDoc);
  conflictDocRef.current = conflictDoc;
  const saveErrorRef = useRef(saveError);
  saveErrorRef.current = saveError;
  const savePendingRef = useRef(false);
  const currentDocRef = useRef<IssueDocument | null>(null);
  currentDocRef.current = currentDoc;
  const autosaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const activeTargetRef = useRef({ issueId, documentKey, companyId, documentIssueId });
  activeTargetRef.current = { issueId, documentKey, companyId, documentIssueId };

  const clearAutosaveTimer = useCallback(() => {
    if (autosaveTimerRef.current) {
      clearTimeout(autosaveTimerRef.current);
      autosaveTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    clearAutosaveTimer();
    setMode("viewing");
    setDraftBody("");
    setDraftBaseRevisionId(null);
    setSaveStatus("idle");
    setSaveError(null);
    setConflictDoc(null);
    setPreservedBodyMinHeight(null);
    lastSyncedServerBodyRef.current = null;
  }, [clearAutosaveTimer, issueId, documentKey, revisionId, revisionNumber]);

  // Persist and best-effort flush any pending dirty draft when the tab unmounts.
  useEffect(() => {
    return () => {
      clearAutosaveTimer();
      const doc = currentDocRef.current;
      const target = activeTargetRef.current;
      if (modeRef.current !== "editing" || !doc) return;
      const bodyToPersist = draftBodyRef.current;
      if (bodyToPersist === doc.body) return;
      const baseRev = draftBaseRevisionIdRef.current ?? doc.latestRevisionId;
      saveStoredTabDraft(target.issueId, target.documentKey, {
        body: bodyToPersist,
        baseRevisionId: baseRev,
      });
      if (conflictDocRef.current || saveErrorRef.current || savePendingRef.current || doc.lockedAt) {
        return;
      }
      void issuesApi
        .upsertDocument(target.issueId, target.documentKey, {
          title: doc.title ?? null,
          format: doc.format || "markdown",
          body: bodyToPersist,
          baseRevisionId: baseRev,
        })
        .then((saved) => {
          const stored = loadStoredTabDraft(target.issueId, target.documentKey);
          if (!stored || stored.body === bodyToPersist) {
            clearStoredTabDraft(target.issueId, target.documentKey);
          }
          queryClient.setQueryData<IssueDocument | null>(
            [
              ...queryKeys.issues.documents(target.issueId),
              target.documentKey,
              ...(target.documentIssueId && target.companyId ? ["company", target.companyId] : []),
            ],
            saved,
          );
          void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(target.issueId) });
          void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(target.issueId) });
          void queryClient.invalidateQueries({
            queryKey: queryKeys.issues.documentRevisions(target.issueId, target.documentKey),
          });
        })
        .catch(() => {
          // Local draft remains saved in localStorage for recovery when the tab reopens.
        });
    };
  }, [clearAutosaveTimer, queryClient]);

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
          clearStoredTabDraft(vars.targetIssueId, vars.targetDocumentKey);
          setDraftBody(saved.body);
          setSaveStatus("saved");
        } else {
          saveStoredTabDraft(vars.targetIssueId, vars.targetDocumentKey, {
            body: draftBodyRef.current,
            baseRevisionId: saved.latestRevisionId,
          });
          setSaveStatus("idle");
        }
        setSaveError(null);
        setConflictDoc(null);
      } else {
        const stored = loadStoredTabDraft(vars.targetIssueId, vars.targetDocumentKey);
        if (!stored || stored.body === vars.body) {
          clearStoredTabDraft(vars.targetIssueId, vars.targetDocumentKey);
        }
      }
    },
  });

  savePendingRef.current = saveMutation.isPending;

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

  // If the document becomes locked or switches to historical preview, leave Editing mode
  // unless there are unsaved local edits that must be preserved for the user.
  useEffect(() => {
    if (mode !== "editing") return;
    if (isHistoricalPreview) {
      clearAutosaveTimer();
      setMode("viewing");
      return;
    }
    if (currentDoc?.lockedAt) {
      clearAutosaveTimer();
      if (!isDirty) {
        setMode("viewing");
      } else {
        setConflictDoc(null);
        setSaveStatus("error");
        setSaveError("Document is locked. Unlock it before editing.");
      }
    }
  }, [clearAutosaveTimer, currentDoc?.lockedAt, isDirty, isHistoricalPreview, mode]);

  const captureScrollPosition = useCallback((preserveHeight: boolean) => {
    const container = findScrollContainer(articleRef.current);
    if (preserveHeight) {
      const currentHeight = bodyContainerRef.current?.offsetHeight ?? 0;
      setPreservedBodyMinHeight(currentHeight > 0 ? currentHeight : null);
    } else {
      setPreservedBodyMinHeight(null);
    }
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
    const restore = () => {
      if (!saved) return;
      saved.container.scrollTop = saved.top;
      saved.container.scrollLeft = saved.left;
    };
    restore();

    if (mode === "editing") {
      const bodyEl = bodyContainerRef.current;
      if (bodyEl?.querySelector('[contenteditable="true"]')) {
        setPreservedBodyMinHeight(null);
        const rafId = window.requestAnimationFrame(() => {
          restore();
          savedScrollRef.current = null;
        });
        return () => window.cancelAnimationFrame(rafId);
      }
      if (bodyEl && typeof MutationObserver !== "undefined") {
        let rafId: number | null = null;
        const observer = new MutationObserver(() => {
          if (!bodyEl.querySelector('[contenteditable="true"]')) return;
          observer.disconnect();
          setPreservedBodyMinHeight(null);
          restore();
          rafId = window.requestAnimationFrame(() => {
            restore();
            savedScrollRef.current = null;
          });
        });
        observer.observe(bodyEl, { childList: true, subtree: true });
        return () => {
          observer.disconnect();
          if (rafId !== null) window.cancelAnimationFrame(rafId);
        };
      }
      return;
    }

    setPreservedBodyMinHeight(null);
    if (!saved) return;
    const rafId = window.requestAnimationFrame(() => {
      restore();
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
        clearStoredTabDraft(issueId, documentKey);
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
        if (isLockedDocumentApiError(error)) {
          setConflictDoc(null);
          setSaveStatus("error");
          setSaveError("Document is locked. Unlock it before editing.");
          void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
          return false;
        }
        if (error instanceof ApiError && error.status === 409) {
          try {
            const latest = await issuesApi.getDocument(issueId, documentKey);
            if (latest.lockedAt) {
              queryClient.setQueryData<IssueDocument | null>(
                [
                  ...queryKeys.issues.documents(issueId),
                  documentKey,
                  ...(documentIssueId && companyId ? ["company", companyId] : []),
                ],
                latest,
              );
              setConflictDoc(null);
              setSaveStatus("error");
              setSaveError("Document is locked. Unlock it before editing.");
              return false;
            }
            if (latest.body === bodyToSave) {
              clearStoredTabDraft(issueId, documentKey);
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

  // Debounced autosave while editing. Pauses on error or conflict until the user edits or retries.
  useEffect(() => {
    if (
      mode !== "editing" ||
      !isDirty ||
      conflictDoc ||
      saveStatus === "error" ||
      Boolean(saveError) ||
      saveMutation.isPending
    ) {
      return;
    }
    clearAutosaveTimer();
    autosaveTimerRef.current = setTimeout(() => {
      autosaveTimerRef.current = null;
      void saveDraft();
    }, AUTOSAVE_DEBOUNCE_MS);
    return clearAutosaveTimer;
  }, [clearAutosaveTimer, conflictDoc, draftBody, isDirty, mode, saveDraft, saveError, saveMutation.isPending, saveStatus]);

  const exitEditingMode = useCallback(
    async (onExited?: () => void): Promise<boolean> => {
      if (mode !== "editing") {
        onExited?.();
        return true;
      }
      if (conflictDoc) {
        return false;
      }
      clearAutosaveTimer();
      if (currentDoc && draftBodyRef.current !== currentDoc.body) {
        const saved = await saveDraft();
        if (!saved) return false;
        // If newer edits arrived while the flush save was in flight, keep the user in Editing.
        if (lastSyncedServerBodyRef.current !== null && draftBodyRef.current !== lastSyncedServerBodyRef.current) {
          return false;
        }
      }
      captureScrollPosition(false);
      setSaveStatus("idle");
      setSaveError(null);
      setConflictDoc(null);
      setMode("viewing");
      onExited?.();
      return true;
    },
    [captureScrollPosition, clearAutosaveTimer, conflictDoc, currentDoc, mode, saveDraft],
  );

  const handleModeChange = useCallback(
    async (nextMode: DocumentTabMode) => {
      if (nextMode === mode || !currentDoc) return;
      if (nextMode === "editing") {
        if (isHistoricalPreview || currentDoc.lockedAt) return;
        captureScrollPosition(true);
        const storedDraft = loadStoredTabDraft(issueId, documentKey);
        const hasStoredLocalDraft = storedDraft && storedDraft.body !== currentDoc.body;
        setDraftBody(hasStoredLocalDraft ? storedDraft.body : currentDoc.body);
        setDraftBaseRevisionId(
          hasStoredLocalDraft ? (storedDraft.baseRevisionId ?? currentDoc.latestRevisionId) : currentDoc.latestRevisionId,
        );
        lastSyncedServerBodyRef.current = currentDoc.body;
        setSaveStatus("idle");
        setSaveError(null);
        setConflictDoc(null);
        setMode("editing");
        return;
      }
      await exitEditingMode();
    },
    [captureScrollPosition, currentDoc, documentKey, exitEditingMode, isHistoricalPreview, issueId, mode],
  );

  const updateDraftBody = useCallback(
    (next: string) => {
      setDraftBody(next);
      if (currentDoc && next !== currentDoc.body) {
        saveStoredTabDraft(issueId, documentKey, {
          body: next,
          baseRevisionId: draftBaseRevisionIdRef.current ?? currentDoc.latestRevisionId,
        });
      } else {
        clearStoredTabDraft(issueId, documentKey);
      }
      if (saveStatus === "saved" || saveStatus === "error") {
        setSaveStatus("idle");
      }
      if (saveError) setSaveError(null);
    },
    [currentDoc, documentKey, issueId, saveError, saveStatus],
  );

  const reloadLatestFromConflict = useCallback(() => {
    if (!conflictDoc) return;
    clearStoredTabDraft(issueId, documentKey);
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
  }, [companyId, conflictDoc, documentIssueId, documentKey, issueId, queryClient]);

  return {
    mode,
    draftBody,
    isDirty,
    saveStatus,
    saveError,
    conflictDoc,
    isSaving: saveMutation.isPending,
    articleRef,
    bodyContainerRef,
    preservedBodyMinHeight,
    saveDraft,
    exitEditingMode,
    handleModeChange,
    updateDraftBody,
    reloadLatestFromConflict,
  };
}
