import type { ConversationTaskHandoff } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";
import { resolveTaskStatusPresentation, type TaskStatusPresentationInput } from "@/lib/task-status-presentation";
import { linkTasksToMessages, reportedTasksByComment } from "./link-tasks-to-messages";
import type { TaskChatItem, TaskChatMessageItem } from "./task-chat-model";

const NONE = new Map();

function handoff(id: string, extra: Partial<ConversationTaskHandoff> = {}): ConversationTaskHandoff {
  return { id: `chat_handoff:${id}`, issueId: id, identifier: id, title: `Task ${id}`, status: "todo",
    createdAt: "2026-01-01T00:00:00.000Z", sourceRunId: "run-1", suggestionInteractionId: null, ...extra };
}

function card(id: string, extra?: Partial<ConversationTaskHandoff>): TaskChatItem {
  return { id: `chat_handoff:${id}`, kind: "task_handoff", handoff: handoff(id, extra) };
}

function reply(id: string, extra: Partial<TaskChatMessageItem> = {}): TaskChatMessageItem {
  return { id, kind: "message", author: "agent", text: "On it.", sourceRunId: "run-1", ...extra } as TaskChatMessageItem;
}

describe("linkTasksToMessages", () => {
  it("hangs the tasks a reply started under that reply, in order", () => {
    const [message, ...rest] = linkTasksToMessages([reply("a"), card("one"), card("two")], NONE, NONE);
    expect(rest).toEqual([]);
    expect((message as TaskChatMessageItem).startedTasks?.map((task) => task.issueId)).toEqual(["one", "two"]);
  });

  it("keeps a task on its own when the reply above it did not start it", () => {
    const items = [reply("a"), card("other-run", { sourceRunId: "run-2" }), card("unknown", { sourceRunId: null })];
    expect(linkTasksToMessages(items, NONE, NONE)).toBe(items);
    const person = [reply("b", { author: "human" }), card("one")];
    expect(linkTasksToMessages(person, NONE, NONE)).toBe(person);
  });

  it("hangs a task under the final reply inside a finished turn", () => {
    const turn: TaskChatItem = { id: "t", kind: "turn", items: [], settled: true, finalResponse: reply("a"), summary: { toolCount: 0, added: 0, removed: 0 } };
    const [linked, ...rest] = linkTasksToMessages([turn, card("one"), card("two")], NONE, NONE);
    expect(rest).toEqual([]);
    expect(linked?.kind === "turn" && linked.finalResponse?.startedTasks?.map((task) => task.issueId)).toEqual(["one", "two"]);
  });

  it("marks every reply that reported a task, not only the latest one", () => {
    const reports = reportedTasksByComment([handoff("one", { reportCommentIds: ["a", "b"] }), handoff("two", { reportCommentIds: ["b"] })]);
    const linked = linkTasksToMessages([reply("a"), reply("b"), reply("c")], reports, NONE) as TaskChatMessageItem[];
    expect(linked.map((item) => item.reportedTasks?.map((task) => task.issueId))).toEqual([["one"], ["one", "two"], undefined]);
  });

  it("keeps an ended task in progress on the message that said it was still running", () => {
    const statusOn = (status: ConversationTaskHandoff["status"]) => {
      const loaded = { ...handoff("one", { status, group: "resolved", reportCommentIds: ["a", "b"], checkInCommentIds: ["a"] }), displayStatus: status };
      const reports = reportedTasksByComment([loaded]);
      return ["a", "b"].map((id) => resolveTaskStatusPresentation(reports.get(id)![0] as TaskStatusPresentationInput).glyphStatus);
    };
    expect(statusOn("done")).toEqual(["in_progress", "done"]);
    expect(statusOn("cancelled")).toEqual(["in_progress", "cancelled"]);
    expect(statusOn("blocked")).toEqual(["blocked", "blocked"]);
  });

  it("names the task that sent a message from elsewhere", () => {
    const chatMessage = { sourceTaskId: "digest", sourceTaskIdentifier: "PAP-1", sourceRunId: "run-9", contentHash: "x" };
    const sources = new Map([["digest", { id: "digest", issueId: "digest", identifier: "PAP-1", title: "Weekly digest" }]]);
    const [message] = linkTasksToMessages([reply("a", { chatMessage })], NONE, sources) as TaskChatMessageItem[];
    expect(message?.sourceTask?.title).toBe("Weekly digest");
  });
});
