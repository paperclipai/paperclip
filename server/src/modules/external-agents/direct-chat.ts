import { issueComments, type Db, type heartbeatRuns, type issues } from "@paperclipai/db";
import { and, inArray } from "drizzle-orm";
import { z } from "zod";
import { directChatCommentCondition, plainTextChatComment } from "../../services/dot-assignment-follow-up.js";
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
  if (extractWakeCommentIds(run?.contextSnapshot).length > 1) return false;
  return isOperatorChatTurn(db, binding, issue, run);
}

function operatorChatComments(
  binding: { companyId: string; agentId: string; operatorId: string },
  issue: typeof issues.$inferSelect | null | undefined,
  run: Pick<typeof heartbeatRuns.$inferSelect, "invocationSource" | "contextSnapshot"> | null | undefined,
) {
  const context = run?.contextSnapshot;
  if (!issue || run?.invocationSource !== "on_demand" || context?.conversationMode !== true
    || issue.conversationAgentId !== binding.agentId || issue.conversationUserId !== binding.operatorId
    || context.conversationSessionGeneration !== issue.conversationSessionGeneration) return;
  const ids = extractWakeCommentIds(context);
  const latest = deriveCommentId(context);
  if (!ids.length && latest) ids.push(latest);
  if (!ids.length || !ids.every(id => z.uuid().safeParse(id).success)) return;
  return { count: ids.length, condition: and(
    inArray(issueComments.id, ids),
    directChatCommentCondition(binding, issue.id, issue.conversationSessionGeneration),
  ) };
}

export async function readDirectOperatorChatMessage(db: Db, ...input: Parameters<typeof operatorChatComments>) {
  const source = operatorChatComments(...input);
  if (source?.count !== 1) return;
  const [message] = await db.select({ id: issueComments.id, plainText: plainTextChatComment() }).from(issueComments).where(source.condition);
  return message;
}

export async function isOperatorChatTurn(db: Db, ...input: Parameters<typeof operatorChatComments>) {
  const source = operatorChatComments(...input);
  if (!source) return false;
  const messages = await db.select({ id: issueComments.id }).from(issueComments).where(source.condition);
  return messages.length === source.count;
}
