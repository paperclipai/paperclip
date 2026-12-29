import { and, asc, count, eq } from "drizzle-orm";
import { agents, heartbeatRuns, issueCommentReactions, type Db } from "@paperclipai/db";
import type { CommentReaction } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { conflict, unprocessable } from "../errors.js";
import { findLiveComment, turnMessageId } from "./comment-replies.js";

const MAX_REACTIONS_PER_ACTOR = 8;
export const CHAT_MESSAGE_SEEN_EMOJI = "👀";
const PROVIDERS_WITH_OWN_CHAT_SIGNS = ["openai_dot", "grok_bot", "muse"];
type Connection = Pick<Db, "select" | "selectDistinct">;
type Actor = { userId: string; agentId?: undefined; runId?: null } | { agentId: string; userId?: undefined; runId: string };

export async function loadCommentReactions(db: Connection, companyId: string, commentIds: readonly string[]) {
  const byComment = new Map<string, CommentReaction[]>();
  if (!commentIds.length) return byComment;
  const rows = await db.select().from(issueCommentReactions)
    .where(and(eq(issueCommentReactions.companyId, companyId), inUuidArray(issueCommentReactions.commentId, commentIds)))
    .orderBy(asc(issueCommentReactions.createdAt), asc(issueCommentReactions.id));
  for (const row of rows) {
    const reactions = byComment.get(row.commentId) ?? [];
    byComment.set(row.commentId, reactions);
    let reaction = reactions.find(entry => entry.emoji === row.emoji);
    if (!reaction) reactions.push(reaction = { emoji: row.emoji, actors: [] });
    reaction.actors.push({ type: row.userId ? "user" : "agent", id: (row.userId ?? row.agentId)!, createdAt: row.createdAt.toISOString() });
  }
  return byComment;
}

export async function withCommentReactions<Comment extends { id: string }>(db: Connection, companyId: string, comments: Comment[]) {
  const reactions = await loadCommentReactions(db, companyId, comments.map(comment => comment.id));
  return reactions.size ? comments.map(comment => reactions.has(comment.id) ? { ...comment, reactions: reactions.get(comment.id) } : comment) : comments;
}

export async function changeCommentReaction(db: Db, input: {
  companyId: string; issueId: string; commentId?: string; emoji: string; remove?: boolean; actor: Actor;
}) {
  const { companyId, issueId, emoji, actor } = input;
  let commentId = input.commentId ?? null;
  if (!commentId && actor.agentId) {
    const [run] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, actor.runId), eq(heartbeatRuns.companyId, companyId)));
    commentId = turnMessageId(run?.contextSnapshot ?? null);
  }
  commentId = await findLiveComment(db, { companyId, issueId }, commentId);
  if (!commentId) throw unprocessable("This message is no longer available", { code: "reaction_target_unavailable" });
  const mine = and(eq(issueCommentReactions.companyId, companyId), eq(issueCommentReactions.commentId, commentId),
    actor.agentId ? eq(issueCommentReactions.agentId, actor.agentId) : eq(issueCommentReactions.userId, actor.userId!));
  let changed: boolean;
  if (input.remove) {
    changed = (await db.delete(issueCommentReactions).where(and(mine, eq(issueCommentReactions.emoji, emoji)))
      .returning({ id: issueCommentReactions.id })).length > 0;
  } else {
    const [existing] = await db.select({ total: count() }).from(issueCommentReactions).where(mine);
    if ((existing?.total ?? 0) >= MAX_REACTIONS_PER_ACTOR) throw conflict("This message already has your maximum number of reactions");
    changed = (await db.insert(issueCommentReactions).values({ companyId, issueId, commentId, emoji,
      userId: actor.userId ?? null, agentId: actor.agentId ?? null, createdByRunId: actor.runId ?? null })
      .onConflictDoNothing().returning({ id: issueCommentReactions.id })).length > 0;
  }
  return { commentId, changed, reactions: (await loadCommentReactions(db, companyId, [commentId])).get(commentId) ?? [] };
}

export async function markChatMessageSeen(tx: Pick<Db, "select" | "insert">, message: {
  companyId: string; issueId: string; commentId: string; agentId: string; body: string;
}) {
  const { companyId, issueId, commentId, agentId } = message;
  if (/^\s*\//.test(message.body)) return;
  const [agent] = await tx.select({ status: agents.status, adapterType: agents.adapterType, adapterConfig: agents.adapterConfig })
    .from(agents).where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)));
  if (!agent || ["paused", "terminated"].includes(agent.status)) return;
  if (agent.adapterType === "paperclip_runner" && PROVIDERS_WITH_OWN_CHAT_SIGNS.includes(String(agent.adapterConfig?.provider))) return;
  await tx.insert(issueCommentReactions).values({ companyId, issueId, commentId, agentId, emoji: CHAT_MESSAGE_SEEN_EMOJI })
    .onConflictDoNothing();
}
