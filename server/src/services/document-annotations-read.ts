import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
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
type AggregatedReactionRow = Omit<ReactionRow, "commentId">;
type CommentWithReactionRows = {
  comment: DocumentAnnotationComment;
  reactionRows?: AggregatedReactionRow[] | string | null;
};
type ThreadCommentJoinRow = {
  documentId?: string;
  thread: DocumentAnnotationThread | null;
  comment?: DocumentAnnotationComment | null;
  reactionRows?: AggregatedReactionRow[] | string | null;
};
type DocumentLinkSpec =
  | { kind: "issue"; issueId: string; key: string }
  | { kind: "routine"; routineId: string; key: string };

function commentReactionRowsExpr() {
  const r = documentAnnotationCommentReactions;
  return sql<AggregatedReactionRow[]>`case when ${c}."id" is null then '[]'::jsonb else coalesce((
    select jsonb_agg(
      jsonb_build_object('reaction', r.reaction, 'actorType', r.actor_type, 'actorId', r.actor_id)
      order by r.created_at asc, r.id asc
    )
    from ${r} r
    where r.comment_id = ${c}."id" and r.company_id = ${c}."company_id" and r.removed_at is null
  ), '[]'::jsonb) end`.as("reaction_rows");
}

function parseReactionRows(
  raw: AggregatedReactionRow[] | string | null | undefined,
): AggregatedReactionRow[] {
  return typeof raw === "string" ? (JSON.parse(raw) as AggregatedReactionRow[]) : (raw ?? []);
}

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
    byComment.set(commentId, DOCUMENT_ANNOTATION_COMMENT_REACTIONS.flatMap((r) => perComment.get(r) ?? []));
  }
  return byComment;
}

function attachReactionsToComments(
  rows: CommentWithReactionRows[],
  viewer?: ReactionViewer,
): DocumentAnnotationComment[] {
  const reactionRows: ReactionRow[] = [];
  for (const row of rows) {
    for (const entry of parseReactionRows(row.reactionRows)) {
      reactionRows.push({ commentId: row.comment.id, ...entry });
    }
  }
  const reactionsByComment = groupReactionSummaries(reactionRows, viewer);
  return rows.map((row) => ({ ...row.comment, reactions: reactionsByComment.get(row.comment.id) ?? [] }));
}

function assembleThreadsWithComments(
  rows: ThreadCommentJoinRow[],
  viewer?: ReactionViewer,
): Array<DocumentAnnotationThread & { comments: DocumentAnnotationComment[] }> {
  const threads: DocumentAnnotationThread[] = [];
  const seenThreads = new Set<string>();
  const commentRows: CommentWithReactionRows[] = [];
  const seenComments = new Set<string>();

  for (const row of rows) {
    if (row.thread?.id && !seenThreads.has(row.thread.id)) {
      seenThreads.add(row.thread.id);
      threads.push(row.thread);
    }
    if (row.comment?.id && !seenComments.has(row.comment.id)) {
      seenComments.add(row.comment.id);
      commentRows.push({ comment: row.comment, reactionRows: row.reactionRows });
    }
  }

  const commentsByThread = new Map<string, DocumentAnnotationComment[]>();
  for (const comment of attachReactionsToComments(commentRows, viewer)) {
    const existing = commentsByThread.get(comment.threadId) ?? [];
    existing.push(comment);
    commentsByThread.set(comment.threadId, existing);
  }

  return threads.map((thread) => ({ ...thread, comments: commentsByThread.get(thread.id) ?? [] }));
}

export async function loadCommentsWithReactionsForThreads(
  dbOrTx: any,
  threadIds: string[],
  companyId: string,
  viewer?: ReactionViewer,
): Promise<DocumentAnnotationComment[]> {
  if (threadIds.length === 0) return [];
  const rows: CommentWithReactionRows[] = await dbOrTx
    .select({
      comment: commentSelect,
      reactionRows: commentReactionRowsExpr(),
    })
    .from(c)
    .where(and(eq(c.companyId, companyId), inArray(c.threadId, threadIds)))
    .orderBy(asc(c.createdAt), asc(c.id));

  return attachReactionsToComments(rows, viewer);
}

async function listThreadsForDocumentLink(
  db: Db,
  link: DocumentLinkSpec,
  options: ListThreadOptions,
) {
  const statusFilter = options.status && options.status !== "all" ? [eq(t.status, options.status)] : [];
  const docTable = link.kind === "issue" ? issueDocuments : routineDocuments;
  const docLinkJoin = and(eq(docTable.documentId, documents.id), eq(docTable.companyId, documents.companyId));
  const threadJoin = link.kind === "issue"
    ? and(eq(t.companyId, documents.companyId), eq(t.issueId, issueDocuments.issueId), eq(t.documentId, documents.id), ...statusFilter)
    : and(eq(t.companyId, documents.companyId), eq(t.routineId, routineDocuments.routineId), eq(t.documentId, documents.id), ...statusFilter);
  const whereClause = link.kind === "issue"
    ? and(eq(issueDocuments.issueId, link.issueId), eq(issueDocuments.key, link.key))
    : and(eq(routineDocuments.routineId, link.routineId), eq(routineDocuments.key, link.key));

  const query = db
    .select(
      options.includeComments
        ? { documentId: documents.id, thread: threadSelect, comment: commentSelect, reactionRows: commentReactionRowsExpr() }
        : { documentId: documents.id, thread: threadSelect },
    )
    .from(docTable)
    .innerJoin(documents, docLinkJoin)
    .leftJoin(t, threadJoin);

  const rows = (
    options.includeComments
      ? await query
          .leftJoin(c, and(eq(c.companyId, t.companyId), eq(c.threadId, t.id)))
          .where(whereClause)
          .orderBy(desc(t.updatedAt), desc(t.id), asc(c.createdAt), asc(c.id))
      : await query
          .where(whereClause)
          .orderBy(desc(t.updatedAt), desc(t.id))
  ) as ThreadCommentJoinRow[];

  if (rows.length === 0) throw notFound("Document not found");
  if (!options.includeComments) {
    return rows.flatMap((row) => (row.thread?.id ? [row.thread] : []));
  }
  return assembleThreadsWithComments(rows, options.viewer);
}

export async function listThreadsForIssueDocumentRead(
  db: Db,
  issueId: string,
  key: string,
  options: ListThreadOptions = {},
) {
  return listThreadsForDocumentLink(db, { kind: "issue", issueId, key }, options);
}

export async function listThreadsForRoutineDocumentRead(
  db: Db,
  routineId: string,
  key: string,
  options: ListThreadOptions = {},
) {
  return listThreadsForDocumentLink(db, { kind: "routine", routineId, key }, options);
}

export async function getThreadForIssueDocumentRead(
  db: Db,
  issueId: string,
  key: string,
  threadId: string,
  viewer?: ReactionViewer,
) {
  const rows: ThreadCommentJoinRow[] = await db
    .select({ thread: threadSelect, comment: commentSelect, reactionRows: commentReactionRowsExpr() })
    .from(t)
    .leftJoin(c, and(eq(c.companyId, t.companyId), eq(c.threadId, t.id)))
    .where(and(eq(t.id, threadId), eq(t.issueId, issueId), eq(t.documentKey, key)))
    .orderBy(asc(c.createdAt), asc(c.id));
  return assembleThreadsWithComments(rows, viewer)[0] ?? null;
}

export async function getThreadForRoutineDocumentRead(
  db: Db,
  routineId: string,
  key: string,
  threadId: string,
  viewer?: ReactionViewer,
) {
  const rows: ThreadCommentJoinRow[] = await db
    .select({ thread: threadSelect, comment: commentSelect, reactionRows: commentReactionRowsExpr() })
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
    .leftJoin(c, and(eq(c.companyId, t.companyId), eq(c.threadId, t.id)))
    .where(and(eq(routineDocuments.routineId, routineId), eq(routineDocuments.key, key)))
    .orderBy(asc(c.createdAt), asc(c.id));
  return assembleThreadsWithComments(rows, viewer)[0] ?? null;
}
