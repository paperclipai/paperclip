import type { IssueChatComment } from "./issue-chat-messages";

export function isConversationSessionStartComment(
  comment: Pick<IssueChatComment, "conversationSessionGeneration" | "origin">,
): boolean {
  return comment.origin !== "fast_response" &&
    typeof comment.conversationSessionGeneration === "number" && comment.conversationSessionGeneration > 0;
}

function time(value: Date | string) {
  return new Date(value).getTime() || 0;
}

export function chatCommentPositions(comments: readonly IssueChatComment[], view: "task" | "conversation" | "minichat") {
  const conversationMode = view !== "task";
  const positions = new Map<string, { ms: number; order: number }>();
  const inputs: { id: string; sent: number; runId?: string | null }[] = [];
  for (const comment of comments) {
    const sent = time(comment.createdAt);
    const reset = conversationMode && isConversationSessionStartComment(comment) && comment.conversationSessionStartedAt;
    const placement = view === "minichat" ? undefined : comment;
    positions.set(comment.id, {
      ms: reset ? Math.max(sent, time(reset)) : placement?.conversationAnchorAt ? time(placement.conversationAnchorAt) : sent,
      order: 1 + Math.min(placement?.conversationAnchorSequence ?? 0, 999) / 1000,
    });
    if (conversationMode && comment.authorType === "user" && comment.origin !== "fast_response" &&
        !placement?.steeredIntoRunId && !comment.derivedAuthorAgentId && !comment.id.startsWith("interaction-response:")) {
      inputs.push({ id: comment.id, sent, runId: placement?.consumedByRunId });
    }
  }
  inputs.sort((a, b) => a.sent - b.sent || a.id.localeCompare(b.id));
  let previous = { ms: -Infinity, order: 0 };
  let previousRun: string | null | undefined;
  for (const input of inputs) {
    const position = positions.get(input.id)!;
    if (input.runId && input.runId === previousRun && position.ms === previous.ms) {
      if (position.order > previous.order) previous = position;
      continue;
    }
    if (position.ms <= previous.ms) {
      position.ms = previous.ms;
      position.order = Math.max(position.order, previous.order + 0.001);
    }
    previous = position;
    previousRun = input.runId;
  }
  for (const comment of comments) {
    if (comment.origin !== "fast_response" || !comment.fastResponseSourceCommentId) continue;
    const source = positions.get(comment.fastResponseSourceCommentId);
    if (source) positions.set(comment.id, { ms: source.ms, order: source.order + 0.0005 });
  }
  return positions;
}
