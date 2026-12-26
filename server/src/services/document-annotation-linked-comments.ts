import { and, eq } from "drizzle-orm";
import { documentAnnotationComments, issueComments } from "@paperclipai/db";
import type { DocumentAnnotationComment } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";

type CommentAuthor = { authorAgentId: string | null; authorUserId: string | null };
type LinkedAnnotationComment = Pick<DocumentAnnotationComment, "id" | "threadId">;

export async function detachOtherAuthorsAnnotationComments(
  tx: any,
  issueId: string,
  issueCommentId: string,
): Promise<LinkedAnnotationComment[]> {
  const linkedRows: Array<LinkedAnnotationComment & CommentAuthor> = await tx
    .select({
      id: documentAnnotationComments.id,
      threadId: documentAnnotationComments.threadId,
      authorAgentId: documentAnnotationComments.authorAgentId,
      authorUserId: documentAnnotationComments.authorUserId,
    })
    .from(documentAnnotationComments)
    .where(and(
      eq(documentAnnotationComments.issueId, issueId),
      eq(documentAnnotationComments.issueCommentId, issueCommentId),
    ));
  if (linkedRows.length === 0) return [];

  const issueCommentAuthor: CommentAuthor | null = await tx
    .select({ authorAgentId: issueComments.authorAgentId, authorUserId: issueComments.authorUserId })
    .from(issueComments)
    .where(eq(issueComments.id, issueCommentId))
    .then((rows: CommentAuthor[]) => rows[0] ?? null);
  const sameAuthor = (row: CommentAuthor) =>
    issueCommentAuthor !== null
    && (row.authorAgentId ?? null) === (issueCommentAuthor.authorAgentId ?? null)
    && (row.authorUserId ?? null) === (issueCommentAuthor.authorUserId ?? null);

  const detachedCommentIds = linkedRows.filter((row) => !sameAuthor(row)).map((row) => row.id);
  if (detachedCommentIds.length > 0) {
    await tx
      .update(documentAnnotationComments)
      .set({ issueCommentId: null })
      .where(inUuidArray(documentAnnotationComments.id, detachedCommentIds));
  }
  return linkedRows.filter(sameAuthor);
}
