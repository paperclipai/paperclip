import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { CompanyRecordDetail, DocumentAnnotationThreadWithComments, RecordDocumentSummary } from "@paperclipai/shared";
import { recordsApi } from "@/api/records";
import { useDraftOwner } from "@/hooks/useDraftOwner";
import { useEditableDocument, type DocumentStore, type EditableDocument } from "@/hooks/useEditableDocument";
import { queryKeys } from "@/lib/queryKeys";

function toNotes(companyId: string, document: RecordDocumentSummary | null, body = ""): EditableDocument {
  return {
    id: document?.documentId ?? "",
    companyId,
    title: null,
    body: document?.body ?? body,
    latestRevisionId: document?.latestRevisionId ?? null,
    latestRevisionNumber: document?.latestRevisionNumber ?? 0,
  };
}

export function useRecordNotes({
  companyId,
  recordId,
  document,
  body,
  isReadOnly,
}: {
  companyId: string;
  recordId: string;
  document: RecordDocumentSummary | null;
  body: string | null;
  isReadOnly: boolean;
}) {
  const queryClient = useQueryClient();
  const draftOwner = useDraftOwner();
  const store = useMemo<DocumentStore<EditableDocument>>(() => {
    const detailKey = queryKeys.records.detail(companyId, recordId);
    const annotationsKey = queryKeys.records.documentAnnotations(recordId, "notes");
    const cacheRecord = (record: CompanyRecordDetail) => {
      queryClient.setQueryData<CompanyRecordDetail>(detailKey, (current) =>
        current && current.generation > record.generation ? current : record);
    };
    return {
      draftKey: draftOwner === undefined ? null : `paperclip:record-notes-draft:${draftOwner}:${recordId}`,
      load: async () => {
        const record = await recordsApi.getRecord(companyId, recordId);
        cacheRecord(record);
        return toNotes(companyId, record.document);
      },
      save: async ({ body: text, baseRevisionId, acceptedSuggestions, live, includesLive, isLeavingPage }) => {
        const saved = await recordsApi.putDocumentBody(companyId, recordId, {
          body: text,
          baseRevisionId,
          ...(acceptedSuggestions?.length ? { acceptedSuggestions } : {}),
          ...(live ? { live } : {}),
          ...(includesLive ? { includesLive } : {}),
        }, ...(isLeavingPage ? [{ isLeavingPage }] : []));
        cacheRecord(saved.record);
        return toNotes(companyId, saved.document);
      },
      cache: ({ body: text, latestRevisionId, latestRevisionNumber }) => {
        queryClient.setQueryData<CompanyRecordDetail>(detailKey, (current) =>
          current?.document && current.document.latestRevisionNumber < latestRevisionNumber
            ? {
              ...current,
              body: text,
              document: { ...current.document, body: text, latestRevisionId, latestRevisionNumber },
            }
            : current);
      },
      refresh: () => void queryClient.invalidateQueries({ queryKey: detailKey }),
      onSaved: () => {
        void queryClient.invalidateQueries({ queryKey: ["records", companyId, "history", recordId] });
        void queryClient.invalidateQueries({ queryKey: ["records", companyId, "document-revisions", recordId] });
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
  }, [companyId, draftOwner, queryClient, recordId]);
  const currentDoc = useMemo(() => toNotes(companyId, document, body ?? ""), [body, companyId, document]);
  return useEditableDocument({ store, currentDoc, isReadOnly, readersSuggest: true });
}
