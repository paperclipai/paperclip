import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { chatCompletionDeliveries, chatTaskHandoffs, heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { isUuidLike } from "@paperclipai/shared";
import { unprocessable } from "../errors.js";

type Connection = Pick<Db, "select" | "selectDistinct">;
const EXCERPT_LENGTH = 400;

const idIn = (context: Record<string, unknown> | null, key: string) => {
  const value = context?.[key];
  return typeof value === "string" && isUuidLike(value) ? value : null;
};

export function turnMessageId(context: Record<string, unknown> | null) {
  return idIn(context, "conversationReplyBoundaryCommentId") ?? idIn(context, "wakeCommentId") ?? idIn(context, "commentId");
}

export function turnMessageIds(run: { contextSnapshot: Record<string, unknown> | null; resultJson: Record<string, unknown> | null }) {
  const batch = run.contextSnapshot?.wakeCommentIds;
  const steered = run.resultJson?.queuedSteeringAcknowledgements;
  return [...new Set([turnMessageId(run.contextSnapshot), idIn(run.contextSnapshot, "wakeCommentId"), idIn(run.contextSnapshot, "commentId"),
    ...(Array.isArray(batch) ? batch : []), ...(steered && typeof steered === "object" ? Object.keys(steered) : [])])]
    .filter((id): id is string => typeof id === "string" && isUuidLike(id));
}

const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);

export async function handoffSourceMessage(db: Connection, scope: { companyId: string; issueId: string },
  run: { contextSnapshot: Record<string, unknown> | null; resultJson: Record<string, unknown> | null }, task: { title: string; description: string | null }, answered: string | null = null) {
  const current = turnMessageId(run.contextSnapshot);
  const ids = turnMessageIds(run);
  if (ids.length < 2) return findLiveComment(db, scope, current);
  const [turnMessages, claims] = await Promise.all([
    db.select({ id: issueComments.id, body: issueComments.body }).from(issueComments)
      .where(and(inArray(issueComments.id, ids), eq(issueComments.issueId, scope.issueId), eq(issueComments.companyId, scope.companyId),
        eq(issueComments.authorType, "user"), isNull(issueComments.deletedAt))).orderBy(issueComments.createdAt, issueComments.id),
    db.selectDistinct({ id: chatTaskHandoffs.sourceCommentId }).from(chatTaskHandoffs)
      .where(and(eq(chatTaskHandoffs.companyId, scope.companyId), inArray(chatTaskHandoffs.sourceCommentId, ids))),
  ]);
  const answeredAt = turnMessages.findIndex(message => message.id === answered);
  const messages = turnMessages.slice(answeredAt + 1);
  if (!messages.length && answeredAt >= 0) return answered;
  const taskWords = words(`${task.title} ${task.description ?? ""}`), titleWords = words(task.title);
  const claimed = new Set(claims.map(row => row.id));
  const inOthers = (id: string, word: string) => messages.some(message => message.id !== id && words(message.body).has(word));
  const unclaimed = claimed.size ? messages.filter(message => !claimed.has(message.id)
    && [...words(message.body)].some(word => word.length > 3 && titleWords.has(word) && !inOthers(message.id, word))) : [];
  if (unclaimed.length === 1) return unclaimed[0]!.id;
  const ranked = messages.map(message => ({ id: message.id, shared: [...words(message.body)].filter(word => taskWords.has(word)).length }))
    .sort((a, b) => b.shared - a.shared);
  if (ranked[0]?.shared) return ranked[0].id;
  return answeredAt >= 0 ? messages.at(-1)!.id : findLiveComment(db, scope, current);
}

export async function findLiveComment(db: Connection, scope: { companyId: string; issueId: string }, commentId: string | null) {
  if (!commentId || !isUuidLike(commentId)) return null;
  const [comment] = await db.select({ id: issueComments.id }).from(issueComments).where(and(eq(issueComments.id, commentId),
    eq(issueComments.issueId, scope.issueId), eq(issueComments.companyId, scope.companyId), isNull(issueComments.deletedAt)));
  return comment?.id ?? null;
}

export async function requireReplyTarget(db: Connection, scope: { companyId: string; issueId: string }, commentId: string) {
  const id = await findLiveComment(db, scope, commentId);
  if (!id) throw unprocessable("The message you reply to is no longer in this conversation", { code: "reply_target_unavailable" });
  return id;
}

export async function agentReplyTarget(db: Connection, scope: { companyId: string; issueId: string }, runId: string) {
  const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, scope.companyId)));
  const context = run?.contextSnapshot ?? null;
  const reported = context?.chatCompletionDeliveryIds;
  const deliveryIds = Array.isArray(reported) ? reported.filter((id): id is string => typeof id === "string" && isUuidLike(id)) : [];
  if (deliveryIds.length) {
    const sources = await db.selectDistinct({ id: sql<string | null>`coalesce(${chatTaskHandoffs.latestSourceCommentId}, ${chatTaskHandoffs.sourceCommentId})` }).from(chatCompletionDeliveries)
      .innerJoin(chatTaskHandoffs, eq(chatTaskHandoffs.taskId, chatCompletionDeliveries.taskId))
      .where(and(eq(chatCompletionDeliveries.companyId, scope.companyId), inArray(chatCompletionDeliveries.id, deliveryIds)));
    return sources.length === 1 ? findLiveComment(db, scope, sources[0]!.id) : null;
  }
  return findLiveComment(db, scope, turnMessageId(context));
}

export async function withReplyContext<Message extends { id: string; body: string; replyToCommentId?: string | null }>(
  db: Connection, scope: { companyId: string }, messages: Message[],
): Promise<Message[]> {
  if (!messages.length) return messages;
  const candidateIds = messages
    .filter((message) => !("replyToCommentId" in message) || Boolean(message.replyToCommentId))
    .map((message) => message.id);
  if (!candidateIds.length) return messages;
  const rows = await db.select({
    id: issueComments.id,
    byAgent: sql<boolean>`target.author_agent_id is not null`,
    excerpt: sql<string>`left(regexp_replace(target.body, '\\s+', ' ', 'g'), ${EXCERPT_LENGTH + 1})`,
  }).from(issueComments)
    .innerJoin(sql`issue_comments target`, sql`target.id = ${issueComments.replyToCommentId} and target.deleted_at is null`)
    .where(and(eq(issueComments.companyId, scope.companyId), inArray(issueComments.id, candidateIds),
      eq(issueComments.authorType, "user")));
  if (!rows.length) return messages;
  const targets = new Map(rows.map(row => [row.id, row]));
  return messages.map(message => {
    const target = targets.get(message.id);
    if (!target) return message;
    const excerpt = target.excerpt.length > EXCERPT_LENGTH ? `${target.excerpt.slice(0, EXCERPT_LENGTH)}…` : target.excerpt;
    return { ...message, body: `[In reply to ${target.byAgent ? "your" : "their own"} message: ${JSON.stringify(excerpt)}]\n\n${message.body}` };
  });
}
