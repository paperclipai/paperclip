import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AcceptedDocumentSuggestion } from "@paperclipai/shared";
import type { DocumentLiveRevision, DocumentLiveStamp, DocumentLiveTypedStamp } from "@paperclipai/shared/document-live";
import { ApiError } from "@/api/client";
import { describeError, isConnectivityError } from "@/api/errors";
import type { DocumentLiveStatus, LiveDocumentBinding, LiveDocumentOwner, LiveDocumentSession, TypedDraft } from "@/components/document-editor/live/live-document-session";
import { mergeRemoteMarkdown } from "@/components/document-editor/review/suggestion-patches";
import type { DocumentEditorMode } from "@/components/document-editor/review/types";
import { clearStoredTabDraftIfMatches, isStoredDraftOwnedBy, loadStoredTabDraft, saveStoredTabDraft } from "@/lib/document-drafts";

const AUTOSAVE_DEBOUNCE_MS = 1200;
const MAX_SAVE_WAIT_MS = 8_000;
const MAX_SAVE_ATTEMPTS = 3;
const MAX_LIVE_SAVE_ATTEMPTS = 6;
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];
const LOCKED_MESSAGE = "Document is locked. Unlock it before editing.";
export const WAITING_MESSAGE = "Will save when reconnected";

export interface EditableDocument {
  id: string;
  companyId: string;
  body: string;
  title: string | null;
  latestRevisionId: string | null;
  latestRevisionNumber: number;
  lockedAt?: Date | string | null;
}

export interface DocumentSaveInput<T extends EditableDocument> {
  document: T;
  title: string | null;
  body: string;
  baseRevisionId: string | null;
  acceptedSuggestions?: AcceptedDocumentSuggestion[];
  live?: DocumentLiveStamp;
  includesLive?: DocumentLiveTypedStamp;
  isLeavingPage?: boolean;
}

export interface DocumentStore<T extends EditableDocument> {
  draftKey: string | null;
  load: () => Promise<T>;
  save: (input: DocumentSaveInput<T>) => Promise<T>;
  cache: (document: T) => void;
  refresh: () => void;
  onSaved: () => void;
  onSuggestionsAccepted: (ids: readonly string[]) => void;
  onSuggestionsRefused: () => void;
}

function withRevision<T extends EditableDocument>(document: T, { id, number, body }: DocumentLiveRevision): T {
  return document.latestRevisionId === id ? document : { ...document, body, latestRevisionId: id, latestRevisionNumber: number };
}

function revisionOf({ latestRevisionId, latestRevisionNumber, body }: EditableDocument): DocumentLiveRevision {
  return { id: latestRevisionId!, number: latestRevisionNumber, body };
}

let nextEditorInstanceSeq = 1;
function createEditorInstanceId(): string {
  const id = `doc-tab-editor-${nextEditorInstanceSeq}`;
  nextEditorInstanceSeq += 1;
  return id;
}

function isLockedDocumentApiError(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 423 || (error.status === 409 && /\blocked\b/i.test(error.message)))
  );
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
  keepsTitle?: boolean;
}

export function useEditableDocument<T extends EditableDocument>({
  store,
  currentDoc,
  isHistoricalPreview = false,
  isReadOnly = false,
  readersSuggest = false,
  defaultMode = "editing",
}: {
  store: DocumentStore<T>;
  currentDoc: T | null;
  isHistoricalPreview?: boolean;
  isReadOnly?: boolean;
  readersSuggest?: boolean;
  defaultMode?: DocumentEditorMode;
}) {
  const { draftKey } = store;
  const [chosenMode, setChosenMode] = useState<DocumentEditorMode | null>(null);
  const [draft, setDraftState] = useState<DocumentDraft | null>(null);
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved" | "error">("idle");
  const [saveError, setSaveError] = useState<string | null>(null);
  const [failedSaves, setFailedSaves] = useState(0);
  const [conflictDoc, setConflictDocState] = useState<T | null>(null);

  const [instanceId] = useState(createEditorInstanceId);
  const draftRef = useRef(draft);
  const conflictDocRef = useRef(conflictDoc);
  const saveErrorRef = useRef(saveError);
  saveErrorRef.current = saveError;
  const currentDocRef = useRef(currentDoc);
  const savingRef = useRef<Promise<boolean> | null>(null);
  const isMountedRef = useRef(true);
  const liveRef = useRef<LiveDocumentSession | null>(null);
  const [live, setLive] = useState<{ status: DocumentLiveStatus; isSaver: boolean }>({ status: "off", isSaver: false });
  const latestDocRef = useRef(currentDoc);
  const dirtySinceRef = useRef<number | null>(null);
  const typedDraftRef = useRef<(TypedDraft & { shown: string }) | null>(null);
  const readDraftKeyRef = useRef<string | null>(null);
  const liveSession = () => (liveRef.current?.isLive ? liveRef.current : null);

  const olderBaseRevisionIdRef = useRef<string | null>(null);
  const setDraft = useCallback((next: DocumentDraft | null) => {
    const previous = draftRef.current;
    if (previous && previous.baseRevisionId !== next?.baseRevisionId) olderBaseRevisionIdRef.current = previous.baseRevisionId;
    draftRef.current = next;
    if (!next || next.body === next.baseBody) dirtySinceRef.current = null;
    else if (previous?.baseRevisionId !== next.baseRevisionId) dirtySinceRef.current = Date.now();
    else dirtySinceRef.current ??= Date.now();
    setDraftState(next);
  }, []);
  const setConflictDoc = useCallback((next: T | null) => {
    conflictDocRef.current = next;
    setConflictDocState(next);
  }, []);

  const storeDraft = useCallback((next: DocumentDraft & { typed?: DocumentLiveTypedStamp }) => {
    if (next.body === next.baseBody) {
      clearStoredTabDraftIfMatches(draftKey, { ownerId: instanceId });
      return;
    }
    saveStoredTabDraft(draftKey, { ...next, ownerId: instanceId });
  }, [draftKey, instanceId]);

  const adoptRemote = useCallback((remote: T): boolean => {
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
    latestDocRef.current = currentDoc;
    const included = liveRef.current?.includedRevision;
    if (included && currentDoc) {
      currentDocRef.current = withRevision(currentDoc, included);
      return;
    }
    const previous = currentDocRef.current;
    currentDocRef.current = currentDoc;
    if (!currentDoc) return;
    const isUnread = draftKey !== readDraftKeyRef.current;
    readDraftKeyRef.current = draftKey;
    const isUntouched = draftRef.current?.body === draftRef.current?.baseBody;
    if (draftRef.current && !(isUnread && isUntouched)) {
      const isOlder = previous !== null && currentDoc.latestRevisionNumber < previous.latestRevisionNumber;
      if (!savingRef.current && !conflictDocRef.current && !isOlder) adoptRemote(currentDoc);
      return;
    }
    const stored = loadStoredTabDraft(draftKey);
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
    saveStoredTabDraft(draftKey, { ...next, ownerId: instanceId, typed: stored.typed });
    setDraft(next);
    const keepTyped = () => {
      typedDraftRef.current = stored.typed ? { body: stored.body, stamp: stored.typed, shown: draftRef.current!.body } : null;
    };
    keepTyped();
    if (isCurrentBase) return;
    if (stored.baseBody === undefined) {
      setConflictDoc(currentDoc);
      setSaveStatus("error");
    } else {
      adoptRemote(currentDoc);
      keepTyped();
    }
  }, [adoptRemote, currentDoc, draftKey, instanceId, setConflictDoc, setDraft]);

  const [isSaving, setIsSaving] = useState(false);
  const sentBodyRef = useRef<string | null>(null);
  const save = useCallback(async (input: DocumentSaveInput<T>) => {
    sentBodyRef.current = input.body;
    setIsSaving(true);
    try {
      return await store.save(input);
    } finally {
      if (isMountedRef.current) setIsSaving(false);
    }
  }, [store]);

  const finishSave = useCallback((saved: T, sentFrom: string, acceptedSuggestionIds: string[] = []) => {
    const local = draftRef.current;
    clearStoredTabDraftIfMatches(draftKey, { ownerId: instanceId, expectedBody: sentFrom });
    if (acceptedSuggestionIds.length > 0) store.onSuggestionsAccepted(acceptedSuggestionIds);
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
    if (saved.latestRevisionNumber >= (currentDocRef.current?.latestRevisionNumber ?? 0)) {
      currentDocRef.current = saved;
      store.cache(saved);
    }
    store.onSaved();
  }, [draftKey, instanceId, setConflictDoc, setDraft, store, storeDraft]);

  const showIncluded = useCallback((revision: DocumentLiveRevision) => {
    const local = draftRef.current;
    const document = latestDocRef.current ?? currentDocRef.current;
    if (!local || !document) return;
    const wasDirty = local.body !== local.baseBody;
    const next = { body: local.body, baseBody: revision.body, baseRevisionId: revision.id };
    setDraft(next);
    const isSaved = next.body === next.baseBody;
    if (isSaved || !liveRef.current?.getSnapshot().isSaver) clearStoredTabDraftIfMatches(draftKey, { ownerId: instanceId });
    else storeDraft(next);
    currentDocRef.current = withRevision(document, revision);
    if (document.latestRevisionNumber < revision.number) {
      latestDocRef.current = currentDocRef.current;
      store.cache(currentDocRef.current);
    }
    if (conflictDocRef.current && conflictDocRef.current.latestRevisionNumber <= revision.number) {
      setConflictDoc(null);
      setSaveStatus("idle");
    }
    if (isSaved && wasDirty) setSaveStatus((status) => (status === "error" ? status : "saved"));
  }, [draftKey, instanceId, setConflictDoc, setDraft, store, storeDraft]);

  const mergeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(mergeTimerRef.current), []);
  const mergeLatest = useCallback(async (revisionNumber: number, failures = 0): Promise<void> => {
    clearTimeout(mergeTimerRef.current);
    const session = liveSession();
    if (!session?.getSnapshot().isSaver || conflictDocRef.current) return;
    try {
      const known = latestDocRef.current;
      const remote = known && known.latestRevisionNumber >= revisionNumber ? known : await store.load();
      if (liveSession() !== session || !session.getSnapshot().isSaver || conflictDocRef.current) return;
      if (!remote.latestRevisionId || session.mergeRevision(revisionOf(remote))) return;
      setConflictDoc(remote);
      setSaveStatus("error");
    } catch {
      if (!isMountedRef.current) return;
      const delay = RETRY_DELAYS_MS[Math.min(failures, RETRY_DELAYS_MS.length - 1)];
      mergeTimerRef.current = setTimeout(() => void mergeLatest(revisionNumber, failures + 1), delay);
    }
  }, [setConflictDoc, store]);

  const attach = useCallback((session: LiveDocumentSession | null): LiveDocumentOwner | null => {
    liveRef.current = session;
    if (!session) return null;
    let wasLive = false;
    return {
      getBase: () => draftRef.current && {
        body: draftRef.current.baseBody,
        revisionId: draftRef.current.baseRevisionId,
        typed: typedDraftRef.current?.shown === draftRef.current.body ? typedDraftRef.current : null,
      },
      onState: ({ status, isSaver }) => {
        setLive((current) => (current.status === status && current.isSaver === isSaver ? current : { status, isSaver }));
        if (status === "live") wasLive = true;
        if (status !== "off" || !wasLive) return;
        wasLive = false;
        const local = draftRef.current;
        const latest = latestDocRef.current;
        if (local) storeDraft(local);
        if (!latest || latest.latestRevisionNumber < (currentDocRef.current?.latestRevisionNumber ?? 0)) return;
        currentDocRef.current = latest;
        adoptRemote(latest);
      },
      onIncluded: showIncluded,
      onChanged: (revisionNumber) => void mergeLatest(revisionNumber),
      onConflict: () => {
        void store.load().then((remote) => {
          if (!isMountedRef.current) return;
          currentDocRef.current = remote;
          store.cache(remote);
          adoptRemote(remote);
        }).catch(() => undefined);
      },
    };
  }, [adoptRemote, mergeLatest, showIncluded, store, storeDraft]);

  const runLiveSave = useCallback(async (session: LiveDocumentSession, options: SaveOptions): Promise<boolean> => {
    let isApplied = options.body === undefined;
    let shared: { before: string; after: string } | null = null;
    const takeBack = async () => {
      if (!shared || !session.isLive) return;
      await session.settle();
      const local = draftRef.current;
      const restored = local && mergeRemoteMarkdown(shared.after, local.body, shared.before);
      if (typeof restored === "string") session.changeText(restored);
      await session.settle();
    };
    setSaveStatus("saving");
    for (let attempt = 0; attempt < MAX_LIVE_SAVE_ATTEMPTS; attempt += 1) {
      await session.settle();
      if (!isApplied && session.isLive) {
        const merged = mergeRemoteMarkdown(draftRef.current!.baseBody, draftRef.current!.body, options.body!);
        if (merged === null) break;
        const before = draftRef.current!.body;
        session.changeText(merged);
        isApplied = true;
        await session.settle();
        if (options.acceptedSuggestions) shared = { before, after: merged };
      }
      if (options.acceptedSuggestions && session.isLive && session.hasPendingSteps) {
        if (attempt < MAX_LIVE_SAVE_ATTEMPTS - 1) continue;
        await takeBack();
        if (!isMountedRef.current) return false;
        setSaveStatus("error");
        setSaveError(WAITING_MESSAGE);
        setFailedSaves((count) => count + 1);
        return false;
      }
      const confirmed = session.confirmed();
      const local = draftRef.current;
      const document = currentDocRef.current;
      if (!confirmed || !local || !document) {
        if (!isMountedRef.current) return false;
        return runSoloSaveRef.current(options);
      }
      if (confirmed.body === local.baseBody && options.title === undefined && !options.acceptedSuggestions) {
        setSaveError(null);
        setSaveStatus(local.body === local.baseBody ? "saved" : "idle");
        return true;
      }
      try {
        const saved = await save({
          document,
          title: options.title ?? document.title ?? null,
          body: confirmed.body,
          baseRevisionId: local.baseRevisionId,
          acceptedSuggestions: options.acceptedSuggestions,
          live: confirmed.stamp,
        });
        if (options.acceptedSuggestions?.length) store.onSuggestionsAccepted(options.acceptedSuggestions.map(({ id }) => id));
        if (saved.latestRevisionNumber > (latestDocRef.current?.latestRevisionNumber ?? 0) || options.title !== undefined) {
          latestDocRef.current = saved;
          store.cache(saved);
        }
        store.onSaved();
        if (saved.latestRevisionId !== local.baseRevisionId) await session.waitForIncluded(local.baseRevisionId);
        if (!isMountedRef.current) return true;
        setSaveError(null);
        setFailedSaves(0);
        setSaveStatus(draftRef.current?.body === draftRef.current?.baseBody ? "saved" : "idle");
        return true;
      } catch (error) {
        if (!isMountedRef.current) return false;
        if (isLockedDocumentApiError(error)) {
          await takeBack();
          setSaveStatus("error");
          setSaveError(LOCKED_MESSAGE);
          store.refresh();
          return false;
        }
        if (!(error instanceof ApiError) || error.status !== 409) {
          if (error instanceof ApiError && !isConnectivityError(error)) await takeBack();
          setSaveStatus("error");
          setSaveError(isConnectivityError(error) ? WAITING_MESSAGE : describeError(error, { action: "save the document" }).body);
          if (!(error instanceof ApiError) || error.status >= 500 || error.status === 429) setFailedSaves((count) => count + 1);
          return false;
        }
        await session.waitForIncluded(local.baseRevisionId);
        if (options.acceptedSuggestions) await takeBack();
        if (conflictDocRef.current) return false;
        if (options.acceptedSuggestions) {
          store.onSuggestionsRefused();
          break;
        }
      }
    }
    if (options.acceptedSuggestions) {
      setSaveStatus("idle");
      return false;
    }
    setSaveStatus("error");
    setSaveError("Document keeps changing elsewhere. Trying again.");
    setFailedSaves((count) => count + 1);
    return false;
  }, [save, store]);

  const runSoloSave = useCallback(async (options: SaveOptions): Promise<boolean> => {
    for (let attempt = 0; attempt < MAX_SAVE_ATTEMPTS; attempt += 1) {
      const local = draftRef.current;
      const document = currentDocRef.current;
      if (!local || !document) return false;
      const isAccepting = options.body !== undefined;
      if (!isAccepting && local.body === local.baseBody && !options.overrideBaseRevisionId && options.title === undefined) {
        clearStoredTabDraftIfMatches(draftKey, { ownerId: instanceId, expectedBody: local.body });
        setSaveError(null);
        return true;
      }
      setSaveStatus("saving");
      try {
        const saved = await save({
          title: options.title ?? document.title ?? null,
          document,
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
          store.refresh();
          return false;
        }
        if (!(error instanceof ApiError) || error.status !== 409) {
          setSaveStatus("error");
          setSaveError(isConnectivityError(error) ? WAITING_MESSAGE : describeError(error, { action: "save the document" }).body);
          if (!(error instanceof ApiError) || error.status >= 500 || error.status === 429) setFailedSaves((count) => count + 1);
          return false;
        }
        let remote: T;
        try {
          remote = await store.load();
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
        store.cache(remote);
        if (remote.lockedAt) {
          setConflictDoc(null);
          setSaveStatus("error");
          setSaveError(LOCKED_MESSAGE);
          return false;
        }
        if (!hasMerged) return false;
        if (isAccepting) {
          store.onSuggestionsRefused();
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
  }, [adoptRemote, draftKey, finishSave, instanceId, save, setConflictDoc, store]);

  const runSoloSaveRef = useRef(runSoloSave);
  runSoloSaveRef.current = runSoloSave;

  const runSave = useCallback(async ({ overrideBaseRevisionId, ...options }: SaveOptions): Promise<boolean> => {
    const isReconnecting = () => liveRef.current?.getSnapshot().status === "reconnecting";
    const hasNothingToSave = !liveRef.current?.hasPendingSteps
      && (isReadOnly || draftRef.current?.body === draftRef.current?.baseBody)
      && options.title === undefined && !options.acceptedSuggestions && !overrideBaseRevisionId;
    if (isReconnecting() && hasNothingToSave) return true;
    await liveRef.current?.resume();
    if (isReconnecting()) {
      setSaveStatus("error");
      setSaveError(WAITING_MESSAGE);
      setFailedSaves((count) => count + 1);
      return false;
    }
    const session = liveSession();
    if (!session) return runSoloSave({ overrideBaseRevisionId, ...options });
    if (isReadOnly && !session.hasPendingSteps) {
      setSaveError(null);
      setFailedSaves(0);
      setSaveStatus("idle");
      return true;
    }
    const conflicting = conflictDocRef.current;
    if (conflicting?.latestRevisionId && overrideBaseRevisionId) {
      const base = draftRef.current?.baseRevisionId ?? null;
      session.keepOver(revisionOf(conflicting));
      setConflictDoc(null);
      await session.waitForIncluded(base);
    }
    return runLiveSave(session, options);
  }, [isReadOnly, runLiveSave, runSoloSave, setConflictDoc]);

  const unsavedTitleRef = useRef<string | null>(null);
  const [unsavedTitle, setUnsavedTitle] = useState<string | null>(null);
  const keepTitle = useCallback((title: string | null) => {
    unsavedTitleRef.current = title;
    setUnsavedTitle(title);
  }, []);

  const saveDraft = useCallback(async ({ keepsTitle, ...options }: SaveOptions = {}): Promise<boolean> => {
    if (keepsTitle && options.title !== undefined) keepTitle(options.title);
    while (savingRef.current) await savingRef.current;
    const kept = unsavedTitleRef.current;
    const running = runSave({ ...options, title: options.title ?? kept ?? undefined });
    savingRef.current = running;
    try {
      const hasSaved = await running;
      if (hasSaved && kept !== null && unsavedTitleRef.current === kept) keepTitle(null);
      return hasSaved;
    } finally {
      savingRef.current = null;
    }
  }, [keepTitle, runSave]);

  const flush = useCallback(async (): Promise<boolean> => {
    if (conflictDocRef.current) return false;
    if (!(await saveDraft())) return false;
    if (liveSession()) return true;
    const local = draftRef.current;
    return local === null || local.body === local.baseBody ? true : saveDraft();
  }, [saveDraft]);

  const acceptSuggestions = useCallback(
    (acceptedSuggestions: AcceptedDocumentSuggestion[], body: string) => saveDraft({ acceptedSuggestions, body }),
    [saveDraft],
  );

  const renameDocument = useCallback(
    (title: string, { keepsTitle }: { keepsTitle?: boolean } = {}) => saveDraft({ title, keepsTitle }),
    [saveDraft],
  );

  const saveOnLeave = useCallback((isLeavingPage: boolean) => {
    const local = draftRef.current;
    const document = currentDocRef.current;
    if (!local || !document || local.body === local.baseBody) return;
    const session = liveSession();
    const confirmed = session && !session.hasPendingSteps ? session.confirmed() : null;
    const typed = liveRef.current?.typed() ?? null;
    const body = typed?.body ?? local.body;
    if (session && confirmed && !session.getSnapshot().isSaver && session.hasOtherWriters) {
      clearStoredTabDraftIfMatches(draftKey, { ownerId: instanceId });
      return;
    }
    if (isLeavingPage || isStoredDraftOwnedBy(loadStoredTabDraft(draftKey), instanceId)) storeDraft({ ...local, body, typed: typed?.includesLive });
    if (conflictDocRef.current || saveErrorRef.current || document.lockedAt) return;
    if (savingRef.current && !isLeavingPage && (!typed || body === sentBodyRef.current)) return;
    const saving = store
      .save({
        document,
        title: document.title ?? null,
        body,
        baseRevisionId: local.baseRevisionId,
        ...(confirmed ? { live: confirmed.stamp } : {}),
        ...(typed ? { includesLive: typed.includesLive } : {}),
        ...(isLeavingPage ? { isLeavingPage } : {}),
      })
      .then((saved) => {
        if (!isLeavingPage) finishSave(saved, body);
      })
      .catch(() => undefined);
    if (!isLeavingPage) session?.closeAfter(saving);
  }, [draftKey, finishSave, instanceId, store, storeDraft]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      saveOnLeave(false);
    };
  }, [saveOnLeave]);

  useEffect(() => {
    const leave = () => saveOnLeave(true);
    window.addEventListener("pagehide", leave);
    return () => window.removeEventListener("pagehide", leave);
  }, [saveOnLeave]);

  const isDirty = draft !== null && draft.body !== draft.baseBody;
  const isLocked = Boolean(currentDoc?.lockedAt);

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

  const savesHere = live.status === "off" || (live.status === "live" && live.isSaver);
  useEffect(() => {
    if (!isDirty || !savesHere || isLocked || conflictDoc || saveStatus === "error" || isSaving) return;
    const latest = live.isSaver ? (dirtySinceRef.current ?? Date.now()) + MAX_SAVE_WAIT_MS - Date.now() : AUTOSAVE_DEBOUNCE_MS;
    const timer = setTimeout(() => void saveDraft(), Math.max(0, Math.min(AUTOSAVE_DEBOUNCE_MS, latest)));
    return () => clearTimeout(timer);
  }, [conflictDoc, draft?.body, isDirty, isLocked, isSaving, live.isSaver, saveDraft, saveStatus, savesHere]);

  useEffect(() => {
    const needsSave = unsavedTitle !== null || (isDirty && savesHere) || (saveError === WAITING_MESSAGE && live.status === "live");
    if (failedSaves === 0 || !needsSave || isLocked || conflictDoc || saveStatus !== "error") return;
    const retry = () => void saveDraft();
    const timer = setTimeout(retry, RETRY_DELAYS_MS[Math.min(failedSaves, RETRY_DELAYS_MS.length) - 1]);
    window.addEventListener("online", retry);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("online", retry);
    };
  }, [conflictDoc, failedSaves, isDirty, isLocked, live.status, saveDraft, saveError, saveStatus, savesHere, unsavedTitle]);

  const updateDraftBody = useCallback((edited: string, previous?: string) => {
    const local = draftRef.current;
    if (!local) return;
    const session = liveSession();
    if (session) {
      const next = { ...local, body: edited };
      setDraft(next);
      if (session.getSnapshot().isSaver) storeDraft(next);
      if (!conflictDocRef.current) setSaveStatus((status) => (status === "saving" ? status : "idle"));
      return;
    }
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
    const session = liveSession();
    if (session && remote.latestRevisionId) {
      session.replaceWith(revisionOf(remote));
      return;
    }
    clearStoredTabDraftIfMatches(draftKey, { ownerId: instanceId });
    setDraft({ body: remote.body, baseBody: remote.body, baseRevisionId: remote.latestRevisionId });
    currentDocRef.current = remote;
    store.cache(remote);
    setConflictDoc(null);
    setSaveError(null);
    setSaveStatus("idle");
  }, [draftKey, instanceId, setConflictDoc, setDraft, store]);

  const changeMode = useCallback(async (next: DocumentEditorMode): Promise<boolean> => {
    if (next !== "editing" && !(await flush())) return false;
    setChosenMode(next);
    return true;
  }, [flush]);

  const canEdit = !isLocked && !isHistoricalPreview && !isReadOnly;
  const readersCanSuggest = readersSuggest && isReadOnly && !isLocked && !isHistoricalPreview;
  const isReaderSuggesting = readersCanSuggest && chosenMode === "suggesting";
  const mode: DocumentEditorMode = canEdit || isDirty || isReaderSuggesting ? chosenMode ?? defaultMode : "viewing";

  const { companyId, id: documentId } = currentDoc ?? { companyId: null, id: null };
  const hasRevision = Boolean(currentDoc?.latestRevisionId);
  const liveBinding = useMemo<LiveDocumentBinding | undefined>(
    () => (companyId && documentId && hasRevision ? { companyId, documentId, attach } : undefined),
    [attach, companyId, documentId, hasRevision],
  );
  useEffect(() => {
    if (!conflictDoc && live.status === "off") liveRef.current?.retry();
  }, [conflictDoc, live.status]);

  return {
    live: liveBinding,
    mode,
    canEdit,
    readersCanSuggest,
    draftBody: draft?.body ?? currentDoc?.body ?? "",
    isDirty,
    saveStatus,
    saveError,
    unsavedTitle,
    isWaitingForConnection: saveError === WAITING_MESSAGE || (isDirty && !saveError && live.status === "reconnecting"),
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
