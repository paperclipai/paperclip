import { z } from "zod";

export const CHAT_TASK_OUTCOMES = ["done", "blocked", "in_review", "cancelled", "stopped", "still_running"] as const;
export type ChatTaskOutcome = (typeof CHAT_TASK_OUTCOMES)[number];

export const CHAT_UPDATE_LEVELS = ["results", "needs_me"] as const;
export type ChatUpdateLevel = (typeof CHAT_UPDATE_LEVELS)[number];
export const DEFAULT_CHAT_UPDATE_LEVEL: ChatUpdateLevel = "results";

export interface ChatSettings {
  updateLevel: ChatUpdateLevel;
  updateNote: string | null;
  updatedByType: "user" | "agent" | null;
  updatedAt: string | null;
}

export const updateChatSettingsSchema = z.object({
  updateLevel: z.enum(CHAT_UPDATE_LEVELS),
  updateNote: z.string().trim().max(500).nullable().optional(),
}).strict();
export type UpdateChatSettings = z.infer<typeof updateChatSettingsSchema>;

export function chatUpdateIsDue(level: ChatUpdateLevel, outcome: ChatTaskOutcome) {
  return level !== "needs_me" || !["done", "cancelled", "still_running"].includes(outcome);
}

const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200D\uFE0F]*$/u;
export const commentReactionEmojiSchema = z.string().trim().min(1).max(32).regex(EMOJI, "Use one emoji");
export const changeCommentReactionSchema = z.object({
  commentId: z.string().uuid().optional(), emoji: commentReactionEmojiSchema, remove: z.boolean().optional(),
}).strict();

export interface CommentReaction {
  emoji: string;
  actors: { type: "user" | "agent"; id: string; createdAt: string }[];
}

export const TASK_GROUPS = ["waiting_on_you", "working", "idle", "not_started", "resolved"] as const;
export type TaskGroup = (typeof TASK_GROUPS)[number];
export const TASK_GROUP_LABELS: Record<TaskGroup, string> = {
  waiting_on_you: "Waiting on you",
  working: "Working",
  idle: "Idle",
  not_started: "Not started",
  resolved: "Resolved",
};

export interface TaskGroupFacts {
  status: string;
  request: "question" | "decision" | null;
  run: "running" | "queued" | null;
  stopped: boolean;
  retrying: boolean;
  nextCheckAt: string | null;
  agentReview: boolean;
  openBlockers: { identifier: string | null; cancelled: boolean }[];
  assignee: "agent" | "viewer" | "other_person" | null;
  everRan: boolean;
}
export interface TaskGroupState {
  group: TaskGroup;
  reason: string;
}

export function deriveTaskGroup(task: TaskGroupFacts, subtasks: TaskGroupState[] = []): TaskGroupState {
  const is = (group: TaskGroup, reason: string): TaskGroupState => ({ group, reason });
  if (task.status === "done") return is("resolved", "Done");
  if (task.status === "cancelled") return is("resolved", "Cancelled");
  if (task.request) return is("waiting_on_you", task.request === "question" ? "Has a question for you" : "Needs your decision");
  if (!task.run && !task.retrying) {
    if (task.stopped) return is("waiting_on_you", "Stopped and needs your help");
    const cancelled = task.openBlockers.find(blocker => blocker.cancelled);
    if (cancelled && task.status !== "backlog" && task.assignee !== "other_person") {
      return is("waiting_on_you", `Waits for ${cancelled.identifier ?? "another task"}, which was cancelled`);
    }
    if (task.status === "blocked" && !task.openBlockers.length && task.assignee !== "other_person") return is("waiting_on_you", "Blocked");
    if (task.status === "in_review" && !task.agentReview && task.assignee !== "other_person") return is("waiting_on_you", "Ready for your review");
    if (task.assignee === "viewer" && task.status !== "backlog" && !task.openBlockers.length) return is("waiting_on_you", "Assigned to you");
  }
  if (subtasks.some(subtask => subtask.group === "waiting_on_you")) return is("waiting_on_you", "A subtask needs you");
  if (task.run === "running") return is("working", "Running");
  if (task.run === "queued") return is("working", "Starting");
  if (task.retrying) return is("working", "Retrying");
  if (task.openBlockers.length) {
    const [first, ...others] = task.openBlockers;
    return is("working", `Waits for ${first!.identifier ?? "another task"}${others.length ? ` and ${others.length} more` : ""}`);
  }
  if (task.agentReview) return is("working", "In review by an agent");
  if (subtasks.some(subtask => subtask.group === "working")) return is("working", "A subtask is running");
  if (task.nextCheckAt) return is("working", "Checks again later");
  if (task.assignee === "other_person" && task.status !== "backlog") return is("working", "With another person");
  if (task.status === "backlog") return is("not_started", "In the backlog");
  if (!task.everRan) return is("not_started", task.assignee ? "Not started" : "No one is assigned");
  return is("idle", "Nothing is running");
}
