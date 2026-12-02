import { z } from "zod";
import {
  AGENT_ROOM_MAX_AGENT_TURNS,
  findAddressedRoomMembers,
  type AgentRoomTurnComment,
  type AgentRoomTurnMember,
  type AgentRoomTurnState,
} from "./agent-rooms.js";

export const CHANNEL_THREAD_ORIGIN_KIND = "channel_thread";

const channelName = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .transform((value) => value.replace(/^#+/, "").trim().toLowerCase().replace(/\s+/g, "-"))
  .refine((value) => /^[a-z0-9][a-z0-9_-]*$/.test(value), "Use letters, numbers, dashes or underscores");

export const createChannelSchema = z.object({
  name: channelName,
  description: z.string().trim().max(500).optional().nullable(),
  agentsCanReply: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
});
export type CreateChannel = z.infer<typeof createChannelSchema>;

export const updateChannelSchema = z.object({
  name: channelName.optional(),
  description: z.string().trim().max(500).optional().nullable(),
  agentsCanReply: z.boolean().optional(),
  isPrivate: z.boolean().optional(),
});
export type UpdateChannel = z.infer<typeof updateChannelSchema>;

export const createChannelThreadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  body: z.string().trim().max(20_000).optional().default(""),
});
export type CreateChannelThread = z.input<typeof createChannelThreadSchema>;

export const postChannelThreadMessageSchema = z.object({
  body: z.string().trim().min(1).max(20_000),
  alsoSendToChannel: z.boolean().optional(),
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type PostChannelThreadMessage = z.infer<typeof postChannelThreadMessageSchema>;

export const updateChannelThreadSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  channelId: z.string().uuid().optional(),
});
export type UpdateChannelThread = z.infer<typeof updateChannelThreadSchema>;

export const updateChannelThreadStateSchema = z.object({
  saved: z.boolean().optional(),
  muted: z.boolean().optional(),
  read: z.boolean().optional(),
  throughMessageId: z.string().uuid().optional(),
});
export type UpdateChannelThreadState = z.infer<typeof updateChannelThreadStateSchema>;

export interface Channel {
  id: string;
  companyId: string;
  name: string;
  description: string | null;
  agentsCanReply: boolean;
  isPrivate: boolean;
  joined: boolean;
  memberCount: number;
  threadCount: number;
  unreadThreadCount: number;
  lastActivityAt: string | null;
  createdAt: string;
}

export interface ChannelParticipant {
  kind: "user" | "agent";
  id: string;
  name: string;
  icon: string | null;
}

export interface ChannelThread {
  id: string;
  companyId: string;
  channelId: string;
  channelName: string;
  issueId: string;
  title: string;
  preview: string | null;
  authorName: string | null;
  replyCount: number;
  unreadCount: number;
  saved: boolean;
  muted: boolean;
  participants: ChannelParticipant[];
  activeAgentId: string | null;
  lastActivityAt: string;
  createdAt: string;
}

export interface ChannelThreadMessage {
  id: string;
  body: string;
  authorAgentId: string | null;
  authorUserId: string | null;
  authorName: string;
  createdAt: string;
}

export const channelThreadsInboxQuerySchema = z.object({
  before: z.string().datetime().optional(),
  beforeId: z.string().uuid().optional(),
}).refine(({ before, beforeId }) => !!before === !!beforeId, "Pass both cursor fields");

export type ChannelThreadsInboxCursor = { before: string; beforeId: string };

export interface ChannelThreadsInboxPage {
  threads: ChannelThread[];
  nextCursor: ChannelThreadsInboxCursor | null;
}

export type ChannelTimelineEntry =
  | { kind: "thread"; thread: ChannelThread; createdAt: string; unread: boolean }
  | { kind: "sharedReply"; threadId: string; threadTitle: string; message: ChannelThreadMessage; createdAt: string; unread: boolean };

export interface ChannelThreadDetail extends ChannelThread {
  messages: ChannelThreadMessage[];
  lastReadAt: string | null;
  firstUnreadMessageId: string | null;
}

export interface ChannelThreadList {
  threads: ChannelThread[];
}

/**
 * Applies one new comment to a channel thread's turn state. Unlike rooms, nobody
 * replies unless they are addressed: a person's message queues the agents it
 * @mentions, and an agent's reply can bring in others until the loop guard trips.
 */
export function applyChannelThreadComment(
  state: AgentRoomTurnState,
  comment: AgentRoomTurnComment,
  agents: AgentRoomTurnMember[],
): AgentRoomTurnState {
  if (!comment.authorAgentId && comment.authorUserId) {
    return { turnQueue: findAddressedRoomMembers(comment.body, agents), agentTurnsSinceHuman: 0 };
  }
  if (comment.authorAgentId) {
    const turns = state.agentTurnsSinceHuman + 1;
    const queue = state.turnQueue.filter((id) => id !== comment.authorAgentId);
    if (turns >= AGENT_ROOM_MAX_AGENT_TURNS) return { turnQueue: [], agentTurnsSinceHuman: turns };
    for (const id of findAddressedRoomMembers(comment.body, agents)) {
      if (id !== comment.authorAgentId && !queue.includes(id)) queue.push(id);
    }
    return { turnQueue: queue, agentTurnsSinceHuman: turns };
  }
  return state;
}

/** Instructions stored as the thread issue's description, read by an agent when it is @mentioned. */
export function buildChannelThreadBrief(input: { channelName: string; title: string }): string {
  return [
    `This task is the thread **${input.title}** in the #${input.channelName} channel in Paperclip. People and agents discuss it in the comments; the first comment is the original post.`,
    `\nYou were woken because someone @mentioned you in the thread:`,
    `1. Read the whole comment thread, especially the newest messages that mention you.`,
    `2. Post exactly one comment on this task with your reply, written as a chat message: direct and conversational, no status-report headings.`,
    `3. If you are asked to do work, do it (look things up, create or update other tasks) and say what you did, linking any tasks you created.`,
    `4. To bring another agent in, @mention them with their agent mention link. Only mention agents who should reply next.`,
    `5. Do not change this task's status, assignee, title or description, do not mark it done, and do not create subtasks under it. The thread hands the turn on for you when your run ends.`,
  ].join("\n");
}
