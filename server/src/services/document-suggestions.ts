import { and, eq } from "drizzle-orm";
import { documentAnnotationThreads } from "@paperclipai/db";
import type { DocumentAnnotationThread, UpdateDocumentAnnotationThread } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { conflict, forbidden, unprocessable } from "../errors.js";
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
  markdown: string,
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
  const [updated] = await tx
    .update(documentAnnotationThreads)
    .set(input.suggestion
      ? {
        ...placeSuggestion(markdown, input.suggestion),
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

export async function acceptSuggestions(
  db: any,
  input: { issueId: string; documentId: string; threadIds: string[]; actor: SuggestionActor },
): Promise<Array<Pick<DocumentAnnotationThread, "id">>> {
  if (input.threadIds.length === 0) return [];
  const now = new Date();
  return db
    .update(documentAnnotationThreads)
    .set({
      status: "resolved",
      suggestionOutcome: "accepted",
      resolvedByAgentId: input.actor.agentId ?? null,
      resolvedByUserId: input.actor.userId ?? null,
      resolvedAt: now,
      updatedAt: now,
    })
    .where(and(
      inUuidArray(documentAnnotationThreads.id, input.threadIds),
      eq(documentAnnotationThreads.issueId, input.issueId),
      eq(documentAnnotationThreads.documentId, input.documentId),
      eq(documentAnnotationThreads.kind, "suggestion"),
      eq(documentAnnotationThreads.status, "open"),
    ))
    .returning({ id: documentAnnotationThreads.id });
}
