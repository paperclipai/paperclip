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
type AggregatedCommentRow = Omit<DocumentAnnotationComment, "createdAt" | "updatedAt" | "reactions"> & {
  createdAt: Date | string;
  updatedAt: Date | string;
  reactionRows?: AggregatedReactionRow[] | null;
};

function threadCommentsJsonExpr() {
  const r = documentAnnotationCommentReactions;
  return sql<AggregatedCommentRow[]>`case when ${t}."id" is null then '[]'::jsonb else coalesce((
    select jsonb_agg(
      jsonb_build_object(
        'id', c.id,
        'companyId', c.company_id,
        'threadId', c.thread_id,
        'issueId', c.issue_id,
        'routineId', c.routine_id,
        'documentId', c.document_id,
        'body', c.body,
        'authorType', c.author_type,
        'authorAgentId', c.author_agent_id,
        'authorUserId', c.author_user_id,
        'createdByRunId', c.created_by_run_id,
        'issueCommentId', c.issue_comment_id,
        'createdAt', c.created_at,
        'updatedAt', c.updated_at,
        'reactionRows', coalesce((
          select jsonb_agg(
            jsonb_build_object('reaction', r.reaction, 'actorType', r.actor_type, 'actorId', r.actor_id)
            order by r.created_at asc, r.id asc
          )
          from ${r} r
          where r.comment_id = c.id and r.company_id = c.company_id and r.removed_at is null
        ), '[]'::jsonb)
      )
      order by c.created_at asc, c.id asc
    )
    from ${c} c
    where c.company_id = ${t}."company_id" and c.thread_id = ${t}."id"
  ), '[]'::jsonb) end`.as("comment_rows");
}

function mapAggregatedComments(
  raw: AggregatedCommentRow[] | string | null | undefined,
  viewer?: ReactionViewer,
): DocumentAnnotationComment[] {
  const parsed: AggregatedCommentRow[] =
    typeof raw === "string" ? (JSON.parse(raw) as AggregatedCommentRow[]) : (raw ?? []);
  if (parsed.length === 0) return [];
  const reactionRows: ReactionRow[] = [];
  for (const entry of parsed) {
    for (const reaction of entry.reactionRows ?? []) {
      reactionRows.push({ commentId: entry.id, ...reaction });
    }
  }
  const reactionsByComment = groupReactionSummaries(reactionRows, viewer);
  return parsed.map(({ reactionRows: _reactionRows, createdAt, updatedAt, ...comment }) => ({
    ...comment,
    createdAt: createdAt instanceof Date ? createdAt : new Date(createdAt),
    updatedAt: updatedAt instanceof Date ? updatedAt : new Date(updatedAt),
    reactions: reactionsByComment.get(comment.id) ?? [],
  }));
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
    reactionRows: AggregatedReactionRow[] | string | null;
  }> = await dbOrTx
    .select({
      comment: commentSelect,
      reactionRows: sql<AggregatedReactionRow[]>`coalesce((
        select jsonb_agg(
          jsonb_build_object('reaction', r.reaction, 'actorType', r.actor_type, 'actorId', r.actor_id)
          order by r.created_at asc, r.id asc
        )
        from ${r} r
        where r.comment_id = ${c}."id" and r.company_id = ${c}."company_id" and r.removed_at is null
      ), '[]'::jsonb)`.as("reaction_rows"),
    })
    .from(c)
    .where(and(eq(c.companyId, companyId), inArray(c.threadId, threadIds)))
    .orderBy(asc(c.createdAt), asc(c.id));

  const reactionRows: ReactionRow[] = [];
  for (const row of rows) {
    const parsed: AggregatedReactionRow[] =
      typeof row.reactionRows === "string"
        ? (JSON.parse(row.reactionRows) as AggregatedReactionRow[])
        : (row.reactionRows ?? []);
    for (const entry of parsed) {
      reactionRows.push({ commentId: row.comment.id, ...entry });
    }
  }
  const reactionsByComment = groupReactionSummaries(reactionRows, viewer);
  return rows.map((row) => ({ ...row.comment, reactions: reactionsByComment.get(row.comment.id) ?? [] }));
}

type ThreadListRow = {
  documentId: string;
  thread: DocumentAnnotationThread | null;
  commentRows?: AggregatedCommentRow[] | string | null;
};

function finalizeThreadList(rows: ThreadListRow[], options: ListThreadOptions) {
  if (rows.length === 0) throw notFound("Document not found");
  if (!options.includeComments) {
    return rows.flatMap((row) => (row.thread?.id ? [row.thread] : []));
  }
  return rows.flatMap((row) =>
    row.thread?.id
      ? [{ ...row.thread, comments: mapAggregatedComments(row.commentRows, options.viewer) }]
      : [],
  );
}

export async function listThreadsForIssueDocumentRead(
  db: Db,
  issueId: string,
  key: string,
  options: ListThreadOptions = {},
) {
  const statusFilter = options.status && options.status !== "all" ? [eq(t.status, options.status)] : [];
  const rows: ThreadListRow[] = options.includeComments
    ? await db
        .select({ documentId: documents.id, thread: threadSelect, commentRows: threadCommentsJsonExpr() })
        .from(issueDocuments)
        .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(issueDocuments.companyId, documents.companyId)))
        .leftJoin(t, and(eq(t.companyId, documents.companyId), eq(t.issueId, issueDocuments.issueId), eq(t.documentId, documents.id), ...statusFilter))
        .where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)))
        .orderBy(desc(t.updatedAt), desc(t.id))
    : await db
        .select({ documentId: documents.id, thread: threadSelect })
        .from(issueDocuments)
        .innerJoin(documents, and(eq(issueDocuments.documentId, documents.id), eq(issueDocuments.companyId, documents.companyId)))
        .leftJoin(t, and(eq(t.companyId, documents.companyId), eq(t.issueId, issueDocuments.issueId), eq(t.documentId, documents.id), ...statusFilter))
        .where(and(eq(issueDocuments.issueId, issueId), eq(issueDocuments.key, key)))
        .orderBy(desc(t.updatedAt), desc(t.id));
  return finalizeThreadList(rows, options);
}

export async function listThreadsForRoutineDocumentRead(
  db: Db,
  routineId: string,
  key: string,
  options: ListThreadOptions = {},
) {
  const statusFilter = options.status && options.status !== "all" ? [eq(t.status, options.status)] : [];
  const rows: ThreadListRow[] = options.includeComments
    ? await db
        .select({ documentId: documents.id, thread: threadSelect, commentRows: threadCommentsJsonExpr() })
        .from(routineDocuments)
        .innerJoin(documents, and(eq(routineDocuments.documentId, documents.id), eq(routineDocuments.companyId, documents.companyId)))
        .leftJoin(t, and(eq(t.companyId, documents.companyId), eq(t.routineId, routineDocuments.routineId), eq(t.documentId, documents.id), ...statusFilter))
        .where(and(eq(routineDocuments.routineId, routineId), eq(routineDocuments.key, key)))
        .orderBy(desc(t.updatedAt), desc(t.id))
    : await db
        .select({ documentId: documents.id, thread: threadSelect })
        .from(routineDocuments)
        .innerJoin(documents, and(eq(routineDocuments.documentId, documents.id), eq(routineDocuments.companyId, documents.companyId)))
        .leftJoin(t, and(eq(t.companyId, documents.companyId), eq(t.routineId, routineDocuments.routineId), eq(t.documentId, documents.id), ...statusFilter))
        .where(and(eq(routineDocuments.routineId, routineId), eq(routineDocuments.key, key)))
        .orderBy(desc(t.updatedAt), desc(t.id));
  return finalizeThreadList(rows, options);
}

export async function getThreadForRoutineDocumentRead(
  db: Db,
  routineId: string,
  key: string,
  threadId: string,
  viewer?: ReactionViewer,
) {
  const [row] = await db
    .select({ thread: threadSelect, commentRows: threadCommentsJsonExpr() })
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
  if (!row) return null;
  return { ...row.thread, comments: mapAggregatedComments(row.commentRows, viewer) };
}
