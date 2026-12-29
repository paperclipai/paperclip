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

export function linkTasksToMessages(
  items: TaskChatItem[],
  reports: ReadonlyMap<string, TaskChatLinkedTask[]>,
  sources: ReadonlyMap<string, TaskChatLinkedTask>,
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
  return changed ? out : items;
}
