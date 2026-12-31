import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { AcceptedDocumentSuggestion, DocumentAnnotationThreadWithComments, IssueDocument } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { issuesApi } from "@/api/issues";
import { mergeRemoteMarkdown } from "@/components/document-editor/review/suggestion-patches";
import type { DocumentEditorMode } from "@/components/document-editor/review/types";
import { queryKeys } from "@/lib/queryKeys";

const AUTOSAVE_DEBOUNCE_MS = 1200;
const MAX_SAVE_ATTEMPTS = 3;
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];
const LOCKED_MESSAGE = "Document is locked. Unlock it before editing.";

let nextEditorInstanceSeq = 1;
function createEditorInstanceId(): string {
  const id = `doc-tab-editor-${nextEditorInstanceSeq}`;
  nextEditorInstanceSeq += 1;
  return id;
}

type StoredDocumentTabDraft = {
  body: string;
  baseRevisionId: string | null;
  baseBody?: string;
  ownerId?: string;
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
      baseBody: typeof parsed.baseBody === "string" ? parsed.baseBody : undefined,
      ownerId: typeof parsed.ownerId === "string" ? parsed.ownerId : undefined,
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

function isStoredDraftOwnedBy(stored: StoredDocumentTabDraft | null, ownerId: string): boolean {
  return !stored || !stored.ownerId || stored.ownerId === ownerId;
}

function clearStoredTabDraftIfMatches(
  issueId: string,
  documentKey: string,
  options: { ownerId: string; expectedBody?: string },
): void {
  const stored = loadStoredTabDraft(issueId, documentKey);
  if (!stored) return;
  if (stored.ownerId && stored.ownerId !== options.ownerId) return;
  if (options.expectedBody !== undefined && stored.body !== options.expectedBody) return;
  clearStoredTabDraft(issueId, documentKey);
}

function isLockedDocumentApiError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 423 || (error.status === 409 && /\blocked\b/i.test(error.message)))
  );
}

export interface UseDocumentTabEditorOptions {
  companyId?: string;
  issueId: string;
  documentKey: string;
  documentIssueId?: string;
  currentDoc: IssueDocument | null;
  isHistoricalPreview: boolean;
  defaultMode?: DocumentEditorMode;
}

interface DocumentDraft {
  body: string;
  baseBody: string;
  baseRevisionId: string | null;
}

interface SaveOptions {
  overrideBaseRevisionId?: string | null;
  acceptedSuggestions?: AcceptedDocumentSuggestion[];
  body?: string;
  title?: string;
}

export function useDocumentTabEditor({
  companyId,
  issueId,
  documentKey,
  documentIssueId,
  currentDoc,
  isHistoricalPreview,
  defaultMode = "editing",
}: UseDocumentTabEditorOptions) {
  const queryClient = useQueryClient();
  const [chosenMode, setChosenMode] = useState<DocumentEditorMode | null>(null);
  const [draft, setDraftState] = useState<DocumentDraft | null>(null);
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [failedSaves, setFailedSaves] = useState(0);
  const [conflictDoc, setConflictDocState] = useState<IssueDocument | null>(null);

  const [instanceId] = useState(createEditorInstanceId);
  const draftRef = useRef(draft);
  const conflictDocRef = useRef(conflictDoc);
  const saveErrorRef = useRef(saveError);
  saveErrorRef.current = saveError;
  const currentDocRef = useRef(currentDoc);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const isMountedRef = useRef(true);
  const documentQueryKey = useMemo(
    () => [
      ...queryKeys.issues.documents(issueId),
      documentKey,
      ...(documentIssueId && companyId ? ["company", companyId] : []),
    ],
    [companyId, documentIssueId, documentKey, issueId],
  );

  const olderBaseRevisionIdRef = useRef<string | null>(null);
  const setDraft = useCallback((next: DocumentDraft | null) => {
    const previous = draftRef.current;
    if (previous && previous.baseRevisionId !== next?.baseRevisionId) olderBaseRevisionIdRef.current = previous.baseRevisionId;
    draftRef.current = next;
    setDraftState(next);
  }, []);
  const setConflictDoc = useCallback((next: IssueDocument | null) => {
    conflictDocRef.current = next;
    setConflictDocState(next);
  }, []);

  const storeDraft = useCallback((next: DocumentDraft) => {
    if (next.body === next.baseBody) {
      clearStoredTabDraftIfMatches(issueId, documentKey, { ownerId: instanceId });
      return;
    }
    saveStoredTabDraft(issueId, documentKey, { ...next, ownerId: instanceId });
  }, [documentKey, instanceId, issueId]);

  const adoptRemote = useCallback((remote: IssueDocument): boolean => {
    const local = draftRef.current;
    if (!local) return true;
    if (local.baseRevisionId === remote.latestRevisionId) return true;
    const merged = mergeRemoteMarkdown(local.baseBody, local.body, remote.body);
    if (merged === null) {
      setConflictDoc(remote);
      setSaveStatus("error");
      return false;
    }
    const next = { body: merged, baseBody: remote.body, baseRevisionId: remote.latestRevisionId };
    setDraft(next);
    if (local.body !== local.baseBody) storeDraft(next);
    if (conflictDocRef.current) {
      setConflictDoc(null);
      setSaveStatus("idle");
    }
    return true;
  }, [setConflictDoc, setDraft, storeDraft]);

  useLayoutEffect(() => {
    const previous = currentDocRef.current;
    currentDocRef.current = currentDoc;
    if (!currentDoc) return;
    if (draftRef.current) {
      const isOlder = previous !== null && currentDoc.latestRevisionNumber < previous.latestRevisionNumber;
      if (!savingRef.current && !conflictDocRef.current && !isOlder) adoptRemote(currentDoc);
      return;
    }
    const stored = loadStoredTabDraft(issueId, documentKey);
    if (!stored || stored.body === currentDoc.body) {
      setDraft({ body: currentDoc.body, baseBody: currentDoc.body, baseRevisionId: currentDoc.latestRevisionId });
      return;
    }
    const isCurrentBase = !stored.baseRevisionId || stored.baseRevisionId === currentDoc.latestRevisionId;
    const next = {
      body: stored.body,
      baseBody: isCurrentBase ? currentDoc.body : stored.baseBody ?? "",
      baseRevisionId: stored.baseRevisionId ?? currentDoc.latestRevisionId,
    };
    saveStoredTabDraft(issueId, documentKey, { ...next, ownerId: instanceId });
    setDraft(next);
    if (isCurrentBase) return;
    if (stored.baseBody === undefined) {
      setConflictDoc(currentDoc);
      setSaveStatus("error");
    } else {
      adoptRemote(currentDoc);
    }
  }, [adoptRemote, currentDoc, documentKey, instanceId, issueId, setConflictDoc, setDraft]);

  const saveMutation = useMutation({
    mutationFn: ({ title, format, body, baseRevisionId, acceptedSuggestions }: {
      title: string | null;
      format: IssueDocument["format"];
      body: string;
      baseRevisionId: string | null;
      acceptedSuggestions?: AcceptedDocumentSuggestion[];
    }) =>
      issuesApi.upsertDocument(issueId, documentKey, {
        title,
        format,
        body,
        baseRevisionId,
        ...(acceptedSuggestions?.length ? { acceptedSuggestions } : {}),
      }),
  });
  const { mutateAsync: save } = saveMutation;

  const finishSave = useCallback((saved: IssueDocument, sentFrom: string, acceptedSuggestionIds: string[] = []) => {
    const local = draftRef.current;
    clearStoredTabDraftIfMatches(issueId, documentKey, { ownerId: instanceId, expectedBody: sentFrom });
    if (acceptedSuggestionIds.length > 0) {
      const accepted = new Set(acceptedSuggestionIds);
      queryClient.setQueryData<DocumentAnnotationThreadWithComments[]>(
        queryKeys.issues.documentAnnotations(issueId, documentKey, "all"),
        (current) => current?.map((thread) =>
          accepted.has(thread.id) ? { ...thread, status: "resolved", suggestionOutcome: "accepted" } : thread),
      );
    }
    if (local && isMountedRef.current) {
      const body = local.body === sentFrom ? saved.body : mergeRemoteMarkdown(sentFrom, local.body, saved.body);
      setSaveError(null);
      setFailedSaves(0);
      if (body === null) {
        storeDraft(local);
        setSaveStatus("error");
        setConflictDoc(saved);
      } else {
        const next = { body, baseBody: saved.body, baseRevisionId: saved.latestRevisionId };
        setDraft(next);
        if (body !== saved.body) storeDraft(next);
        setSaveStatus(body === saved.body ? "saved" : "idle");
        setConflictDoc(null);
      }
    }
    currentDocRef.current = saved;
    queryClient.setQueryData<IssueDocument | null>(documentQueryKey, saved);
    void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documentRevisions(issueId, documentKey) });
    if (acceptedSuggestionIds.length > 0) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documentAnnotations(issueId, documentKey, "all") });
    }
  }, [documentKey, documentQueryKey, instanceId, issueId, queryClient, setConflictDoc, setDraft, storeDraft]);

  const runSave = useCallback(async (options: SaveOptions): Promise<boolean> => {
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
      const local = draftRef.current;
      const document = currentDocRef.current;
      if (!local || !document) return false;
      const isAccepting = options.body !== undefined;
      if (!isAccepting && local.body === local.baseBody && !options.overrideBaseRevisionId && options.title === undefined) {
        clearStoredTabDraftIfMatches(issueId, documentKey, { ownerId: instanceId, expectedBody: local.body });
        setSaveError(null);
        return true;
      }
      setSaveStatus("saving");
      try {
        const saved = await save({
          title: options.title ?? document.title ?? null,
          format: document.format || "markdown",
          body: options.body ?? local.body,
          baseRevisionId: options.overrideBaseRevisionId ?? local.baseRevisionId,
          acceptedSuggestions: options.acceptedSuggestions,
        });
        finishSave(saved, local.body, options.acceptedSuggestions?.map(({ id }) => id));
        return true;
      } catch (error) {
        if (!isMountedRef.current) return false;
        if (isLockedDocumentApiError(error)) {
          setConflictDoc(null);
          setSaveStatus("error");
          setSaveError(LOCKED_MESSAGE);
          void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
          return false;
        }
        if (!(error instanceof ApiError) || error.status !== 409) {
          setSaveStatus("error");
          setSaveError(describeError(error, { action: "save the document" }).body);
          if (!(error instanceof ApiError) || error.status >= 500 || error.status === 429) setFailedSaves((count) => count + 1);
          return false;
        }
        let remote: IssueDocument;
        try {
          remote = await issuesApi.getDocument(issueId, documentKey);
        } catch {
          if (!isMountedRef.current) return false;
          setSaveStatus("error");
          setSaveError("Document changed elsewhere and the latest version could not be loaded.");
          setFailedSaves((count) => count + 1);
          return false;
        }
        if (!isMountedRef.current) return false;
        const hasMerged = adoptRemote(remote);
        currentDocRef.current = remote;
        queryClient.setQueryData<IssueDocument | null>(documentQueryKey, remote);
        if (remote.lockedAt) {
          setConflictDoc(null);
          setSaveStatus("error");
          setSaveError(LOCKED_MESSAGE);
          return false;
        }
        if (!hasMerged) return false;
        if (isAccepting) {
          void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documentAnnotations(issueId, documentKey, "all") });
          setSaveStatus("idle");
          return false;
        }
        if (options.title === undefined && draftRef.current?.body === draftRef.current?.baseBody) {
          setSaveStatus("saved");
          return true;
        }
      }
    }
    setSaveStatus("error");
    setSaveError("Document keeps changing elsewhere. Trying again.");
    setFailedSaves((count) => count + 1);
    return false;
  }, [adoptRemote, documentKey, documentQueryKey, finishSave, instanceId, issueId, queryClient, save, setConflictDoc]);

  const saveDraft = useCallback(async (options: SaveOptions = {}): Promise<boolean> => {
    while (savingRef.current) await savingRef.current;
    const running = runSave(options);
    savingRef.current = running;
    try {
      return await running;
    } finally {
      savingRef.current = null;
    }
  }, [runSave]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (conflictDocRef.current) return false;
    if (!(await saveDraft())) return false;
    const local = draftRef.current;
    return local === null || local.body === local.baseBody ? true : saveDraft();
  }, [saveDraft]);

  const acceptSuggestions = useCallback(
    (acceptedSuggestions: AcceptedDocumentSuggestion[], body: string) => saveDraft({ acceptedSuggestions, body }),
    [saveDraft],
  );

  const renameDocument = useCallback((title: string) => saveDraft({ title }), [saveDraft]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      const local = draftRef.current;
      const document = currentDocRef.current;
      if (!local || !document || local.body === local.baseBody) return;
      if (isStoredDraftOwnedBy(loadStoredTabDraft(issueId, documentKey), instanceId)) storeDraft(local);
      if (conflictDocRef.current || saveErrorRef.current || savingRef.current || document.lockedAt) return;
      void issuesApi
        .upsertDocument(issueId, documentKey, {
          title: document.title ?? null,
          format: document.format || "markdown",
          body: local.body,
          baseRevisionId: local.baseRevisionId,
        })
        .then((saved) => finishSave(saved, local.body))
        .catch(() => undefined);
    };
  }, [documentKey, finishSave, instanceId, issueId, storeDraft]);

  const isDirty = draft !== null && draft.body !== draft.baseBody;
  const isLocked = Boolean(currentDoc?.lockedAt);
  const isSaving = saveMutation.isPending;

  useEffect(() => {
    if (!isLocked) return;
    return () => {
      setSaveStatus((status) => (status === "error" ? "idle" : status));
      setSaveError((error) => (error === LOCKED_MESSAGE ? null : error));
    };
  }, [isLocked]);

  useEffect(() => {
    if (!isLocked || !isDirty) return;
    setConflictDoc(null);
    setSaveStatus("error");
    setSaveError(LOCKED_MESSAGE);
  }, [isDirty, isLocked, setConflictDoc]);

  useEffect(() => {
    if (!isDirty || isLocked || conflictDoc || saveStatus === "error" || isSaving) return;
    const timer = setTimeout(() => void saveDraft(), AUTOSAVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [conflictDoc, draft?.body, isDirty, isLocked, isSaving, saveDraft, saveStatus]);

  useEffect(() => {
    if (failedSaves === 0 || !isDirty || isLocked || conflictDoc || saveStatus !== "error") return;
    const retry = () => void saveDraft();
    const timer = setTimeout(retry, RETRY_DELAYS_MS[Math.min(failedSaves, RETRY_DELAYS_MS.length) - 1]);
    window.addEventListener("online", retry);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [conflictDoc, failedSaves, isDirty, isLocked, saveDraft, saveStatus]);

  const updateDraftBody = useCallback((edited: string, previous?: string) => {
    const local = draftRef.current;
    if (!local) return;
    const merged = previous === undefined || previous === local.body
      ? edited
      : mergeRemoteMarkdown(previous, edited, local.body);
    const next = merged === null
      ? { body: edited, baseBody: previous!, baseRevisionId: olderBaseRevisionIdRef.current ?? local.baseRevisionId }
      : { ...local, body: merged };
    setDraft(next);
    storeDraft(next);
    if (merged === null && !conflictDocRef.current) {
      setConflictDoc(currentDocRef.current);
      setSaveStatus("error");
    }
    if (conflictDocRef.current) return;
    setSaveStatus((status) => (status === "saving" ? status : "idle"));
    setSaveError(null);
  }, [setConflictDoc, setDraft, storeDraft]);

  const reloadLatestFromConflict = useCallback(() => {
    const remote = conflictDocRef.current;
    if (!remote) return;
    clearStoredTabDraftIfMatches(issueId, documentKey, { ownerId: instanceId });
    setDraft({ body: remote.body, baseBody: remote.body, baseRevisionId: remote.latestRevisionId });
    currentDocRef.current = remote;
    queryClient.setQueryData<IssueDocument | null>(documentQueryKey, remote);
    setConflictDoc(null);
    setSaveError(null);
    setSaveStatus("idle");
  }, [documentKey, documentQueryKey, instanceId, issueId, queryClient, setConflictDoc, setDraft]);

  const changeMode = useCallback(async (next: DocumentEditorMode): Promise<boolean> => {
    if (next !== "editing" && !(await flush())) return false;
    setChosenMode(next);
    return true;
  }, [flush]);

  const canEdit = !isLocked && !isHistoricalPreview;
  const mode: DocumentEditorMode = canEdit || isDirty ? chosenMode ?? defaultMode : "viewing";

  return {
    mode,
    canEdit,
    draftBody: draft?.body ?? currentDoc?.body ?? "",
    isDirty,
    saveStatus,
    saveError,
    conflictDoc,
    isSaving,
    getDocument: useCallback(() => currentDocRef.current!, []),
    saveDraft,
    flush,
    acceptSuggestions,
    renameDocument,
    changeMode,
    updateDraftBody,
    reloadLatestFromConflict,
  };
}
