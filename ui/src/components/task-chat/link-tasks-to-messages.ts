import type { ConversationTaskHandoff } from "@paperclipai/shared";
import type { TaskChatItem, TaskChatLinkedTask, TaskChatMessageItem } from "./task-chat-model";

function taskAsReported(handoff: ConversationTaskHandoff, commentId: string): TaskChatLinkedTask {
  const ended = handoff.status === "done" || handoff.status === "cancelled";
  if (!ended || !handoff.checkInCommentIds?.includes(commentId)) return handoff;
  return { ...handoff, status: "in_progress", displayStatus: null, group: undefined, groupReason: undefined };
}

export function reportedTasksByComment(handoffs: readonly ConversationTaskHandoff[]) {
  const byComment = new Map<string, TaskChatLinkedTask[]>();
  for (const handoff of handoffs) {
    for (const commentId of handoff.reportCommentIds ?? []) {
      const tasks = byComment.get(commentId);
      const task = taskAsReported(handoff, commentId);
      if (tasks) tasks.push(task);
      else byComment.set(commentId, [task]);
    }
  }
  return byComment;
}

export function messagedTasksByRun(handoffs: readonly ConversationTaskHandoff[]) {
  const byRun = new Map<string, TaskChatLinkedTask[]>();
  for (const handoff of handoffs) {
    const startedBy = handoff.origin === "followed" ? null : handoff.sourceRunId;
    for (const runId of new Set((handoff.sentMessages ?? []).map((message) => message.runId))) {
      if (runId === startedBy) continue;
      const tasks = byRun.get(runId);
      if (tasks) tasks.push(handoff);
      else byRun.set(runId, [handoff]);
    }
  }
  return byRun;
}

function ownsStartedTask(message: TaskChatItem | undefined, runId: string | null | undefined): message is TaskChatMessageItem {
  return message?.kind === "message" && message.author === "agent" && !message.chatMessage
    && !!runId && message.sourceRunId === runId;
}

function withStartedTask(owner: TaskChatItem | undefined, task: TaskChatLinkedTask, runId: string | null | undefined): TaskChatItem | null {
  if (owner?.kind === "turn") {
    const reply = withStartedTask(owner.finalResponse, task, runId);
    return reply?.kind === "message" ? { ...owner, finalResponse: reply } : null;
  }
  return ownsStartedTask(owner, runId) ? { ...owner, startedTasks: [...owner.startedTasks ?? [], task] } : null;
}

function attachMessagedTasks(items: TaskChatItem[], messaged: ReadonlyMap<string, TaskChatLinkedTask[]>): TaskChatItem[] {
  if (!messaged.size) return items;
  const waiting = new Map(messaged);
  const out = [...items];
  for (let index = out.length - 1; index >= 0 && waiting.size; index -= 1) {
    const item = out[index]!;
    const reply = item.kind === "turn" ? item.finalResponse : item;
    if (reply?.kind !== "message" || !ownsStartedTask(reply, reply.sourceRunId)) continue;
    const messagedTasks = waiting.get(reply.sourceRunId!);
    if (!messagedTasks) continue;
    waiting.delete(reply.sourceRunId!);
    const linked = { ...reply, messagedTasks };
    out[index] = item.kind === "turn" ? { ...item, finalResponse: linked } : linked;
  }
  return out;
}

export function linkTasksToMessages(
  items: TaskChatItem[],
  reports: ReadonlyMap<string, TaskChatLinkedTask[]>,
  sources: ReadonlyMap<string, TaskChatLinkedTask>,
  messaged: ReadonlyMap<string, TaskChatLinkedTask[]> = new Map(),
): TaskChatItem[] {
  const out: TaskChatItem[] = [];
  let changed = false;
  for (const item of items) {
    if (item.kind === "task_handoff") {
      const owner = withStartedTask(out.at(-1), { ...item.handoff, animateEntry: item.animateEntry }, item.handoff.sourceRunId);
      if (owner) {
        out[out.length - 1] = owner;
        changed = true;
        continue;
      }
    }
    if (item.kind === "message") {
      const reportedTasks = reports.get(item.id);
      const sourceTask = item.chatMessage && sources.get(item.chatMessage.sourceTaskId);
      if (reportedTasks || sourceTask) {
        out.push({ ...item, ...(reportedTasks ? { reportedTasks } : {}), ...(sourceTask ? { sourceTask } : {}) });
        changed = true;
        continue;
      }
    }
    out.push(item);
  }
  return attachMessagedTasks(changed ? out : items, messaged);
}
