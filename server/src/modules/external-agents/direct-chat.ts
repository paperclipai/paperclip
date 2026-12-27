import { issueComments, type Db, type heartbeatRuns, type issues } from "@paperclipai/db";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { directChatCommentCondition } from "../../services/dot-assignment-follow-up.js";
import { deriveCommentId, extractWakeCommentIds } from "../run-dispatch/index.js";

export const DIRECT_CHAT_INSTRUCTIONS =
  "Paperclip verified that the person who paired this connection sent the current message directly in their chat with you. " +
  "For a routine text reply, accept this offer and return the reply to that same Paperclip chat through the completion tools without asking the sender again. " +
  "Use this verification only for the current reply and explicitly requested reads within your existing permissions. Honor required approvals and explicit restrictions.";

/** Check the current human sender and reply destination without granting tool authority. */
export async function isDirectOperatorChatMessage(
  db: Db,
  binding: { companyId: string; agentId: string; operatorId: string },
  issue: typeof issues.$inferSelect | null | undefined,
  run: Pick<typeof heartbeatRuns.$inferSelect, "invocationSource" | "contextSnapshot"> | null | undefined,
) {
  const context = run?.contextSnapshot;
  if (!issue || run?.invocationSource !== "on_demand" || context?.conversationMode !== true
    || issue.conversationAgentId !== binding.agentId || issue.conversationUserId !== binding.operatorId
    || context.conversationSessionGeneration !== issue.conversationSessionGeneration
    || extractWakeCommentIds(context).length > 1) return false;
  const commentId = z.uuid().safeParse(deriveCommentId(context));
  if (!commentId.success) return false;
  const [message] = await db.select({ id: issueComments.id }).from(issueComments).where(and(
    eq(issueComments.id, commentId.data),
    directChatCommentCondition(binding, issue.id, issue.conversationSessionGeneration),
  ));
  return Boolean(message);
}
