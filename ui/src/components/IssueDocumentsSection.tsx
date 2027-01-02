import { uiStyle } from "@/lib/ui-refresh";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient } from "@tanstack/react-query";
import type {
  Agent,
  DocumentRevision,
  FeedbackDataSharingPreference,
  FeedbackVote,
  FeedbackVoteValue,
  Issue,
  IssueDocument,
} from "@paperclipai/shared";
import { isArtifactReviewDocumentKey, isSystemIssueDocumentKey } from "@paperclipai/shared";
import { useLocation } from "@/lib/router";
import { ApiError } from "../api/client";
import { issuesApi } from "../api/issues";
import { loadStoredTabDraft, saveStoredTabDraft } from "../lib/document-drafts";
import { describeError } from "../api/errors";
import { loadStructuredDraft, saveStructuredDraft } from "../lib/composer-draft";
import { copyTextToClipboard } from "../lib/clipboard";
import { deriveDocumentRevisionState } from "../lib/document-revisions";
import { buildDocumentAnnotationHash, parseDocumentAnnotationHash } from "../lib/document-annotation-hash";
import type { CompanyUserProfile } from "../lib/company-members";
import { queryKeys } from "../lib/queryKeys";
import { isGeneralTaskDocumentKey } from "../lib/issue-artifacts";
import { useDraftOwner } from "../hooks/useDraftOwner";
import { cn } from "../lib/utils";
import { FoldCurtain } from "./FoldCurtain";
import { DocumentAnnotationsCountChip, IssueDocumentAnnotations } from "./IssueDocumentAnnotations";
import { MarkdownBody, type MarkdownExternalReferenceMap } from "./MarkdownBody";
import { DocumentMarkdownBody } from "./DocumentMarkdownBody";
import type { MentionOption } from "./LazyMarkdownEditor";
import { IssueDocumentInlineEditor, type IssueDocumentInlineEditorRef } from "./IssueDocumentInlineEditor";
import { documentTabDraftKey, moveOlderTabDraft } from "./task-side-panel/useDocumentTabEditor";
import { LazyDocumentEditor } from "./document-editor/LazyDocumentEditor";
import { OutputFeedbackButtons } from "./OutputFeedbackButtons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Check, Copy, Diff, Download, FilePenLine, FileText, Lock, MoreHorizontal, Plus, Trash2, Unlock, X } from "lucide-react";
import { DocumentDiffModal } from "./DocumentDiffModal";
import { DocumentFrameHeader, type DocumentFrameHeaderRevisionActor } from "./DocumentFrameHeader";
import { Badge } from "@/components/ui/badge";

type NewDocumentDraft = {
  key: string;
  title: string;
  body: string;
};

const UNSAVED_EDIT_RECHECK_MS = 1_500;
const DOCUMENT_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;
const getFoldedDocumentsStorageKey = (issueId: string) => `paperclip:issue-document-folds:${issueId}`;

function loadFoldedDocumentKeys(issueId: string) {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(getFoldedDocumentsStorageKey(issueId));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === "string") : [];
  } catch {
    return [];
  }
}

function saveFoldedDocumentKeys(issueId: string, keys: string[]) {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(getFoldedDocumentsStorageKey(issueId), JSON.stringify(keys));
}

function renderFoldableBody(
  body: string,
  className?: string,
  externalReferences?: MarkdownExternalReferenceMap,
  galleryTarget?: { documentKey: string; revisionId?: string; currentIssueId?: string },
) {
  return (
    <FoldCurtain>
      {galleryTarget ? (
        <DocumentMarkdownBody {...galleryTarget} className={className} softBreaks={false} externalReferences={externalReferences}>
          {body}
        </DocumentMarkdownBody>
      ) : (
        <MarkdownBody className={className} softBreaks={false} externalReferences={externalReferences}>
          {body}
        </MarkdownBody>
      )}
    </FoldCurtain>
  );
}

function isPlanKey(key: string) {
  return key.trim().toLowerCase() === "plan";
}

function generalDocumentKeyError(key: string): string | null {
  if (isGeneralTaskDocumentKey(key)) return null;
  if (isPlanKey(key)) return "Create and revise Plans in the task conversation.";
  if (isArtifactReviewDocumentKey(key)) return "Review this document through its work product.";
  return "This document key is reserved for task state.";
}

function titlesMatchKey(title: string | null | undefined, key: string) {
  return (title ?? "").trim().toLowerCase() === key.trim().toLowerCase();
}

function isDocumentConflictError(error: unknown) {
  return error instanceof ApiError && error.status === 409;
}

function newDocumentDraftStorageKey(scope: string) {
  return `paperclip:new-document-draft:v1:${scope}`;
}

function loadStoredNewDocumentDraft(scope: string | null): NewDocumentDraft | null {
  if (!scope) return null;
  const stored = loadStructuredDraft<Partial<NewDocumentDraft & { isNew: boolean }> | null>(newDocumentDraftStorageKey(scope), null);
  if (!stored || stored.isNew === false || typeof stored.key !== "string" || typeof stored.title !== "string" || typeof stored.body !== "string") return null;
  return { key: stored.key, title: stored.title, body: stored.body };
}

function clearStoredNewDocumentDraft(scope: string | null) {
  if (!scope) return;
  try { localStorage.removeItem(newDocumentDraftStorageKey(scope)); } catch { /* Storage may be unavailable. */ }
}

function downloadDocumentFile(key: string, body: string) {
  const blob = new Blob([body], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `${key}.md`;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function getRevisionActor(
  revision: DocumentRevision,
  maps: {
    agentMap?: ReadonlyMap<string, Pick<Agent, "id" | "name"> & Partial<Pick<Agent, "icon" | "appearance">>>;
    userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
  },
): DocumentFrameHeaderRevisionActor {
  if (revision.createdByAgentId) {
    const agent = maps.agentMap?.get(revision.createdByAgentId);
    return {
      kind: "agent",
      name: agent?.name ?? revision.createdByAgentId.slice(0, 8),
      agentIcon: agent?.icon ?? null,
      agent: agent ?? { id: revision.createdByAgentId },
    };
  }
  if (revision.createdByUserId) {
    const profile = maps.userProfileMap?.get(revision.createdByUserId);
    return {
      kind: "user",
      name: profile?.label ?? (revision.createdByUserId === "local-board" ? "Local user" : revision.createdByUserId.slice(0, 8)),
      imageUrl: profile?.image ?? null,
    };
  }
  return { kind: "system", name: "System" };
}

function toDocumentSummary(document: IssueDocument) {
  return {
    id: document.id,
    companyId: document.companyId,
    issueId: document.issueId,
    key: document.key,
    title: document.title,
    format: document.format,
    latestRevisionId: document.latestRevisionId,
    latestRevisionNumber: document.latestRevisionNumber,
    createdByAgentId: document.createdByAgentId,
    createdByUserId: document.createdByUserId,
    updatedByAgentId: document.updatedByAgentId,
    updatedByUserId: document.updatedByUserId,
    lockedAt: document.lockedAt,
    lockedByAgentId: document.lockedByAgentId,
    lockedByUserId: document.lockedByUserId,
    sourceTrust: document.sourceTrust,
    createdAt: document.createdAt,
    updatedAt: document.updatedAt,
  };
}

function syncDetailCache(queryClient: QueryClient, document: IssueDocument) {
  queryClient.setQueryData<Issue | undefined>(
    queryKeys.issues.detail(document.issueId),
    (current) => {
      if (!current) return current;
      const summary = toDocumentSummary(document);
      const summaries = current.documentSummaries ?? [];
      return {
        ...current,
        planDocument: document.key === "plan" ? document : current.planDocument ?? null,
        documentSummaries: summaries.some((entry) => entry.key === document.key)
          ? summaries.map((entry) => entry.key === document.key ? summary : entry)
          : [...summaries, summary],
        legacyPlanDocument: document.key === "plan" ? null : current.legacyPlanDocument ?? null,
      };
    },
  );
}

function AccountIssueDocumentsSection({
  issue,
  canDeleteDocuments,
  canManageDocumentLocks = false,
  generalDocumentsOnly = false,
  feedbackVotes = [],
  feedbackDataSharingPreference = "prompt",
  feedbackTermsUrl = null,
  mentions,
  imageUploadHandler,
  onVote,
  extraActions,
  agentMap,
  userProfileMap,
  defaultAnnotationPanelOpenKeys,
  defaultAnnotationFocusedThreadIds,
  forceEditDocumentKey,
  externalReferences,
}: {
  issue: Issue;
  canDeleteDocuments: boolean;
  canManageDocumentLocks?: boolean;
  /** The chat shell keeps Plans in the conversation and file reviews on their work products. */
  generalDocumentsOnly?: boolean;
  feedbackVotes?: FeedbackVote[];
  feedbackDataSharingPreference?: FeedbackDataSharingPreference;
  feedbackTermsUrl?: string | null;
  mentions?: MentionOption[];
  imageUploadHandler?: (file: File) => Promise<string>;
  onVote?: (
    revisionId: string,
    vote: FeedbackVoteValue,
    options?: { allowSharing?: boolean; reason?: string },
  ) => Promise<void>;
  extraActions?: ReactNode;
  agentMap?: ReadonlyMap<string, Pick<Agent, "id" | "name"> & Partial<Pick<Agent, "icon" | "appearance">>>;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile>;
  /**
   * Seed which document annotation panels are open on first render. Mostly useful
   * for Storybook / screenshot harnesses; runtime callers usually omit this.
   */
  defaultAnnotationPanelOpenKeys?: string[];
  /** Per-doc seed for the focused annotation thread id (Storybook-only). */
  defaultAnnotationFocusedThreadIds?: Readonly<Record<string, string>>;
  /** Force a doc into edit mode on mount (Storybook-only). */
  forceEditDocumentKey?: string | null;
  externalReferences?: MarkdownExternalReferenceMap;
}) {
  const queryClient = useQueryClient();
  const location = useLocation();
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<NewDocumentDraft | null>(null);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const inlineEditorRef = useRef<IssueDocumentInlineEditorRef>(null);
  const draftOwner = useDraftOwner();
  const newDraftScope = draftOwner !== undefined
    ? `${draftOwner}:${issue.id}:${generalDocumentsOnly ? "general" : "all"}`
    : null;
  const [foldedDocumentKeys, setFoldedDocumentKeys] = useState<string[]>(() => loadFoldedDocumentKeys(issue.id));
  const [annotationPanelOpenKeys, setAnnotationPanelOpenKeys] = useState<string[]>(
    () => (defaultAnnotationPanelOpenKeys ?? []),
  );
  const [copiedDocumentKey, setCopiedDocumentKey] = useState<string | null>(null);
  const [highlightDocumentKey, setHighlightDocumentKey] = useState<string | null>(null);
  const [revisionMenuOpenKey, setRevisionMenuOpenKey] = useState<string | null>(null);
  const [selectedRevisionIds, setSelectedRevisionIds] = useState<Record<string, string | null>>({});
  const [handledRevisionHash, setHandledRevisionHash] = useState<{ target: string; latestRevisionId: string | null } | null>(null);
  const documentHashTarget = useMemo(() => parseDocumentAnnotationHash(location.hash), [location.hash]);
  const revisionTarget = documentHashTarget?.revisionId
    ? buildDocumentAnnotationHash({ ...documentHashTarget, image: undefined }) : null;
  const revisionsQueryDocumentKey = revisionMenuOpenKey ?? (documentHashTarget?.revisionId ? documentHashTarget.documentKey : null);
  const [diffViewKey, setDiffViewKey] = useState<string | null>(null);
  const copiedDocumentTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hasScrolledToHashRef = useRef(false);
  const { data: documents } = useQuery({
    queryKey: queryKeys.issues.documents(issue.id),
    queryFn: () => issuesApi.listDocuments(issue.id),
  });

  const { data: activeDocumentRevisions, isFetching: isFetchingDocumentRevisions, isError: revisionsQueryFailed } = useQuery({
    queryKey: revisionsQueryDocumentKey
      ? queryKeys.issues.documentRevisions(issue.id, revisionsQueryDocumentKey)
      : ["issues", "document-revisions", issue.id, "__idle__"],
    queryFn: async () => {
      if (!revisionsQueryDocumentKey) return [];
      return issuesApi.listDocumentRevisions(issue.id, revisionsQueryDocumentKey);
    },
    enabled: Boolean(revisionsQueryDocumentKey),
  });

  const invalidateIssueDocuments = useCallback(() => {
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issue.id) });
    queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issue.id) });
    queryClient.invalidateQueries({
      predicate: (query) =>
        Array.isArray(query.queryKey)
        && query.queryKey.includes(issue.id)
        && (
          query.queryKey.includes("document-revisions")
          || query.queryKey.includes("document-annotations")
          || query.queryKey.includes("revisions")
        ),
    });
  }, [issue.id, queryClient]);

  const syncDocumentCaches = useCallback((document: IssueDocument) => {
    // Only a complete document can replace a list row; the refetch fills the gap.
    if (typeof document?.key !== "string") return;
    if (isSystemIssueDocumentKey(document.key)) return;
    queryClient.setQueryData<IssueDocument[] | undefined>(
      queryKeys.issues.documents(issue.id),
      (current) => {
        if (!current) return [document];
        const existingIndex = current.findIndex((entry) => entry.key === document.key);
        if (existingIndex === -1) return [...current, document];
        return current.map((entry, index) => index === existingIndex ? document : entry);
      },
    );
    syncDetailCache(queryClient, document);
  }, [issue.id, queryClient]);

  const createDocument = useMutation({
    mutationFn: ({ key, title, body, baseRevisionId = null }: NewDocumentDraft & { baseRevisionId?: string | null }) =>
      issuesApi.upsertDocument(issue.id, key, { title: title || null, format: "markdown", body, baseRevisionId }),
  });

  const deleteDocument = useMutation({
    mutationFn: (key: string) => issuesApi.deleteDocument(issue.id, key),
    onSuccess: () => {
      setError(null);
      setConfirmDeleteKey(null);
      invalidateIssueDocuments();
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to delete document");
    },
  });

  const restoreDocumentRevision = useMutation({
    mutationFn: ({ key, revisionId }: { key: string; revisionId: string }) =>
      issuesApi.restoreDocumentRevision(issue.id, key, revisionId),
    onSuccess: (document, variables) => {
      syncDocumentCaches(document);
      setSelectedRevisionIds((current) => ({ ...current, [variables.key]: null }));
      setError(null);
      invalidateIssueDocuments();
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to restore document revision");
    },
  });

  const setDocumentLock = useMutation({
    mutationFn: ({ key, locked }: { key: string; locked: boolean }) =>
      locked ? issuesApi.lockDocument(issue.id, key) : issuesApi.unlockDocument(issue.id, key),
    onSuccess: (document) => {
      syncDocumentCaches(document);
      setEditingKey((current) => current === document.key ? null : current);
      setError(null);
      invalidateIssueDocuments();
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "Failed to update document lock");
    },
  });

  const sortedDocuments = useMemo(() => {
    // A keyless row cannot be rendered or edited; skip it instead of failing the whole page.
    return (documents ?? []).filter((doc) =>
      typeof doc?.key === "string"
      && (!generalDocumentsOnly || isGeneralTaskDocumentKey(doc.key))
      && !isSystemIssueDocumentKey(doc.key),
    ).sort((a, b) => {
      if (a.key === "plan" && b.key !== "plan") return -1;
      if (a.key !== "plan" && b.key === "plan") return 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  }, [documents, generalDocumentsOnly]);

  const feedbackVoteByTargetId = useMemo(() => {
    const map = new Map<string, FeedbackVoteValue>();
    for (const feedbackVote of feedbackVotes) {
      if (feedbackVote.targetType !== "issue_document_revision") continue;
      map.set(feedbackVote.targetId, feedbackVote.vote);
    }
    return map;
  }, [feedbackVotes]);

  const hasRealPlan = sortedDocuments.some((doc) => doc.key === "plan");
  const legacyPlanDocument = generalDocumentsOnly ? null : issue.legacyPlanDocument;
  const isEmpty = sortedDocuments.length === 0 && !legacyPlanDocument;
  const newGeneralDocumentKeyError = draft && generalDocumentsOnly ? generalDocumentKeyError(draft.key) : null;
  const newDocumentKeyError = newGeneralDocumentKeyError
    ?? (draft && draft.key.trim().length > 0 && !DOCUMENT_KEY_PATTERN.test(draft.key.trim())
      ? "Use lowercase letters, numbers, -, or _, and start with a letter or number."
      : null);

  const beginNewDocument = () => {
    setDraft(loadStoredNewDocumentDraft(newDraftScope) ?? { key: "", title: "", body: "" });
    setError(null);
  };

  const beginEdit = (key: string) => {
    setFoldedDocumentKeys((current) => current.filter((entry) => entry !== key));
    setEditingKey(key);
    setError(null);
  };

  const initialEditAppliedRef = useRef(false);
  useEffect(() => {
    if (!forceEditDocumentKey) return;
    if (initialEditAppliedRef.current) return;
    const target = (documents ?? []).find((entry) => entry.key === forceEditDocumentKey);
    if (!target) return;
    initialEditAppliedRef.current = true;
    beginEdit(forceEditDocumentKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [forceEditDocumentKey, documents]);

  const cancelDraft = () => {
    clearStoredNewDocumentDraft(newDraftScope);
    setDraft(null);
    setError(null);
  };

  const commitDraft = async (options?: { closesAfterSave?: boolean }) => {
    if (!draft || createDocument.isPending) return;
    const key = draft.key.trim().toLowerCase();
    const title = isPlanKey(key) ? "" : draft.title.trim();
    if (newGeneralDocumentKeyError) {
      setError(newGeneralDocumentKeyError);
      return;
    }
    if (!key || !draft.body.trim()) {
      setError("Document key and body are required");
      return;
    }
    if (!DOCUMENT_KEY_PATTERN.test(key)) {
      setError("Document key must start with a letter or number and use only lowercase letters, numbers, -, or _.");
      return;
    }
    const isSameDocument = (other: NewDocumentDraft | null) => other?.key.trim().toLowerCase() === key;
    const readLatestTitle = () => {
      const retained = loadStoredNewDocumentDraft(newDraftScope);
      return retained && isSameDocument(retained) && !isPlanKey(key) ? retained.title.trim() : title;
    };
    const finish = (saved: IssueDocument) => {
      const retained = loadStoredNewDocumentDraft(newDraftScope);
      const hasLaterText = retained !== null && isSameDocument(retained) && retained.body !== draft.body;
      if (hasLaterText) {
        saveStoredTabDraft(documentTabDraftKey(draftOwner, issue.id, key), {
          body: retained.body,
          baseRevisionId: saved.latestRevisionId,
          baseBody: saved.body,
        });
      }
      syncDocumentCaches(saved);
      invalidateIssueDocuments();
      setError(null);
      if (retained && !isSameDocument(retained)) return;
      clearStoredNewDocumentDraft(newDraftScope);
      setDraft((current) => (isSameDocument(current) ? null : current));
      setEditingKey(hasLaterText || !options?.closesAfterSave ? key : null);
    };
    let created: IssueDocument | null = null;
    try {
      created = await createDocument.mutateAsync({ key, title, body: draft.body });
      for (let savedTitle = title, latest = readLatestTitle(); latest !== savedTitle; latest = readLatestTitle()) {
        created = await createDocument.mutateAsync({ key, title: latest, body: draft.body, baseRevisionId: created.latestRevisionId });
        savedTitle = latest;
      }
      finish(created);
    } catch (failure) {
      if (created) {
        finish(created);
        setError("The document was created, but its new title could not be saved.");
        return;
      }
      if (!isDocumentConflictError(failure)) {
        setError(describeError(failure, { action: "save the document" }).body);
        return;
      }
      const existing = await issuesApi.getDocument(issue.id, key).catch(() => null);
      if (existing?.body === draft.body && (existing.title ?? "") === title) finish(existing);
      else setError("A document with this key already exists. Choose another key.");
    }
  };

  const copyDocumentBody = useCallback(async (key: string, body: string) => {
    try {
      await copyTextToClipboard(body);
      setCopiedDocumentKey(key);
      if (copiedDocumentTimerRef.current) {
        clearTimeout(copiedDocumentTimerRef.current);
      }
      copiedDocumentTimerRef.current = setTimeout(() => {
        setCopiedDocumentKey((current) => current === key ? null : current);
      }, 1400);
    } catch {
      setError("Could not copy document");
    }
  }, []);

  const getDocumentRevisions = useCallback((key: string) => {
    const cached = queryClient.getQueryData<DocumentRevision[]>(queryKeys.issues.documentRevisions(issue.id, key));
    if (cached) return cached;
    if (revisionsQueryDocumentKey === key) return activeDocumentRevisions ?? [];
    return [];
  }, [activeDocumentRevisions, issue.id, queryClient, revisionsQueryDocumentKey]);

  const returnToLatestRevision = useCallback((key: string) => {
    setSelectedRevisionIds((current) => ({ ...current, [key]: null }));
    setError(null);
  }, []);

  const previewRevision = useCallback((doc: IssueDocument, revisionId: string) => {
    const revisionState = deriveDocumentRevisionState(doc, getDocumentRevisions(doc.key));
    const selectedRevision = revisionState.revisions.find((revision) => revision.id === revisionId);
    if (!selectedRevision) return false;
    if (selectedRevision.id === revisionState.currentRevision.id) {
      returnToLatestRevision(doc.key);
      return true;
    }
    setEditingKey((current) => current === doc.key ? null : current);
    setFoldedDocumentKeys((current) => current.filter((entry) => entry !== doc.key));
    setSelectedRevisionIds((current) => ({ ...current, [doc.key]: selectedRevision.id }));
    setError(null);
    return true;
  }, [getDocumentRevisions, returnToLatestRevision]);

  const toggleDocumentLock = async (doc: IssueDocument, locked: boolean) => {
    if (!canManageDocumentLocks || setDocumentLock.isPending) return;
    if (locked && editingKey === doc.key && !(await inlineEditorRef.current?.flush())) {
      setError("Your changes are not saved yet. Save them before you lock the document.");
      return;
    }
    setDocumentLock.mutate({ key: doc.key, locked });
  };

  const handleDraftBlur = async (event: React.FocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
    if (event.currentTarget.contains(next) || next?.closest("[data-document-floating]")) return;
    await commitDraft({ closesAfterSave: true });
  };

  const handleDraftKeyDown = async (event: React.KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.key === "Escape") {
      event.preventDefault();
      cancelDraft();
      return;
    }
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      await commitDraft();
    }
  };

  useEffect(() => {
    setFoldedDocumentKeys(loadFoldedDocumentKeys(issue.id));
    setHandledRevisionHash(null);
    setSelectedRevisionIds({});
  }, [issue.id]);

  useEffect(() => {
    hasScrolledToHashRef.current = false;
  }, [issue.id, location.hash]);

  useEffect(() => {
    const validKeys = new Set(sortedDocuments.map((doc) => doc.key));
    setFoldedDocumentKeys((current) => {
      const next = current.filter((key) => validKeys.has(key));
      if (next.length !== current.length) {
        saveFoldedDocumentKeys(issue.id, next);
      }
      return next;
    });
  }, [issue.id, sortedDocuments]);

  useEffect(() => {
    saveFoldedDocumentKeys(issue.id, foldedDocumentKeys);
  }, [issue.id, foldedDocumentKeys]);

  useEffect(() => {
    const documentKey = documentHashTarget?.documentKey;
    if (!documentKey) return;
    const targetExists = sortedDocuments.some((doc) => doc.key === documentKey)
      || (documentKey === "plan" && Boolean(issue.legacyPlanDocument));
    if (!targetExists || hasScrolledToHashRef.current) return;
    setFoldedDocumentKeys((current) => current.filter((key) => key !== documentKey));
    const element = document.getElementById(`document-${documentKey}`);
    if (!element) return;
    hasScrolledToHashRef.current = true;
    setHighlightDocumentKey(documentKey);
    element.scrollIntoView({ behavior: "smooth", block: "center" });
    const timer = setTimeout(() => setHighlightDocumentKey((current) => current === documentKey ? null : current), 3000);
    return () => clearTimeout(timer);
  }, [issue.legacyPlanDocument, documentHashTarget, sortedDocuments]);

  useEffect(() => {
    if (!documentHashTarget?.revisionId) return;
    const doc = sortedDocuments.find((entry) => entry.key === documentHashTarget.documentKey);
    if (!doc) return;
    if (handledRevisionHash?.target === revisionTarget && handledRevisionHash.latestRevisionId === doc.latestRevisionId) return;
    if (revisionsQueryFailed) {
      setError("Could not load the reviewed revision. Try opening the link again.");
      return;
    }
    if (!getDocumentRevisions(doc.key).some((revision) => revision.id === documentHashTarget.revisionId)
      && doc.latestRevisionId !== documentHashTarget.revisionId) {
      if (!isFetchingDocumentRevisions && activeDocumentRevisions !== undefined) {
        setError("The reviewed revision is unavailable.");
      }
      return;
    }
    if (previewRevision(doc, documentHashTarget.revisionId)) setHandledRevisionHash({ target: revisionTarget!, latestRevisionId: doc.latestRevisionId });
  }, [activeDocumentRevisions, documentHashTarget, getDocumentRevisions, handledRevisionHash, isFetchingDocumentRevisions, previewRevision, revisionTarget, revisionsQueryFailed, sortedDocuments]);

  useEffect(() => {
    return () => {
      if (copiedDocumentTimerRef.current) {
        clearTimeout(copiedDocumentTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!draft || !newDraftScope) return;
    if (draft.key || draft.title || draft.body) saveStructuredDraft(newDocumentDraftStorageKey(newDraftScope), draft);
    else clearStoredNewDocumentDraft(newDraftScope);
  }, [draft, newDraftScope]);

  const sortedDocumentsRef = useRef(sortedDocuments);
  sortedDocumentsRef.current = sortedDocuments;
  const areDocumentsLoaded = documents !== undefined;
  useEffect(() => {
    if (!areDocumentsLoaded || !newDraftScope) return;
    const stored = loadStoredNewDocumentDraft(newDraftScope);
    if (stored) setDraft((current) => current ?? stored);
    for (const { key } of sortedDocumentsRef.current) moveOlderTabDraft(draftOwner, issue.id, key);
    const findUnsaved = () => sortedDocumentsRef.current.find((doc) => {
      const edit = loadStoredTabDraft(documentTabDraftKey(draftOwner, issue.id, doc.key));
      return edit !== null && edit.body !== doc.body;
    });
    if (!findUnsaved()) return;
    const timer = setTimeout(() => {
      const unsaved = findUnsaved();
      if (unsaved) setEditingKey((current) => current ?? unsaved.key);
    }, UNSAVED_EDIT_RECHECK_MS);
    return () => clearTimeout(timer);
  }, [areDocumentsLoaded, draftOwner, issue.id, newDraftScope]);

  const documentBodyShellClassName = "mt-3";
  const documentBodyPaddingClassName = "";
  const documentBodyContentClassName = "paperclip-edit-in-place-content min-h-(--sz-220px) text-sm leading-7";
  const toggleFoldedDocument = (key: string) => {
    setFoldedDocumentKeys((current) =>
      current.includes(key)
        ? current.filter((entry) => entry !== key)
        : [...current, key],
    );
  };
  const setAnnotationPanelOpen = useCallback((key: string, nextOpen: boolean) => {
    setAnnotationPanelOpenKeys((current) => {
      const isOpen = current.includes(key);
      if (nextOpen && !isOpen) return [...current, key];
      if (!nextOpen && isOpen) return current.filter((entry) => entry !== key);
      return current;
    });
    if (nextOpen) {
      setFoldedDocumentKeys((current) => current.filter((entry) => entry !== key));
    }
  }, []);
  const toggleAnnotationPanel = useCallback((key: string) => {
    setAnnotationPanelOpenKeys((current) => {
      if (current.includes(key)) return current.filter((entry) => entry !== key);
      setFoldedDocumentKeys((folded) => folded.filter((entry) => entry !== key));
      return [...current, key];
    });
  }, []);

  return (
    <div className="space-y-3">
      {isEmpty && !draft ? (
        <div className="flex flex-wrap items-center justify-end gap-2 min-w-0">
          {extraActions}
          <Button variant="outline" size="sm" onClick={beginNewDocument} className="shrink-0">
            <Plus className="mr-1.5 h-3.5 w-3.5" />
            <span className="hidden sm:inline">New document</span>
            <span className="sm:hidden">New</span>
          </Button>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <h3 className="w-full text-sm font-medium text-muted-foreground shrink-0 sm:w-auto">Documents</h3>
          <div className="flex flex-wrap items-center gap-2 min-w-0 sm:ml-auto">
            {extraActions}
            <Button variant="outline" size="sm" onClick={beginNewDocument} className="shrink-0">
              <Plus className="mr-1.5 h-3.5 w-3.5" />
              <span className="hidden sm:inline">New document</span>
              <span className="sm:hidden">New</span>
            </Button>
          </div>
        </div>
      )}

      {error && <p className="text-xs text-destructive">{error}</p>}

      {draft && (
        <div
          className="space-y-3 rounded-lg border border-border bg-accent/10 p-3"
          onBlurCapture={handleDraftBlur}
          onKeyDown={handleDraftKeyDown}
        >
          <Input
            autoFocus
            value={draft.key}
            onChange={(event) =>
              setDraft((current) => current ? { ...current, key: event.target.value.toLowerCase() } : current)
            }
            placeholder="Document key"
          />
          {newDocumentKeyError && (
            <p className="text-xs text-destructive">{newDocumentKeyError}</p>
          )}
          {!isPlanKey(draft.key) && (
            <Input
              value={draft.title}
              onChange={(event) =>
                setDraft((current) => current ? { ...current, title: event.target.value } : current)
              }
              placeholder="Optional title"
            />
          )}
          <LazyDocumentEditor
            value={draft.body}
            onChange={(body) =>
              setDraft((current) => current ? { ...current, body } : current)
            }
            ariaLabel="New document"
            companyId={issue.companyId}
            currentIssueId={issue.id}
            mentions={mentions}
            imageUploadHandler={imageUploadHandler}
            onSubmit={() => void commitDraft()}
          />
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" size="sm" onClick={cancelDraft}>
              <X className="mr-1.5 h-3.5 w-3.5" />
              Cancel
            </Button>
            <Button
              size="sm"
              onClick={() => void commitDraft()}
              disabled={createDocument.isPending}
            >
              {createDocument.isPending ? "Saving..." : "Create document"}
            </Button>
          </div>
        </div>
      )}

      {!hasRealPlan && legacyPlanDocument ? (
        <div
          id="document-plan"
          className={cn(
            `rounded-lg border ${uiStyle("border-amber-500/30 bg-amber-500/5", "border-warning/30 bg-warning-surface")} p-3 transition-colors duration-1000`,
            highlightDocumentKey === "plan" && "border-primary/50 bg-primary/5",
          )}
        >
          <div className="mb-2 flex items-center gap-2">
            <FileText className={uiStyle("h-4 w-4 text-amber-600", "h-4 w-4 text-warning")} />
            <Badge variant="outline" className={uiStyle("border-amber-500/30 font-mono text-(length:--text-nano) uppercase tracking-(--tracking-eyebrow) text-amber-700 dark:text-amber-300", "border-warning/30 font-mono text-(length:--text-nano) uppercase tracking-(--tracking-eyebrow) text-warning")}>
              PLAN
            </Badge>
          </div>
          <div className={documentBodyPaddingClassName}>
            {renderFoldableBody(legacyPlanDocument.body, documentBodyContentClassName, externalReferences, { documentKey: "plan" })}
          </div>
        </div>
      ) : null}

      <div className="space-y-3">
        {sortedDocuments.map((doc) => {
          const isLocked = Boolean(doc.lockedAt);
          const isFolded = foldedDocumentKeys.includes(doc.key);
          const rawRevisionHistory = getDocumentRevisions(doc.key);
          const revisionState = deriveDocumentRevisionState(doc, rawRevisionHistory);
          const revisionHistory = revisionState.revisions;
          const currentRevision = revisionState.currentRevision;
          const selectedRevisionId = selectedRevisionIds[doc.key] ?? null;
          const selectedHistoricalRevision = selectedRevisionId
            ? revisionHistory.find((revision) => revision.id === selectedRevisionId) ?? null
            : null;
          const isHistoricalPreview = Boolean(selectedHistoricalRevision);
          const isEditing = editingKey === doc.key && !isHistoricalPreview;
          const displayedTitle = selectedHistoricalRevision
            ? selectedHistoricalRevision.title ?? ""
            : currentRevision.title ?? "";
          const waitingForLinkedRevision = documentHashTarget?.documentKey === doc.key
            && Boolean(documentHashTarget.revisionId)
            && (handledRevisionHash?.target !== revisionTarget || handledRevisionHash.latestRevisionId !== doc.latestRevisionId);
          const galleryRevisionId = selectedHistoricalRevision?.id
            ?? (documentHashTarget?.documentKey === doc.key && documentHashTarget.revisionId === doc.latestRevisionId
              ? documentHashTarget.revisionId : undefined);
          const displayedBody = selectedHistoricalRevision?.body ?? currentRevision.body;
          const displayedRevisionNumber = selectedHistoricalRevision?.revisionNumber ?? currentRevision.revisionNumber;
          const displayedUpdatedAt = selectedHistoricalRevision?.createdAt ?? currentRevision.createdAt;
          const showTitle = !isEditing && !isPlanKey(doc.key) && !!displayedTitle.trim() && !titlesMatchKey(displayedTitle, doc.key);
          const canVoteOnDocument = Boolean(doc.latestRevisionId && doc.updatedByAgentId && !doc.updatedByUserId && onVote);
          const lockActionPending = setDocumentLock.isPending && setDocumentLock.variables?.key === doc.key;

          return (
            <div
              key={doc.id}
              id={`document-${doc.key}`}
              className={cn(
                "rounded-lg border border-border p-3 transition-colors duration-1000",
                highlightDocumentKey === doc.key && "border-primary/50 bg-primary/5",
              )}
            >
              <DocumentFrameHeader
                documentKey={doc.key}
                folded={isFolded}
                onToggleFolded={() => toggleFoldedDocument(doc.key)}
                revisionMenu={{
                  open: revisionMenuOpenKey === doc.key,
                  onOpenChange: (open) => setRevisionMenuOpenKey(open ? doc.key : null),
                  loading: revisionMenuOpenKey === doc.key && isFetchingDocumentRevisions,
                  revisions: revisionHistory.map((revision) => ({
                    id: revision.id,
                    revisionNumber: revision.revisionNumber,
                    createdAt: revision.createdAt,
                    actor: getRevisionActor(revision, { agentMap, userProfileMap }),
                  })),
                  selectedRevisionId,
                  currentRevisionId: currentRevision.id,
                  displayedRevisionNumber,
                  historicalPreview: isHistoricalPreview,
                  onSelectRevision: (revisionId) => previewRevision(doc, revisionId),
                }}
                updatedAt={displayedUpdatedAt}
                annotationSlot={!isEditing && !isSystemIssueDocumentKey(doc.key) ? (
                  <DocumentAnnotationsCountChip
                    issueId={issue.id}
                    docKey={doc.key}
                    panelOpen={annotationPanelOpenKeys.includes(doc.key)}
                    onToggle={() => toggleAnnotationPanel(doc.key)}
                  />
                ) : null}
                titleSlot={showTitle ? <p className="mt-2 text-sm font-medium">{displayedTitle}</p> : null}
                actionsSlot={
                  <>
                    {canManageDocumentLocks ? (
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className={cn(
                        "text-muted-foreground transition-colors",
                        isLocked && uiStyle("text-amber-700 hover:text-amber-800 dark:text-amber-300 dark:hover:text-amber-200", "text-warning hover:text-foreground"),
                      )}
                      title={isLocked ? "Unlock document" : "Lock document"}
                      aria-label={isLocked ? `Unlock ${doc.key} document` : `Lock ${doc.key} document`}
                      onClick={() => void toggleDocumentLock(doc, !isLocked)}
                      disabled={lockActionPending}
                    >
                      {isLocked ? <Lock className="h-3.5 w-3.5" /> : <Unlock className="h-3.5 w-3.5" />}
                    </Button>
                    ) : isLocked ? (
                      <span title="Locked document" aria-label="Locked document" className={`inline-flex h-6 w-6 items-center justify-center ${uiStyle("text-amber-700 dark:text-amber-300", "text-warning")}`}>
                        <Lock className="h-3.5 w-3.5" />
                      </span>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      className={cn(
                        "text-muted-foreground transition-colors",
                        copiedDocumentKey === doc.key && "text-foreground",
                      )}
                      title={copiedDocumentKey === doc.key ? "Copied" : "Copy document"}
                      onClick={() => void copyDocumentBody(doc.key, displayedBody)}
                    >
                      {copiedDocumentKey === doc.key ? (
                        <Check className="h-3.5 w-3.5" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger asChild>
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          className="text-muted-foreground"
                          title="Document actions"
                        >
                          <MoreHorizontal className="h-3.5 w-3.5" />
                        </Button>
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end">
                        {!isHistoricalPreview && !isLocked ? (
                          <DropdownMenuItem onClick={() => beginEdit(doc.key)}>
                            <FilePenLine className="h-3.5 w-3.5" />
                            Edit document
                          </DropdownMenuItem>
                        ) : null}
                        {!isHistoricalPreview && !isLocked ? <DropdownMenuSeparator /> : null}
                        <DropdownMenuItem
                          onClick={() => downloadDocumentFile(doc.key, displayedBody)}
                        >
                          <Download className="h-3.5 w-3.5" />
                          Download document
                        </DropdownMenuItem>
                        {doc.latestRevisionNumber > 1 ? (
                          <DropdownMenuItem onClick={() => setDiffViewKey(doc.key)}>
                            <Diff className="h-3.5 w-3.5" />
                            View diff
                          </DropdownMenuItem>
                        ) : null}
                        {canDeleteDocuments && !isLocked ? <DropdownMenuSeparator /> : null}
                        {canDeleteDocuments && !isLocked ? (
                          <DropdownMenuItem
                            variant="destructive"
                            onClick={() => setConfirmDeleteKey(doc.key)}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            Delete document
                          </DropdownMenuItem>
                        ) : null}
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </>
                }
              />

              {!isFolded ? (
                <div className="mt-3 space-y-3">
                  {waitingForLinkedRevision ? (
                    <p role="status" className="text-sm text-muted-foreground">
                      {error ?? "Loading reviewed revision…"}
                    </p>
                  ) : null}
                  {isHistoricalPreview && selectedHistoricalRevision && (
                    <div className={`rounded-md border ${uiStyle("border-amber-500/30 bg-amber-500/5", "border-warning/30 bg-warning-surface")} px-3 py-3`}>
                      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                        <div className="space-y-1">
                          <p className={uiStyle("text-sm font-medium text-amber-800 dark:text-amber-200", "text-sm font-medium text-warning")}>
                            Viewing revision {selectedHistoricalRevision.revisionNumber}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            This is a historical preview. Restoring it creates a new latest revision and keeps history append-only.
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            variant="outline"
                            size="sm"
                            onClick={() => returnToLatestRevision(doc.key)}
                          >
                            Return to latest
                          </Button>
                          {!isLocked ? (
                            <Button
                              size="sm"
                              onClick={() => restoreDocumentRevision.mutate({
                                key: doc.key,
                                revisionId: selectedHistoricalRevision.id,
                              })}
                              disabled={restoreDocumentRevision.isPending}
                            >
                              {restoreDocumentRevision.isPending && restoreDocumentRevision.variables?.key === doc.key
                                ? "Restoring..."
                                : "Restore this revision"}
                            </Button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  )}
                  <div
                    className={`${documentBodyShellClassName} ${
                      isEditing || isHistoricalPreview ? "" : "rounded-md hover:bg-accent/10"
                    }`}
                  >
                    {isEditing ? (
                      <IssueDocumentInlineEditor
                        ref={inlineEditorRef}
                        issueId={issue.id}
                        document={doc}
                        hasTitle={!isPlanKey(doc.key)}
                        agentMap={agentMap}
                        userProfileMap={userProfileMap}
                        mentions={mentions}
                        imageUploadHandler={imageUploadHandler}
                        locationHash={location.hash}
                        onClose={() => setEditingKey((current) => current === doc.key ? null : current)}
                      />
                    ) : waitingForLinkedRevision ? null : (
                      <IssueDocumentAnnotations
                        issueId={issue.id}
                        doc={doc}
                        bodyMarkdown={displayedBody}
                        draftDirty={false}
                        draftConflicted={false}
                        historicalPreview={isHistoricalPreview}
                        locationHash={location.hash}
                        panelOpen={annotationPanelOpenKeys.includes(doc.key)}
                        onPanelOpenChange={(next) => setAnnotationPanelOpen(doc.key, next)}
                        agentMap={agentMap}
                        userProfileMap={userProfileMap}
                        defaultFocusedThreadId={defaultAnnotationFocusedThreadIds?.[doc.key]}
                      >
                        {renderFoldableBody(displayedBody, documentBodyContentClassName, externalReferences, { documentKey: doc.key, revisionId: galleryRevisionId, currentIssueId: issue.id })}
                      </IssueDocumentAnnotations>
                    )}
                  </div>
                  {canVoteOnDocument && doc.latestRevisionId ? (
                    <OutputFeedbackButtons
                      activeVote={feedbackVoteByTargetId.get(doc.latestRevisionId) ?? null}
                      sharingPreference={feedbackDataSharingPreference}
                      termsUrl={feedbackTermsUrl}
                      onVote={(vote: FeedbackVoteValue, options?: { allowSharing?: boolean; reason?: string }) =>
                        onVote?.(doc.latestRevisionId!, vote, options) ?? Promise.resolve()
                      }
                    />
                  ) : null}
                </div>
              ) : null}

              {confirmDeleteKey === doc.key && (
                <div className="mt-3 flex items-center justify-between gap-3 rounded-md border border-destructive/20 bg-destructive/5 px-4 py-3">
                  <p className="text-sm text-destructive font-medium">
                    Delete this document? This cannot be undone.
                  </p>
                  <div className="flex items-center gap-2 shrink-0">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setConfirmDeleteKey(null)}
                      disabled={deleteDocument.isPending}
                    >
                      Cancel
                    </Button>
                    <Button
                      variant="destructive"
                      size="sm"
                      onClick={() => deleteDocument.mutate(doc.key)}
                      disabled={deleteDocument.isPending}
                    >
                      {deleteDocument.isPending ? "Deleting..." : "Delete"}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {diffViewKey && (() => {
        const diffDoc = sortedDocuments.find((d) => d.key === diffViewKey);
        if (!diffDoc) return null;
        return (
          <DocumentDiffModal
            documentKey={diffDoc.key}
            latestRevisionNumber={diffDoc.latestRevisionNumber}
            revisionsQueryKey={queryKeys.issues.documentRevisions(issue.id, diffDoc.key)}
            revisionsQueryFn={() => issuesApi.listDocumentRevisions(issue.id, diffDoc.key)}
            open
            onOpenChange={(open) => { if (!open) setDiffViewKey(null); }}
          />
        );
      })()}
    </div>
  );
}

export function IssueDocumentsSection(props: Parameters<typeof AccountIssueDocumentsSection>[0]) {
  const owner = useDraftOwner();
  const previousOwner = useRef(owner);
  const generation = useRef(0);
  if (previousOwner.current !== owner) {
    if (previousOwner.current !== undefined) generation.current += 1;
    previousOwner.current = owner;
  }
  return <AccountIssueDocumentsSection key={JSON.stringify([generation.current, props.issue.id])} {...props} />;
}
