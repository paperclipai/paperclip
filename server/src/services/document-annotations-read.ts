import { and, asc, desc, eq, inArray, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  documentAnnotationCommentReactions,
  documentAnnotationComments,
  documentAnnotationThreads,
  documents,
  issueDocuments,
  routineDocuments,
} from "@paperclipai/db";
import {
  DOCUMENT_ANNOTATION_COMMENT_REACTIONS,
  type DocumentAnnotationComment,
  type DocumentAnnotationCommentReactionName,
  type DocumentAnnotationCommentReactionSummary,
  type DocumentAnnotationThread,
} from "@paperclipai/shared";
import { notFound } from "../errors.js";

export type ReactionViewer = { actorType: "agent" | "user"; actorId: string } | null | undefined;

export type ListThreadOptions = {
  status?: "open" | "resolved" | "all";
  includeComments?: boolean;
  viewer?: ReactionViewer;
};

const t = documentAnnotationThreads;
export const threadSelect = {
  id: t.id, companyId: t.companyId, issueId: t.issueId, routineId: t.routineId,
  documentId: t.documentId, documentKey: t.documentKey, status: t.status,
  anchorState: t.anchorState, anchorConfidence: t.anchorConfidence,
  originalRevisionId: t.originalRevisionId, originalRevisionNumber: t.originalRevisionNumber,
  currentRevisionId: t.currentRevisionId, currentRevisionNumber: t.currentRevisionNumber,
  selectedText: t.selectedText, prefixText: t.prefixText, suffixText: t.suffixText,
  normalizedStart: t.normalizedStart, normalizedEnd: t.normalizedEnd,
  markdownStart: t.markdownStart, markdownEnd: t.markdownEnd,
  anchorSelector: t.anchorSelector,
  createdByAgentId: t.createdByAgentId, createdByUserId: t.createdByUserId,
  resolvedByAgentId: t.resolvedByAgentId, resolvedByUserId: t.resolvedByUserId,
  resolvedAt: t.resolvedAt, createdAt: t.createdAt, updatedAt: t.updatedAt,
};

const c = documentAnnotationComments;
export const commentSelect = {
  id: c.id, companyId: c.companyId, threadId: c.threadId, issueId: c.issueId,
  routineId: c.routineId, documentId: c.documentId, body: c.body,
  authorType: c.authorType, authorAgentId: c.authorAgentId, authorUserId: c.authorUserId,
  createdByRunId: c.createdByRunId, issueCommentId: c.issueCommentId,
  createdAt: c.createdAt, updatedAt: c.updatedAt,
};

type ReactionRow = {
  commentId: string;
  reaction: DocumentAnnotationCommentReactionName;
  actorType: "agent" | "user";
  actorId: string;
};

export function groupReactionSummaries(
  rows: ReactionRow[],
  viewer: ReactionViewer,
): Map<string, DocumentAnnotationCommentReactionSummary[]> {
  const byComment = new Map<string, DocumentAnnotationCommentReactionSummary[]>();
  const grouped = new Map<string, Map<DocumentAnnotationCommentReactionName, DocumentAnnotationCommentReactionSummary>>();
  for (const row of rows) {
    const perComment = grouped.get(row.commentId) ?? new Map();
    grouped.set(row.commentId, perComment);
    const summary = perComment.get(row.reaction) ?? { reaction: row.reaction, count: 0, reactedByMe: false, actors: [] };
    perComment.set(row.reaction, summary);
    summary.count += 1;
    summary.actors.push({
      actorType: row.actorType,
      agentId: row.actorType === "agent" ? row.actorId : null,
      userId: row.actorType === "user" ? row.actorId : null,
    });
    if (viewer && viewer.actorType === row.actorType && viewer.actorId === row.actorId) {
      summary.reactedByMe = true;
    }
  }
  for (const [commentId, perComment] of grouped) {
    byComment.set(
      commentId,
      DOCUMENT_ANNOTATION_COMMENT_REACTIONS.flatMap((reaction) => perComment.get(reaction) ?? []),
    );
  }
  return byComment;
}

export async function loadCommentsWithReactionsForThreads(
  dbOrTx: any,
  threadIds: string[],
  companyId: string,
  viewer?: ReactionViewer,
): Promise<DocumentAnnotationComment[]> {
  if (threadIds.length === 0) return [];
  const r = documentAnnotationCommentReactions;
  const rows: Array<{
    comment: DocumentAnnotationComment;
    reaction: { id: string; reaction: DocumentAnnotationCommentReactionName; actorType: "agent" | "user"; actorId: string } | null;
  }> = await dbOrTx
    .select({
      comment: commentSelect,
      reaction: { id: r.id, reaction: r.reaction, actorType: r.actorType, actorId: r.actorId },
    })
    .from(c)
    .leftJoin(r, and(eq(r.commentId, c.id), eq(r.companyId, c.companyId), isNull(r.removedAt)))
    .where(and(eq(c.companyId, companyId), inArray(c.threadId, threadIds)))
    .orderBy(asc(c.createdAt), asc(c.id), asc(r.createdAt), asc(r.id));

  const commentsById = new Map<string, DocumentAnnotationComment>();
  const reactionRows: ReactionRow[] = [];
  for (const row of rows) {
    if (!commentsById.has(row.comment.id)) commentsById.set(row.comment.id, row.comment);
    if (row.reaction?.id) {
      reactionRows.push({
        commentId: row.comment.id,
        reaction: row.reaction.reaction,
        actorType: row.reaction.actorType,
        actorId: row.reaction.actorId,
      });
    }
  }
  const reactionsByComment = groupReactionSummaries(reactionRows, viewer);
  return Array.from(commentsById.values(), (comment) => ({
    ...comment,
    reactions: reactionsByComment.get(comment.id) ?? [],
  }));
}

async function finalizeThreadList(
  db: Db,
  rows: Array<{ documentId: string; thread: DocumentAnnotationThread | null }>,
  options: ListThreadOptions,
) {
  if (rows.length === 0) throw notFound("Document not found");
  const threads = rows.flatMap((row) => (row.thread?.id ? [row.thread] : []));
  if (threads.length === 0 || !options.includeComments) return threads;
  const comments = await loadCommentsWithReactionsForThreads(
    db,
    threads.map((thread) => thread.id),
    threads[0]!.companyId,
    options.viewer,
  );
  const commentsByThread = new Map<string, DocumentAnnotationComment[]>();
  for (const comment of comments) {
    const existing = commentsByThread.get(comment.threadId) ?? [];
    existing.push(comment);
    commentsByThread.set(comment.threadId, existing);
  }
  return threads.map((thread) => ({
    ...thread,
    comments: commentsByThread.get(thread.id) ?? [],
  }));
}

export async function listThreadsForIssueDocumentRead(
  db: Db,
  issueId: string,
  key: string,
  options: ListThreadOptions = {},
) {
  const statusFilter = options.status && options.status !== "all" ? [eq(t.status, options.status)] : [];
  const rows = await db
    .select({ documentId: documents.id, thread: threadSelect })
    .from(issueDocuments)
    .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(issueDocuments.companyId, documents.companyId)))
    .leftJoin(t, and(eq(t.companyId, documents.companyId), eq(t.issueId, issueDocuments.issueId), eq(t.documentId, documents.id), ...statusFilter))
    .where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)))
    .orderBy(desc(t.updatedAt), desc(t.id));
  return finalizeThreadList(db, rows, options);
}

export async function listThreadsForRoutineDocumentRead(
  db: Db,
  routineId: string,
  key: string,
  options: ListThreadOptions = {},
) {
  const statusFilter = options.status && options.status !== "all" ? [eq(t.status, options.status)] : [];
  const rows = await db
    .select({ documentId: documents.id, thread: threadSelect })
    .from(routineDocuments)
    .innerJoin(documents, and(eq(routineDocuments.documentId, documents.id), eq(routineDocuments.companyId, documents.companyId)))
    .leftJoin(t, and(eq(t.companyId, documents.companyId), eq(t.routineId, routineDocuments.routineId), eq(t.documentId, documents.id), ...statusFilter))
    .where(and(eq(routineDocuments.routineId, routineId), eq(routineDocuments.key, key)))
    .orderBy(desc(t.updatedAt), desc(t.id));
  return finalizeThreadList(db, rows, options);
}

export async function getThreadForRoutineDocumentRead(
  db: Db,
  routineId: string,
  key: string,
  threadId: string,
  viewer?: ReactionViewer,
) {
  const [thread]: DocumentAnnotationThread[] = await db
    .select(threadSelect)
    .from(routineDocuments)
    .innerJoin(documents, and(eq(routineDocuments.documentId, documents.id), eq(routineDocuments.companyId, documents.companyId)))
    .innerJoin(
      t,
      and(
        eq(t.id, threadId),
        eq(t.companyId, documents.companyId),
        eq(t.routineId, routineDocuments.routineId),
        eq(t.documentId, documents.id),
        eq(t.documentKey, routineDocuments.key),
      ),
    )
    .where(and(eq(routineDocuments.routineId, routineId), eq(routineDocuments.key, key)))
    .limit(1);
  if (!thread) return null;
  const comments = await loadCommentsWithReactionsForThreads(db, [thread.id], thread.companyId, viewer);
  return { ...thread, comments };
}
