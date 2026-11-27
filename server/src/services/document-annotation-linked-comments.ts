import { and, eq } from "drizzle-orm";
import { documentAnnotationComments, issueComments } from "@paperclipai/db";
import type { DocumentAnnotationComment } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";

type CommentAuthor = { authorAgentId: string | null; authorUserId: string | null };
type LinkedAnnotationComment = Pick<DocumentAnnotationComment, "id" | "threadId">;
type LinkedRow = LinkedAnnotationComment & CommentAuthor & { issueCommentId: string };

export async function detachOtherAuthorsAnnotationComments(
  tx: any,
  issueId: string,
  issueCommentIds: string[],
): Promise<LinkedAnnotationComment[]> {
  const linkedRows: LinkedRow[] = await tx
    .select({
      id: documentAnnotationComments.id,
      threadId: documentAnnotationComments.threadId,
      issueCommentId: documentAnnotationComments.issueCommentId,
      authorAgentId: documentAnnotationComments.authorAgentId,
      authorUserId: documentAnnotationComments.authorUserId,
    })
    .from(documentAnnotationComments)
    .where(and(
      eq(documentAnnotationComments.issueId, issueId),
      inUuidArray(documentAnnotationComments.issueCommentId, issueCommentIds),
    ));
  if (linkedRows.length === 0) return [];

  const issueCommentAuthors: Array<CommentAuthor & { id: string }> = await tx
    .select({
      id: issueComments.id,
      authorAgentId: issueComments.authorAgentId,
      authorUserId: issueComments.authorUserId,
    })
    .from(issueComments)
    .where(inUuidArray(issueComments.id, issueCommentIds));
  const authorByCommentId = new Map(issueCommentAuthors.map((author) => [author.id, author]));
  const sameAuthor = (row: LinkedRow) => {
    const author = authorByCommentId.get(row.issueCommentId);
    return author !== undefined
      && (row.authorAgentId ?? null) === (author.authorAgentId ?? null)
      && (row.authorUserId ?? null) === (author.authorUserId ?? null);
  };

  const detachedCommentIds = linkedRows.filter((row) => !sameAuthor(row)).map((row) => row.id);
  if (detachedCommentIds.length > 0) {
    await tx
      .update(documentAnnotationComments)
      .set({ issueCommentId: null })
      .where(inUuidArray(documentAnnotationComments.id, detachedCommentIds));
  }
  return linkedRows.filter(sameAuthor);
}
