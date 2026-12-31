import { messageExcerpt } from "@/lib/message-thread";
import type { TaskChatReplyTarget } from "./task-chat-model";
/**
 * Live adapter: normalize the existing IssueChatComment stream (including
 * optimistic echoes) into the redesign's TaskChatItem[] model. This is the
 * seam that lets the new render layer show live task data without touching the
 * comment data pipeline. Rich agent-run streaming (thinking/tool/diff) is
 * demonstrated in the harness and layered onto this adapter as a later step;
 * the baseline live thread renders the author-typed message history + optimistic
 * echo, which is the core legibility win.
 */
import type { AvatarAgent } from "../AgentAvatar";
import type { IssueChatComment } from "@/lib/issue-chat-messages";
import { resolveCommentAttribution } from "@/lib/comment-attribution";
import { resolveIssueChatHumanAuthor } from "@/lib/issue-chat-human-author";
import { resolveActorProfileAttribution } from "../CommentStructuredMeta";
import type { CompanyUserProfile } from "@/lib/company-members";
import type { TaskChatAuthorKind, TaskChatItem, TaskChatMessageItem } from "./task-chat-model";

export interface TaskChatAdapterContext {
  agentMap?: ReadonlyMap<string, AvatarAgent & { icon?: string | null }>;
  userLabelMap?: ReadonlyMap<string, string> | null;
  userProfileMap?: ReadonlyMap<string, CompanyUserProfile> | null;
  currentUserId?: string | null;
  /**
   * Task's current assignee. Agent comments from anyone else are cross-issue
   * writes and get a "for {user}" attribution chip (the open cross-task write design (attribution)).
   */
  issueAssigneeAgentId?: string | null;
  verificationCaveatsByRunId?: ReadonlyMap<string, TaskChatMessageItem["verificationCaveats"]>;
}

function effectiveAgentId(comment: IssueChatComment): string | null {
  return comment.authorAgentId ?? comment.derivedAuthorAgentId ?? null;
}

function authorKind(comment: IssueChatComment): TaskChatAuthorKind {
  // The server-authored presentation contract wins over attribution. Some
  // control-plane notices keep the run agent as their author for audit and
  // authorization, but they must still use the system-notice renderer.
  // System authorship also wins over any derivable run→agent linkage
  // (PAP-443): recovery notices carry a derivedAuthorAgentId but must not
  // render as agent bubbles.
  if (
    comment.presentation?.kind === "system_notice" ||
    comment.authorType === "system"
  ) {
    return "system";
  }
  if (effectiveAgentId(comment)) return "agent";
  if (comment.authorType === "user") return "human";
  return "agent";
}

const messageTimeFormat = new Intl.DateTimeFormat([], { hour: "numeric", minute: "2-digit" });

/** Shared bubble-footer time format ("2:34 PM") — also used by the description bubble (PAP-375). */
export function formatTaskChatTimestamp(value: unknown): string | undefined {
  if (!value) return undefined;
  const d = value instanceof Date ? value : new Date(value as string);
  if (Number.isNaN(d.getTime())) return undefined;
  return messageTimeFormat.format(d);
}

/** Keep every comment footer on the same compact, user-visible timestamp. */
export function formatTaskChatCommentTimestamp(
  comment: IssueChatComment,
  _kind: TaskChatAuthorKind,
): string | undefined {
  return formatTaskChatTimestamp(comment.createdAt);
}

export function isConversationSessionStartComment(
  comment: Pick<IssueChatComment, "conversationSessionGeneration" | "origin">,
): boolean {
  return (
    comment.origin !== "fast_response" &&
    typeof comment.conversationSessionGeneration === "number" &&
    comment.conversationSessionGeneration > 0
  );
}

const REPLY_PREVIEW_LENGTH = 400;

function replyTargetFor(id: string, target: IssueChatComment | undefined, ctx: TaskChatAdapterContext): TaskChatReplyTarget {
  if (!target || target.deletedAt) return { id, authorName: "", excerpt: "Earlier message" };
  const agentId = effectiveAgentId(target);
  const isCurrentUser = !agentId && Boolean(target.authorUserId && target.authorUserId === ctx.currentUserId);
  const authorName = agentId ? ctx.agentMap?.get(agentId)?.name ?? "Agent"
    : isCurrentUser ? "You"
    : (target.authorUserId && ctx.userLabelMap?.get(target.authorUserId)) || "Someone";
  const preview = messageExcerpt(target.body, REPLY_PREVIEW_LENGTH);
  return {
    id,
    authorName,
    ...(isCurrentUser ? { isCurrentUser: true } : {}),
    excerpt: messageExcerpt(target.body) || "Attachment",
    ...(preview ? { preview } : {}),
  };
}

export function commentsToTaskChatItems(
  comments: IssueChatComment[],
  ctx: TaskChatAdapterContext = {},
): TaskChatItem[] {
  const items: TaskChatItem[] = [];
  const byId = new Map(comments.map((comment) => [comment.id, comment]));
  let previousMessageId: string | undefined;
  for (const comment of comments) {
    if (comment.deletedAt) continue;
    if (isConversationSessionStartComment(comment)) {
      items.push({ id: comment.id, kind: "marker", variant: "session_start", label: "New session",
        detail: "Earlier messages and files are still available.", createdAtIso: new Date(comment.createdAt).toISOString() });
      continue;
    }
    const kind = authorKind(comment);
    let authorName: string | undefined;
    let agentIcon: string | null | undefined;
    let onBehalfOfUserName: string | undefined;
    const humanAuthor = kind === "human" ? resolveIssueChatHumanAuthor({
      authorUserId: comment.authorUserId,
      authorName: comment.authorUserId ? ctx.userLabelMap?.get(comment.authorUserId) : null,
      actorProfile: comment.actorProfile,
      currentUserId: ctx.currentUserId,
      userProfileMap: ctx.userProfileMap,
    }) : undefined;
    const actorProfileAttribution = kind === "human"
      ? resolveActorProfileAttribution({
          actorProfile: comment.actorProfile,
          authorUserId: comment.authorUserId,
          userLabelMap: ctx.userLabelMap,
          userProfileMap: ctx.userProfileMap,
        })
      : null;
    if (kind === "agent") {
      const agentId = effectiveAgentId(comment);
      authorName = (agentId && ctx.agentMap?.get(agentId)?.name) || "Agent";
      agentIcon = agentId ? ctx.agentMap?.get(agentId)?.icon : undefined;
      onBehalfOfUserName = resolveCommentAttribution({
        authorAgentId: agentId,
        onBehalfOfUserId: comment.onBehalfOfUserId ?? null,
        issueAssigneeAgentId: ctx.issueAssigneeAgentId,
        resolveUserLabel: (userId) => ctx.userLabelMap?.get(userId),
      })?.userName;
    } else if (kind === "human") {
      authorName = humanAuthor!.authorName;
    }
    const queued = comment.queueState === "queued" || comment.clientStatus === "queued";
    const optimistic =
      queued
        ? "queued"
        : comment.clientStatus === "pending"
          ? "pending"
          : undefined;
    const createdAtIso =
      comment.createdAt instanceof Date
        ? comment.createdAt.toISOString()
        : comment.createdAt
          ? String(comment.createdAt)
          : undefined;
    // Durable run-authored comments already carry their source run directly.
    // Activity-derived `runId` is a useful fallback for older rows, but it may
    // arrive later (or be omitted entirely for server-materialized final
    // replies). Prefer the stored provenance so settled-response decorations
    // such as verification caveats are never lost.
    const sourceRunId = comment.createdByRunId
      ?? comment.runId
      ?? comment.derivedCreatedByRunId
      ?? null;
    const replyTo = comment.replyToCommentId && (kind === "human" || comment.replyToCommentId !== previousMessageId)
      ? replyTargetFor(comment.replyToCommentId, byId.get(comment.replyToCommentId), ctx) : undefined;
    if (kind !== "system") previousMessageId = comment.id;
    items.push({
      ...(replyTo ? { replyTo } : {}),
      ...(comment.reactions?.length ? { reactions: comment.reactions } : {}),
      ...(comment.referencedAttachments?.length ? { referencedAttachments: comment.referencedAttachments } : {}),
      id: comment.id || comment.clientId || `${comment.createdAt}`,
      renderKey: comment.clientId ?? comment.id,
      kind: "message",
      author: kind,
      authorName,
      ...(humanAuthor ? {
        authorUserId: comment.authorUserId,
        authorAvatarUrl: humanAuthor.avatarUrl,
        isCurrentUser: humanAuthor.isCurrentUser,
      } : {}),
      ...(actorProfileAttribution ? { actorProfileAttribution } : {}),
      ...(comment.kvLabels && Object.keys(comment.kvLabels).length > 0 ? { kvLabels: comment.kvLabels } : {}),
      ...(comment.schemaBlocks && comment.schemaBlocks.length > 0 ? { schemaBlocks: comment.schemaBlocks } : {}),
      agent: effectiveAgentId(comment) ? ctx.agentMap?.get(effectiveAgentId(comment)!) ?? { id: effectiveAgentId(comment)! } : undefined,
      text: comment.body,
      ...(comment.questionReceipt ? { questionReceipt: comment.questionReceipt } : {}),
      ...(comment.deliveryFailed ? { deliveryFailed: true } : {}),
      origin: comment.origin ?? "comment",
      chatMessage: comment.metadata?.chatMessage,
      sourceChannel: kind === "human" ? comment.metadata?.sourceChannel : undefined,
      ...(kind === "human" && comment.metadata?.pageContext
        ? { pageContext: comment.metadata.pageContext }
        : {}),
      ...(kind === "human" && comment.nativeCommand === "swarm" ? { nativeCommand: "swarm" as const } : {}),
      timestamp: formatTaskChatCommentTimestamp(comment, kind),
      optimistic,
      queueTargetRunId: queued ? comment.queueTargetRunId ?? null : null,
      verificationCaveats: sourceRunId
        ? ctx.verificationCaveatsByRunId?.get(sourceRunId)
        : undefined,
      agentIcon,
      onBehalfOfUserName,
      ...(kind === "agent" && sourceRunId ? { sourceRunId } : {}),
      // System notices carry their structured hints through to the render
      // layer (PAP-443); other authors keep the item lean.
      presentation: kind === "system" ? comment.presentation ?? null : undefined,
      metadata: kind === "system" ? comment.metadata ?? null : undefined,
      runAgentId: kind === "system" ? comment.runAgentId ?? null : undefined,
      createdAtIso,
    });
  }
  return items;
}

function continuationAt(item: TaskChatItem | undefined) {
  const turn = item?.kind === "turn" && item.standaloneHeader ? item : undefined;
  const reply = item?.kind === "message" ? item : turn?.finalResponse;
  if (!reply || reply.author !== "agent" || reply.origin === "fast_response" ||
      reply.chatMessage || reply.optimistic || reply.interstitial || !reply.text.trim() ||
      turn?.summary.failed || reply.attachedTurn?.summary.failed) return;
  return {
    reply, turn,
    runId: reply.sourceRunId ?? turn?.sourceRunId,
    authorId: reply.agent?.id ?? turn?.agent?.id,
  };
}

export function groupFastReplies(
  items: TaskChatItem[],
  comments: ReadonlyMap<string, IssueChatComment>,
  { tailRunId, tailAgentId, initialRunId }: {
    tailRunId?: string | null;
    tailAgentId?: string | null;
    initialRunId?: string;
  } = {},
) {
  let grouped: TaskChatItem[] | undefined;
  let tailOpening: string | undefined;
  let tailOpeningId: string | undefined;
  for (let i = 0; i < items.length; i++) {
    const receipt = items[i];
    if (receipt.kind !== "message" || receipt.origin !== "fast_response" || !receipt.text.trim()) continue;
    const agentId = receipt.agent?.id;
    if (!agentId || receipt.author !== "agent") continue;
    const next = items[i + 1];
    let current = continuationAt(next);
    const runId = next ? current?.runId : tailRunId;
    const authorId = next ? current?.authorId : tailAgentId;
    if (!runId || authorId !== agentId) continue;

    const sourceId = comments.get(receipt.id)?.fastResponseSourceCommentId;
    const previous = items[i - 1];
    if (sourceId === null) {
      if (runId !== initialRunId || (i !== 0 && !(i === 1 && previous.kind === "brief"))) continue;
    } else if (
      !sourceId || previous?.kind !== "message" || previous.author !== "human" ||
      previous.id !== sourceId || comments.get(sourceId)?.consumedByRunId !== runId
    ) continue;

    grouped ??= items.slice();
    const receiptIndex = i;
    let hoistedReportedTasks = receipt.reportedTasks;
    let hoistedReportedTaskIds: Set<string> | undefined;
    let hoistedReplyTo = receipt.replyTo;
    grouped[receiptIndex] = {
      ...receipt,
      hasContinuation: true,
      ...(!current ? { isTailOpening: true } : {}),
    };
    const opening = [receipt.text];
    if (!current) {
      tailOpening = receipt.text;
      tailOpeningId = receipt.id;
    }
    while (current) {
      const { reply, turn } = current;
      if (reply.reportedTasks?.length) {
        if (!hoistedReportedTasks?.length) {
          hoistedReportedTasks = reply.reportedTasks;
        } else {
          hoistedReportedTaskIds ??= new Set(hoistedReportedTasks.map((task) => task.id));
          const added = reply.reportedTasks.filter((task) => {
            if (hoistedReportedTaskIds!.has(task.id)) return false;
            hoistedReportedTaskIds!.add(task.id);
            return true;
          });
          if (added.length) hoistedReportedTasks = [...hoistedReportedTasks, ...added];
        }
      }
      if (!hoistedReplyTo && reply.replyTo) {
        hoistedReplyTo = reply.replyTo;
      }
      const following = continuationAt(items[i + 2]);
      const more = following?.runId === runId && following.authorId === agentId;
      const { reportedTasks: _droppedReported, replyTo: _droppedReplyTo, ...replyWithoutRef } = reply;
      const continuation = {
        ...replyWithoutRef,
        fastReplyText: more ? receipt.text : opening.join("\n\n"),
        ...(more ? { hasContinuation: true } : {}),
      };
      grouped[++i] = turn ? { ...turn, finalResponse: continuation } : continuation;
      if (!more) break;
      opening.push(reply.text);
      current = following;
    }
    if (hoistedReportedTasks !== receipt.reportedTasks || hoistedReplyTo !== receipt.replyTo) {
      grouped[receiptIndex] = {
        ...receipt,
        hasContinuation: true,
        ...(hoistedReportedTasks?.length ? { reportedTasks: hoistedReportedTasks } : {}),
        ...(hoistedReplyTo ? { replyTo: hoistedReplyTo } : {}),
      };
    }
  }
  return { items: grouped ?? items, tailOpening, tailOpeningId };
}

export function replyCopyText(item: TaskChatMessageItem) {
  return item.fastReplyText ? `${item.fastReplyText}\n\n${item.text}` : item.text;
}
