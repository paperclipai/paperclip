import { z } from "zod";
import { extractAgentMentionIds } from "./project-mentions.js";

/** Origin kind of the channel-scoped issue that holds a room's conversation. */
export const AGENT_ROOM_ORIGIN_KIND = "agent_room";
/** Agent replies in a row, with no message from a person, before the room waits for one. */
export const AGENT_ROOM_MAX_AGENT_TURNS = 4;
export const AGENT_ROOM_MAX_MEMBERS = 12;

export const createAgentRoomSchema = z.object({
  name: z.string().trim().min(1).max(80),
  topic: z.string().trim().max(500).nullish(),
  agentIds: z.array(z.string().uuid()).min(1).max(AGENT_ROOM_MAX_MEMBERS),
  leadAgentId: z.string().uuid().nullish(),
});
export type CreateAgentRoom = z.infer<typeof createAgentRoomSchema>;

export const updateAgentRoomSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  topic: z.string().trim().max(500).nullish(),
  agentIds: z.array(z.string().uuid()).min(1).max(AGENT_ROOM_MAX_MEMBERS).optional(),
  leadAgentId: z.string().uuid().nullish(),
});
export type UpdateAgentRoom = z.infer<typeof updateAgentRoomSchema>;

export const postAgentRoomMessageSchema = z.object({
  body: z.string().trim().min(1).max(20000),
  clientRequestId: z.string().trim().min(1).max(200).optional(),
});
export type PostAgentRoomMessage = z.infer<typeof postAgentRoomMessageSchema>;

export interface AgentRoomMember {
  agentId: string;
  name: string;
  icon: string | null;
  status: string;
  role: string | null;
  position: number;
}

export interface AgentRoom {
  id: string;
  companyId: string;
  issueId: string;
  issueIdentifier: string | null;
  name: string;
  topic: string | null;
  leadAgentId: string | null;
  members: AgentRoomMember[];
  /** The member replying now, if any. */
  activeAgentId: string | null;
  /** Members waiting for their turn, in order. */
  turnQueue: string[];
  /** True when agents have replied to each other as often as allowed and the room waits for a person. */
  waitingForPerson: boolean;
  lastMessageAt: string | null;
  lastMessagePreview: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AgentRoomMessage {
  id: string;
  body: string;
  authorAgentId: string | null;
  authorUserId: string | null;
  authorName: string;
  createdAt: string;
}

export interface AgentRoomDetail extends AgentRoom {
  messages: AgentRoomMessage[];
}

/* ------------------------------------------------------------------ */
/* Turn-taking. Pure functions: the server engine applies them to each */
/* new comment in order and persists the resulting state.              */
/* ------------------------------------------------------------------ */

export interface AgentRoomTurnMember {
  id: string;
  name: string;
}

export interface AgentRoomTurnState {
  turnQueue: string[];
  agentTurnsSinceHuman: number;
}

export interface AgentRoomTurnComment {
  authorAgentId: string | null;
  authorUserId: string | null;
  body: string;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Members a message addresses, in the order they appear. Accepts mention links
 * (`[@Name](agent://id)`) and plain `@Name` text, matched to member names
 * without regard to case. Longer names win over shorter ones that prefix them.
 */
export function findAddressedRoomMembers(body: string, members: AgentRoomTurnMember[]): string[] {
  if (!body || members.length === 0) return [];
  const memberIds = new Set(members.map((member) => member.id));
  const hits: Array<{ index: number; agentId: string }> = [];

  const linkRe = /\[[^\]]*]\((agent:\/\/[^)\s]+)\)/gi;
  let match: RegExpExecArray | null;
  const linkSpans: Array<[number, number]> = [];
  while ((match = linkRe.exec(body)) !== null) {
    const [agentId] = extractAgentMentionIds(match[0]);
    linkSpans.push([match.index, match.index + match[0].length]);
    if (agentId && memberIds.has(agentId)) hits.push({ index: match.index, agentId });
  }

  const byLength = [...members].sort((a, b) => b.name.length - a.name.length);
  const taken: Array<[number, number]> = [...linkSpans];
  for (const member of byLength) {
    const name = member.name.trim();
    if (!name) continue;
    const re = new RegExp(`(^|[^\\w@])@${escapeRegExp(name)}(?![\\w])`, "gi");
    while ((match = re.exec(body)) !== null) {
      const start = match.index + match[1].length;
      const end = start + name.length + 1;
      if (taken.some(([s, e]) => start < e && end > s)) continue;
      taken.push([start, end]);
      hits.push({ index: start, agentId: member.id });
    }
  }

  hits.sort((a, b) => a.index - b.index);
  const ordered: string[] = [];
  for (const hit of hits) if (!ordered.includes(hit.agentId)) ordered.push(hit.agentId);
  return ordered;
}

/**
 * Applies one new comment to the turn state.
 * - A person's message resets the loop guard. The members it addresses reply in
 *   order; a message that addresses nobody goes to the lead, who can bring others in.
 * - A member's reply that @mentions other members queues them, until agents have
 *   replied to each other AGENT_ROOM_MAX_AGENT_TURNS times in a row.
 * - Comments from anyone else (system notes, non-member agents) change nothing.
 */
export function applyRoomComment(
  state: AgentRoomTurnState,
  comment: AgentRoomTurnComment,
  room: { members: AgentRoomTurnMember[]; leadAgentId: string | null },
): AgentRoomTurnState {
  const memberIds = room.members.map((member) => member.id);
  if (!comment.authorAgentId && comment.authorUserId) {
    let addressed = findAddressedRoomMembers(comment.body, room.members);
    if (addressed.length === 0) {
      const lead = room.leadAgentId && memberIds.includes(room.leadAgentId) ? room.leadAgentId : memberIds[0];
      addressed = lead ? [lead] : [];
    }
    return { turnQueue: addressed, agentTurnsSinceHuman: 0 };
  }
  if (comment.authorAgentId && memberIds.includes(comment.authorAgentId)) {
    const turns = state.agentTurnsSinceHuman + 1;
    const queue = state.turnQueue.filter((id) => id !== comment.authorAgentId);
    if (turns < AGENT_ROOM_MAX_AGENT_TURNS) {
      for (const id of findAddressedRoomMembers(comment.body, room.members)) {
        if (id !== comment.authorAgentId && !queue.includes(id)) queue.push(id);
      }
    }
    return { turnQueue: turns >= AGENT_ROOM_MAX_AGENT_TURNS ? [] : queue, agentTurnsSinceHuman: turns };
  }
  return state;
}

/** Instructions stored as the room issue's description, read by every member on its turn. */
export function buildAgentRoomBrief(input: {
  name: string;
  topic: string | null;
  members: Array<{ id: string; name: string }>;
  leadAgentId: string | null;
}): string {
  const lead = input.members.find((member) => member.id === input.leadAgentId) ?? input.members[0] ?? null;
  const roster = input.members
    .map((member) => `- [@${member.name}](agent://${member.id})${lead && member.id === lead.id ? " (lead)" : ""}`)
    .join("\n");
  return [
    `This task is the chat room **${input.name}** in Paperclip. People and agents talk here together; every comment is a message in the room and every member reads the whole thread.`,
    input.topic ? `\nRoom topic: ${input.topic}` : "",
    `\nMembers:\n${roster}`,
    `\nWhen you are woken here it is your turn to speak:`,
    `1. Read the comment thread, especially the newest messages since your last reply.`,
    `2. Post exactly one comment on this task with your reply, written as a chat message: direct, conversational, no status-report headings.`,
    `3. To bring another member in, @mention them with the mention link from the list above. They reply after you, in order. Mention only the members who should speak next.`,
    `4. You may do real work your reply needs (look things up, create or update other tasks) and say what you did. Do not change this task's status, assignee, title or description, do not mark it done, and do not create subtasks under it. The room hands the turn on for you when your run ends.`,
    lead ? `\nMessages that address nobody go to ${lead.name}, who answers or brings in the right member.` : "",
  ].filter(Boolean).join("\n");
}
