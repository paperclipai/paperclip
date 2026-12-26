import type { issueComments } from "@paperclipai/db";

type CommentWindowRow = Pick<
  typeof issueComments.$inferSelect,
  "createdByRunId" | "origin" | "authorUserId"
>;

const extra = 3;
const taskSize = 4;
const conversationSize = 20;
export const taskCommentLimit = taskSize + extra + 2 + 1;
export const conversationCommentLimit = conversationSize + extra + 1;

export function recentReplyWindow<T extends CommentWindowRow>(rows: T[], conversation: boolean): T[] {
  const size = conversation ? conversationSize : taskSize;
  let end = size;
  const edge = rows[size - 1];
  const next = rows[size];
  if (edge?.createdByRunId && next?.createdByRunId === edge.createdByRunId &&
      rows[size + 1]?.origin === "fast_response") end++;
  if (rows[end]?.origin === "fast_response") end++;
  if (rows[end - 1]?.origin === "fast_response" && rows[end]?.authorUserId) end++;
  return rows.slice(0, end);
}
