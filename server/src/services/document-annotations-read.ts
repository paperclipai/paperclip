import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import {
  documentAnnotationCommentReactions,
  documentAnnotationComments,
  documentAnnotationThreads,
  documents,
  issueDocuments,
  records,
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
import { attachDocumentQuestions } from "./document-questions.js";

export type ReactionViewer = { actorType: "agent" | "user"; actorId: string } | null | undefined;
export type ListThreadOptions = {
  status?: "open" | "resolved" | "all";
  includeComments?: boolean;
  viewer?: ReactionViewer;
};

const t = documentAnnotationThreads;
export const threadSelect = {
  id: t.id, companyId: t.companyId, issueId: t.issueId, routineId: t.routineId, recordId: t.recordId,
  documentId: t.documentId, documentKey: t.documentKey, status: t.status,
  kind: t.kind, suggestion: t.suggestion, suggestionOutcome: t.suggestionOutcome,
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
  routineId: c.routineId, recordId: c.recordId, documentId: c.documentId, body: c.body,
  authorType: c.authorType, authorAgentId: c.authorAgentId, authorUserId: c.authorUserId,
  createdByRunId: c.createdByRunId, issueCommentId: c.issueCommentId,
  askedAgentId: c.askedAgentId, chatCommentId: c.chatCommentId, answerCommentId: c.answerCommentId,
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
type CommentWithReactionRows = {
  comment: DocumentAnnotationComment;
  reactionRows?: AggregatedReactionRow[] | string | null;
};
type ThreadListRow = {
  documentId: string;
  thread: DocumentAnnotationThread | null;
  commentRows?: AggregatedCommentRow[] | string | null;
};
type DocumentLinkSpec =
  | { kind: "issue"; issueId: string; key: string }
  | { kind: "routine"; routineId: string; key: string }
  | { kind: "record"; recordId: string };

function commentReactionRowsExpr() {
  const r = documentAnnotationCommentReactions;
  return sql<AggregatedReactionRow[]>`coalesce((
    select jsonb_agg(
      jsonb_build_object('reaction', r.reaction, 'actorType', r.actor_type, 'actorId', r.actor_id)
      order by r.created_at asc, r.id asc
    )
    from ${r} r
    where r.comment_id = ${c}."id" and r.company_id = ${c}."company_id" and r.removed_at is null
  ), '[]'::jsonb)`;
}

function threadCommentsJsonExpr() {
  const commentJsonArgs = sql.join(
    [
      ...Object.entries(commentSelect).flatMap(([key, col]) => [
        sql.raw(`'${key}'`),
        sql`${c}.${sql.identifier(col.name)}`,
      ]),
      sql.raw("'reactionRows'"),
      commentReactionRowsExpr(),
    ],
    sql`, `,
  );
  return sql<AggregatedCommentRow[]>`case when ${t}."id" is null then '[]'::jsonb else coalesce((
    select jsonb_agg(
      jsonb_build_object(${commentJsonArgs})
      order by ${c}."created_at" asc, ${c}."id" asc
    )
    from ${c}
    where ${c}."company_id" = ${t}."company_id" and ${c}."thread_id" = ${t}."id"
  ), '[]'::jsonb) end`.as("comment_rows");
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

function mapAggregatedComments(
  raw: AggregatedCommentRow[] | string | null | undefined,
  viewer?: ReactionViewer,
): DocumentAnnotationComment[] {
  const parsed: AggregatedCommentRow[] =
    typeof raw === "string" ? (JSON.parse(raw) as AggregatedCommentRow[]) : (raw ?? []);
  if (parsed.length === 0) return [];
  return attachReactionsToComments(
    parsed.map(({ reactionRows, createdAt, updatedAt, ...comment }) => ({
      comment: {
        ...comment,
        createdAt: createdAt instanceof Date ? createdAt : new Date(createdAt),
        updatedAt: updatedAt instanceof Date ? updatedAt : new Date(updatedAt),
      },
      reactionRows,
    })),
    viewer,
  );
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
      reactionRows: commentReactionRowsExpr().as("reaction_rows"),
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
  const docTable = link.kind === "issue" ? issueDocuments : link.kind === "routine" ? routineDocuments : records;
  const docLinkJoin = and(eq(docTable.documentId, documents.id), eq(docTable.companyId, documents.companyId));
  const [threadOwner, whereClause] = link.kind === "issue"
    ? [eq(t.issueId, issueDocuments.issueId), and(eq(issueDocuments.issueId, link.issueId), eq(issueDocuments.key, link.key))]
    : link.kind === "routine"
      ? [eq(t.routineId, routineDocuments.routineId), and(eq(routineDocuments.routineId, link.routineId), eq(routineDocuments.key, link.key))]
      : [eq(t.recordId, records.id), eq(records.id, link.recordId)];
  const threadJoin = and(eq(t.companyId, documents.companyId), threadOwner, eq(t.documentId, documents.id), ...statusFilter);

  const rows = (await db
    .select(
      options.includeComments
        ? { documentId: documents.id, thread: threadSelect, commentRows: threadCommentsJsonExpr() }
        : { documentId: documents.id, thread: threadSelect },
    )
    .from(docTable)
    .innerJoin(documents, docLinkJoin)
    .leftJoin(t, threadJoin)
    .where(whereClause)
    .orderBy(desc(t.updatedAt), desc(t.id))) as ThreadListRow[];

  if (rows.length === 0) throw notFound("Document not found");
  if (!options.includeComments) {
    return rows.flatMap((row) => (row.thread?.id ? [row.thread] : []));
  }
  return attachDocumentQuestions(db, rows[0]!.thread?.companyId, rows.flatMap((row) =>
    row.thread?.id ? [{ ...row.thread, comments: mapAggregatedComments(row.commentRows, options.viewer) }] : [],
  ));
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

export async function listThreadsForRecordDocumentRead(db: Db, recordId: string, options: ListThreadOptions = {}) {
  return listThreadsForDocumentLink(db, { kind: "record", recordId }, options);
}

export async function findRecordThread(dbOrTx: any, recordId: string, threadId: string): Promise<DocumentAnnotationThread | null> {
  const [thread] = await dbOrTx.select(threadSelect).from(t).where(and(eq(t.id, threadId), eq(t.recordId, recordId))).limit(1);
  return thread ?? null;
}

export async function getThreadForRecordDocumentRead(db: Db, recordId: string, threadId: string, viewer?: ReactionViewer) {
  const thread = await findRecordThread(db, recordId, threadId);
  if (!thread) return null;
  const comments = await loadCommentsWithReactionsForThreads(db, [thread.id], thread.companyId, viewer);
  return (await attachDocumentQuestions(db, thread.companyId, [{ ...thread, comments }]))[0]!;
}

export async function getThreadForIssueDocumentRead(
  db: Db,
  issueId: string,
  key: string,
  threadId: string,
  viewer?: ReactionViewer,
) {
  const [row] = await db
    .select({ thread: threadSelect, commentRows: threadCommentsJsonExpr() })
    .from(t)
    .where(and(eq(t.id, threadId), eq(t.issueId, issueId), eq(t.documentKey, key)))
    .limit(1);
  if (!row) return null;
  const thread = { ...row.thread, comments: mapAggregatedComments(row.commentRows, viewer) };
  return (await attachDocumentQuestions(db, thread.companyId, [thread]))[0]!;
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
