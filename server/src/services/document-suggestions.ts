import { and, eq } from "drizzle-orm";
import { documentAnnotationThreads, documents } from "@paperclipai/db";
import type { AcceptedDocumentSuggestion, DocumentAnnotationThread, UpdateDocumentAnnotationThread } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { conflict, forbidden, notFound, unprocessable } from "../errors.js";
import { placeSuggestion } from "./document-annotation-anchors.js";
import { threadSelect } from "./document-annotations-read.js";

type SuggestionActor = {
  agentId?: string | null;
  userId?: string | null;
};

function wroteSuggestion(thread: DocumentAnnotationThread, actor: SuggestionActor) {
  return actor.agentId
    ? thread.createdByAgentId === actor.agentId
    : Boolean(actor.userId) && thread.createdByUserId === actor.userId;
}

export async function changeSuggestion(
  tx: any,
  thread: DocumentAnnotationThread,
  input: UpdateDocumentAnnotationThread,
  actor: SuggestionActor,
): Promise<DocumentAnnotationThread> {
  if (thread.kind !== "suggestion") throw unprocessable("This thread is not a suggestion");
  if (thread.status !== "open") {
    throw conflict("This suggestion was already decided", { suggestionOutcome: thread.suggestionOutcome });
  }
  const needsAuthor = Boolean(input.suggestion) || input.suggestionOutcome === "withdrawn";
  if (needsAuthor && !wroteSuggestion(thread, actor)) {
    throw forbidden("Only the author can change or withdraw a suggestion");
  }
  const now = new Date();
  const [document] = await tx
    .select({ body: documents.latestBody })
    .from(documents)
    .where(eq(documents.id, thread.documentId))
    .for("share");
  if (!document) throw notFound("Document not found");
  const [updated] = await tx
    .update(documentAnnotationThreads)
    .set(input.suggestion
      ? {
        ...placeSuggestion(document.body, input.suggestion),
        anchorState: "active",
        anchorConfidence: "exact",
        updatedAt: now,
      }
      : {
        status: "resolved",
        suggestionOutcome: input.suggestionOutcome,
        resolvedByAgentId: actor.agentId ?? null,
        resolvedByUserId: actor.userId ?? null,
        resolvedAt: now,
        updatedAt: now,
      })
    .where(and(eq(documentAnnotationThreads.id, thread.id), eq(documentAnnotationThreads.status, "open")))
    .returning(threadSelect);
  if (!updated) throw conflict("This suggestion was already decided");
  return updated;
}

export function describeAcceptedSuggestions(suggestions: readonly AcceptedDocumentSuggestion[] | undefined): string | null {
  if (!suggestions?.length) return null;
  return suggestions.length === 1 ? "Accepted a suggestion" : `Accepted ${suggestions.length} suggestions`;
}

export async function acceptSuggestions(
  tx: any,
  input: {
    issueId?: string;
    recordId?: string;
    documentId: string;
    suggestions: readonly AcceptedDocumentSuggestion[];
    actor: SuggestionActor;
  },
): Promise<Array<Pick<DocumentAnnotationThread, "id">>> {
  const expected = new Map(input.suggestions.map((suggestion) => [suggestion.id, suggestion]));
  if (expected.size === 0) return [];
  const ids = [...expected.keys()];
  await tx.select({ id: documents.id }).from(documents).where(eq(documents.id, input.documentId)).for("update");
  const current: Array<Pick<DocumentAnnotationThread, "id" | "suggestion">> = await tx
    .select({ id: documentAnnotationThreads.id, suggestion: documentAnnotationThreads.suggestion })
    .from(documentAnnotationThreads)
    .where(and(
      inUuidArray(documentAnnotationThreads.id, ids),
      input.recordId ? eq(documentAnnotationThreads.recordId, input.recordId) : eq(documentAnnotationThreads.issueId, input.issueId!),
      eq(documentAnnotationThreads.documentId, input.documentId),
      eq(documentAnnotationThreads.kind, "suggestion"),
      eq(documentAnnotationThreads.status, "open"),
    ))
    .for("update");
  const unchanged = new Set(current
    .filter(({ id, suggestion }) => {
      const { original, replacement, start } = expected.get(id)!;
      return suggestion?.original === original && suggestion.replacement === replacement && suggestion.start === start;
    })
    .map(({ id }) => id));
  const staleIds = ids.filter((id) => !unchanged.has(id));
  if (staleIds.length > 0) {
    throw conflict("A suggestion was changed or decided before it was accepted. Read it again", {
      suggestionIds: staleIds,
    });
  }
  const now = new Date();
  await tx
    .update(documentAnnotationThreads)
    .set({
      status: "resolved",
      suggestionOutcome: "accepted",
      resolvedByAgentId: input.actor.agentId ?? null,
      resolvedByUserId: input.actor.userId ?? null,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(inUuidArray(documentAnnotationThreads.id, ids));
  return ids.map((id) => ({ id }));
}
