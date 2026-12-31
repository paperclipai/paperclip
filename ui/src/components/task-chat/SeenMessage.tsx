import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import type { CommentReaction } from "@paperclipai/shared";
import type { TaskChatItem, TaskChatMessageItem } from "./task-chat-model";

export const SEEN_DELAY_MS = 2_000;

const QUIET_KINDS = new Set<TaskChatItem["kind"]>(["thinking", "tool", "status", "marker", "usage", "activity_phase", "protocol", "subagent_group", "workflow", "timer"]);

function hasAgentReaction(reactions: readonly CommentReaction[] | undefined) {
  return reactions?.some((reaction) => reaction.actors.some((actor) => actor.type === "agent")) ?? false;
}

function answers(reply: TaskChatMessageItem, messageId: string) {
  return !reply.replyTo || reply.replyTo.id === messageId;
}

function isSign(item: TaskChatItem, messageId: string): boolean {
  if (item.kind === "turn") {
    if (item.finalResponse) return answers(item.finalResponse, messageId);
    return item.settled || item.items.some((child) => isSign(child as TaskChatItem, messageId));
  }
  if (item.kind === "message") return item.author !== "human" && !item.chatMessage && item.text.trim().length > 0 && answers(item, messageId);
  if (item.kind === "protocol" && item.surface === "runtime_request") return !item.carried;
  return !QUIET_KINDS.has(item.kind);
}

export function messageWithoutSign(items: readonly TaskChatItem[], live: readonly TaskChatItem[]): TaskChatMessageItem | null {
  let index = items.length - 1;
  while (index >= 0) {
    const item = items[index]!;
    if (item.kind === "message" && item.author === "human") break;
    index -= 1;
  }
  const message = items[index];
  if (message?.kind !== "message" || message.optimistic || hasAgentReaction(message.reactions)) return null;
  const later = [...items.slice(index + 1), ...live];
  return later.some((item) => isSign(item, message.id)) ? null : message;
}

const SeenMessageContext = createContext<string | null>(null);

export function SeenMessageProvider({ items, live, startedTasks, waiting, sentAt, children }: {
  items: readonly TaskChatItem[];
  live: readonly TaskChatItem[];
  startedTasks: readonly TaskChatItem[];
  waiting: boolean;
  sentAt: (messageId: string) => number;
  children: ReactNode;
}) {
  const message = waiting ? messageWithoutSign(items, live) : null;
  const sent = message ? sentAt(message.id) : 0;
  const started = startedTasks.some((item) => item.kind !== "task_handoff" || Date.parse(item.handoff.createdAt) > sent);
  const id = message && !started ? message.id : null;
  const [seenId, setSeenId] = useState<string | null>(null);
  useEffect(() => {
    if (!id) return;
    const passed = Math.max(0, Date.now() - sent);
    const timer = window.setTimeout(() => setSeenId(id), Math.max(0, SEEN_DELAY_MS - passed));
    return () => window.clearTimeout(timer);
  }, [id, sent]);
  return <SeenMessageContext.Provider value={id !== null && id === seenId ? id : null}>{children}</SeenMessageContext.Provider>;
}

export function showsOwnChatProgress(agent: { adapterType: string; adapterConfig?: Record<string, unknown> | null } | undefined) {
  return agent?.adapterType === "paperclip_runner" && ["openai_dot", "grok_bot", "claude_duet", "muse"].includes(String(agent.adapterConfig?.provider));
}

export function useIsSeenMessage(messageId: string) {
  return useContext(SeenMessageContext) === messageId;
}
