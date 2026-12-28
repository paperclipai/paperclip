import type { ConversationTaskHandoff } from "@paperclipai/shared";
import type { TaskChatItem, TaskChatLinkedTask, TaskChatMessageItem } from "./task-chat-model";

export function reportedTasksByComment(handoffs: readonly ConversationTaskHandoff[]) {
  const byComment = new Map<string, TaskChatLinkedTask[]>();
  for (const handoff of handoffs) {
    for (const commentId of handoff.reportCommentIds ?? []) {
      byComment.set(commentId, [...byComment.get(commentId) ?? [], handoff]);
    }
  }
  return byComment;
}

function ownsStartedTask(message: TaskChatItem | undefined, runId: string | null | undefined): message is TaskChatMessageItem {
  return message?.kind === "message" && message.author === "agent" && !message.chatMessage
    && !!runId && message.sourceRunId === runId;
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
      const previous = out.at(-1);
      if (ownsStartedTask(previous, item.handoff.sourceRunId)) {
        const task = { ...item.handoff, animateEntry: item.animateEntry };
        out[out.length - 1] = { ...previous, startedTasks: [...previous.startedTasks ?? [], task] };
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
