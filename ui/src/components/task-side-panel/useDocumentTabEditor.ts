import { useLayoutEffect, useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DocumentAnnotationThreadWithComments, IssueDocument } from "@paperclipai/shared";
import { issuesApi } from "@/api/issues";
import type { DocumentEditorMode } from "@/components/document-editor/review/types";
import { useDraftOwner } from "@/hooks/useDraftOwner";
import { useEditableDocument, type DocumentStore } from "@/hooks/useEditableDocument";
import { moveOlderDraft } from "@/lib/document-drafts";
import { queryKeys } from "@/lib/queryKeys";

const LOCAL_OWNER = "local-board";

export function documentTabDraftKey(ownerId: string | undefined, issueId: string, documentKey: string) {
  return ownerId === undefined ? null : `paperclip:doc-tab-draft:v2:${ownerId}:${issueId}:${documentKey}`;
}

export function moveOlderTabDraft(ownerId: string | undefined, issueId: string, documentKey: string) {
  const draftKey = documentTabDraftKey(ownerId, issueId, documentKey);
  moveOlderDraft(draftKey, `paperclip:document-draft:v2:${ownerId}:${issueId}:${documentKey}`);
  if (ownerId === LOCAL_OWNER) moveOlderDraft(draftKey, `paperclip:doc-tab-draft:${issueId}:${documentKey}`);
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

export function useDocumentTabEditor({
  companyId,
  issueId,
  documentKey,
  documentIssueId,
  currentDoc,
  isHistoricalPreview,
  defaultMode,
}: UseDocumentTabEditorOptions) {
  const queryClient = useQueryClient();
  const draftOwner = useDraftOwner();
  const store = useMemo<DocumentStore<IssueDocument>>(() => {
    const documentQueryKey = [
      ...queryKeys.issues.documents(issueId),
      documentKey,
      ...(documentIssueId && companyId ? ["company", companyId] : []),
    ];
    const annotationsKey = queryKeys.issues.documentAnnotations(issueId, documentKey, "all");
    return {
      draftKey: documentTabDraftKey(draftOwner, issueId, documentKey),
      load: () => issuesApi.getDocument(issueId, documentKey),
      save: ({ document, title, body, baseRevisionId, acceptedSuggestions, live, includesLive, isLeavingPage }) =>
        issuesApi.upsertDocument(issueId, documentKey, {
          title: title?.trim() || null,
          format: document.format || "markdown",
          body,
          baseRevisionId,
          ...(acceptedSuggestions?.length ? { acceptedSuggestions } : {}),
          ...(live ? { live } : {}),
          ...(includesLive ? { includesLive } : {}),
        }, ...(isLeavingPage ? [{ isLeavingPage }] : [])),
      cache: (document) => {
        queryClient.setQueryData<IssueDocument | null>(documentQueryKey, document);
        queryClient.setQueryData<IssueDocument[]>(queryKeys.issues.documents(issueId), (current) =>
          current?.map((entry) => (entry.key === documentKey ? document : entry)));
      },
      refresh: () => void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) }),
      onSaved: () => {
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documents(issueId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.detail(issueId) });
        void queryClient.invalidateQueries({ queryKey: queryKeys.issues.documentRevisions(issueId, documentKey) });
      },
      onSuggestionsAccepted: (ids) => {
        const accepted = new Set(ids);
        queryClient.setQueryData<DocumentAnnotationThreadWithComments[]>(annotationsKey, (current) =>
          current?.map((thread) =>
            accepted.has(thread.id) ? { ...thread, status: "resolved", suggestionOutcome: "accepted" } : thread));
        void queryClient.invalidateQueries({ queryKey: annotationsKey });
      },
      onSuggestionsRefused: () => void queryClient.invalidateQueries({ queryKey: annotationsKey }),
    };
  }, [companyId, documentIssueId, documentKey, draftOwner, issueId, queryClient]);
  useLayoutEffect(() => moveOlderTabDraft(draftOwner, issueId, documentKey), [documentKey, draftOwner, issueId]);
  return useEditableDocument({ store, currentDoc, isHistoricalPreview, defaultMode });
}
