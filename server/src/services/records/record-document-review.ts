import { and, eq, sql } from "drizzle-orm";
import {
  documentAnnotationComments as comments,
  documentAnnotationThreads as threads,
  documents,
  type Db,
} from "@paperclipai/db";
import type {
  CreateDocumentAnnotationComment,
  CreateDocumentAnnotationThread,
  UpdateDocumentAnnotationThread,
} from "@paperclipai/shared";
import { conflict, notFound } from "../../errors.js";
import { assertAgentInteraction } from "../agent-interaction-policy.js";
import { placeNewThread } from "../document-annotation-anchors.js";
import {
  commentSelect,
  findRecordThread,
  getThreadForRecordDocumentRead,
  listThreadsForRecordDocumentRead,
  threadSelect,
  type ListThreadOptions,
  type ReactionViewer,
} from "../document-annotations-read.js";
import { requireAskedAgent } from "../document-questions.js";
import { changeSuggestion, wroteThread } from "../document-suggestions.js";
import { assertDatabasePermission, type DbOrTx, type RecordServiceActor } from "./common.js";
import { findRecordWithDatabaseByIdOrThrow } from "./records-crud.js";
import { resolveValidRunIdInTx } from "./records-hydrate.js";
import { isLowTrustRecordActor } from "./trust-policy.js";

export const RECORD_DOCUMENT_KEY = "notes";

async function authorOf(tx: DbOrTx, companyId: string, actor: RecordServiceActor) {
  return {
    authorType: actor.actorType,
    authorAgentId: actor.agentId,
    authorUserId: actor.userId,
    createdByRunId: await resolveValidRunIdInTx(tx, companyId, actor.runId),
  };
}

export function recordDocumentReviewService(db: Db) {
  const inTransaction = <Result>(run: (tx: DbOrTx) => Promise<Result>) =>
    db.transaction((tx) => run(tx as unknown as DbOrTx));

  async function openRecord(tx: DbOrTx, companyId: string, recordId: string, actor: RecordServiceActor, isWrite: boolean) {
    const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(tx, companyId, recordId);
    await assertDatabasePermission(tx, databaseRow, actor, isWrite && isLowTrustRecordActor(actor) ? "update" : "read");
    if (!recordRow.documentId) throw notFound("This record has no notes yet");
    return { id: recordRow.id, documentId: recordRow.documentId, databaseRow };
  }

  async function assertMayWrite(tx: DbOrTx, companyId: string, actor: RecordServiceActor, texts: (string | undefined)[]) {
    await assertAgentInteraction(tx, {
      companyId,
      actorAgentId: actor.agentId,
      operation: "mention",
      texts: texts.filter((text) => text !== undefined),
      lock: true,
    });
  }

  return {
    listThreads: async (companyId: string, recordId: string, actor: RecordServiceActor, options: ListThreadOptions) => {
      const { recordRow, databaseRow } = await findRecordWithDatabaseByIdOrThrow(db, companyId, recordId);
      await assertDatabasePermission(db, databaseRow, actor, "read");
      return recordRow.documentId ? listThreadsForRecordDocumentRead(db, recordRow.id, options) : [];
    },

    getThread: async (companyId: string, recordId: string, threadId: string, actor: RecordServiceActor, viewer: ReactionViewer) => {
      const record = await openRecord(db, companyId, recordId, actor, false);
      return getThreadForRecordDocumentRead(db, record.id, threadId, viewer);
    },

    createThread: (companyId: string, recordId: string, input: CreateDocumentAnnotationThread, actor: RecordServiceActor) =>
      inTransaction(async (tx) => {
        const record = await openRecord(tx, companyId, recordId, actor, true);
        await assertMayWrite(tx, companyId, actor, [input.body, input.suggestion?.replacement]);
        const [document] = await tx.select().from(documents)
          .where(and(eq(documents.id, record.documentId), eq(documents.companyId, companyId)))
          .for("update");
        if (!document) throw notFound("Document not found");
        if (input.baseRevisionId !== document.latestRevisionId || input.baseRevisionNumber !== document.latestRevisionNumber) {
          throw conflict("Annotation anchor requires the current document revision", {
            currentRevisionId: document.latestRevisionId,
            currentRevisionNumber: document.latestRevisionNumber,
          });
        }
        const [thread] = await tx.insert(threads).values({
          companyId,
          recordId: record.id,
          documentId: document.id,
          documentKey: RECORD_DOCUMENT_KEY,
          originalRevisionId: document.latestRevisionId,
          originalRevisionNumber: document.latestRevisionNumber,
          currentRevisionId: document.latestRevisionId,
          currentRevisionNumber: document.latestRevisionNumber,
          ...placeNewThread(document.latestBody, input),
          createdByAgentId: actor.agentId,
          createdByUserId: actor.userId,
        }).returning(threadSelect);
        if (!input.body) return { ...thread!, comments: [] };
        const [comment] = await tx.insert(comments).values({
          companyId,
          threadId: thread!.id,
          recordId: record.id,
          documentId: document.id,
          body: input.body,
          ...(await authorOf(tx, companyId, actor)),
          askedAgentId: await requireAskedAgent(companyId, input.askedAgentId, actor, tx),
        }).returning(commentSelect);
        return { ...thread!, comments: [comment!] };
      }),

    addComment: (companyId: string, recordId: string, threadId: string, input: CreateDocumentAnnotationComment, actor: RecordServiceActor) =>
      inTransaction(async (tx) => {
        const record = await openRecord(tx, companyId, recordId, actor, true);
        const thread = await findRecordThread(tx, record.id, threadId);
        if (!thread) throw notFound("Annotation thread not found");
        await assertMayWrite(tx, companyId, actor, [input.body]);
        const [comment] = await tx.insert(comments).values({
          companyId,
          threadId,
          recordId: record.id,
          documentId: thread.documentId,
          body: input.body,
          ...(await authorOf(tx, companyId, actor)),
          askedAgentId: await requireAskedAgent(companyId, input.askedAgentId, actor, tx),
        }).returning(commentSelect);
        await tx.update(threads).set({ updatedAt: new Date() }).where(eq(threads.id, threadId));
        return { thread, comment: comment! };
      }),

    updateThread: (companyId: string, recordId: string, threadId: string, input: UpdateDocumentAnnotationThread, actor: RecordServiceActor) =>
      inTransaction(async (tx) => {
        const record = await openRecord(tx, companyId, recordId, actor, true);
        const thread = await findRecordThread(tx, record.id, threadId);
        if (!thread) throw notFound("Annotation thread not found");
        const isOwnOpenThread = thread.status === "open" && wroteThread(thread, actor);
        if (!isOwnOpenThread) await assertDatabasePermission(tx, record.databaseRow, actor, "update");
        await assertMayWrite(tx, companyId, actor, [input.suggestion?.replacement]);
        if (input.suggestion || input.suggestionOutcome) return changeSuggestion(tx, thread, input, actor);
        if (!input.status || input.status === thread.status) return thread;
        const isResolved = input.status === "resolved";
        const [updated] = await tx.update(threads).set({
          status: input.status,
          suggestionOutcome: isResolved && thread.kind === "suggestion" ? "rejected" : null,
          resolvedByAgentId: isResolved ? actor.agentId : null,
          resolvedByUserId: isResolved ? actor.userId : null,
          resolvedAt: isResolved ? sql`now()` : null,
          updatedAt: new Date(),
        }).where(eq(threads.id, threadId)).returning(threadSelect);
        return updated!;
      }),

    assertMayReact: (companyId: string, recordId: string, actor: RecordServiceActor) =>
      openRecord(db, companyId, recordId, actor, true),
  };
}
