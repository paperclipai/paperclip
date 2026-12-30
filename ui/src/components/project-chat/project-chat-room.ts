import { createContext, useContext, type RefObject } from "react";
import type { Agent, ProjectChatLane, ProjectChatTimelineEntry } from "@paperclipai/shared";

export const PROJECT_CHAT_PEOPLE = "people";
export type ProjectChatRecipientValue = typeof PROJECT_CHAT_PEOPLE | `agent:${string}`;

export interface ProjectChatTimeline {
  entries: readonly ProjectChatTimelineEntry[];
  otherLanes: readonly ProjectChatLane[];
  windowStart: number;
  hasOlder: boolean;
  loadingOlder: boolean;
  olderError: boolean;
  loadOlder: () => unknown;
  failed: boolean;
  retry: () => unknown;
}

export interface ProjectChatIdentity {
  companyId: string;
  projectId: string;
  currentUserId: string | null;
  agentById: ReadonlyMap<string, Agent>;
}

export interface ProjectChatComposerHandle {
  blockedReason: () => string | null;
  sending: () => boolean;
  announceWait: () => void;
  refuse: (reason: string) => void;
  takeText: () => string;
  addText: (text: string) => void;
  focus: () => boolean;
}

export interface ProjectChatRecipient {
  value: ProjectChatRecipientValue;
  label: string;
  agents: readonly Agent[];
  draftKey: string;
  select: (value: ProjectChatRecipientValue, quote?: string) => void;
  registerComposer: (handle: RefObject<ProjectChatComposerHandle>) => () => void;
  flush: (sent: boolean) => void;
}

export const ProjectChatTimelineContext = createContext<ProjectChatTimeline | null>(null);
export const ProjectChatIdentityContext = createContext<ProjectChatIdentity | null>(null);
export const ProjectChatRecipientContext = createContext<ProjectChatRecipient | null>(null);
export const ProjectChatLaneAgentContext = createContext<string | null>(null);

export const useProjectChatTimeline = () => useContext(ProjectChatTimelineContext);
export const useProjectChatIdentity = () => useContext(ProjectChatIdentityContext);
export const useProjectChatRecipient = () => useContext(ProjectChatRecipientContext);

export function projectChatDraftKey(input: {
  companyId: string; userId: string | null | undefined; projectId: string; recipient: ProjectChatRecipientValue;
}) {
  return `paperclip:project-chat-draft:${input.companyId}:${input.userId ?? "local-board"}:${input.projectId}:${input.recipient}`;
}

export function projectChatQuote(authorName: string | null, body: string) {
  const text = body.replace(/\s+/g, " ").trim();
  const excerpt = text.length > 200 ? `${text.slice(0, 199)}…` : text;
  return `> ${authorName ?? "Board"}: ${excerpt}\n\n`;
}

export function projectChatWindowStart(ownWindowStart: number, timeline: Pick<ProjectChatTimeline, "windowStart"> | null) {
  return timeline ? Math.max(ownWindowStart, timeline.windowStart) : ownWindowStart;
}
