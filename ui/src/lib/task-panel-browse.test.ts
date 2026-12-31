import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  classifyRelatedTaskGroup,
  groupTasksByRecency,
  readTaskPanelBrowseState,
  resetTaskPanelBrowseForTests,
  buildPanelTaskSearchIndex,
  countTasksByStatus,
  searchPanelTaskIndex,
  taskPanelVisibleStatus,
  summarizeOpenSubtasks,
  taskPanelMeterState,
  taskPanelRecency,
  writeTaskPanelBrowseState,
  type TaskPanelBrowseTask,
} from "./task-panel-browse";

function task(overrides: Partial<TaskPanelBrowseTask> & { id: string }): TaskPanelBrowseTask {
  return {
    title: `Task ${overrides.id}`,
    status: "todo",
    priority: "medium",
    parentId: null,
    assigneeAgentId: null,
    assigneeUserId: null,
    updatedAt: new Date("2026-12-18T12:00:00Z"),
    identifier: overrides.id.toUpperCase(),
    ...overrides,
  };
}

describe("task panel browse", () => {
  beforeEach(() => {
    resetTaskPanelBrowseForTests();
    vi.useRealTimers();
  });

  it("fills a meter segment only for a finished subtask", () => {
    expect(taskPanelMeterState("done")).toBe("done");
    expect(taskPanelMeterState("in_progress")).toBe("active");
    expect(taskPanelMeterState("in_review")).toBe("active");
    expect(taskPanelMeterState("blocked")).toBe("active");
    expect(taskPanelMeterState("todo")).toBe("idle");
    expect(taskPanelMeterState("backlog")).toBe("idle");
    expect(taskPanelMeterState("cancelled")).toBe("idle");
  });

  it("summarizes the subtasks that are still open, most active first", () => {
    expect(summarizeOpenSubtasks([
      { status: "todo" }, { status: "in_progress" }, { status: "done" }, { status: "in_progress" }, { status: "blocked" },
    ])).toBe("2 in progress, 1 blocked, 1 to do");
    expect(summarizeOpenSubtasks([{ status: "done" }, { status: "done" }])).toBe("All complete");
    expect(summarizeOpenSubtasks([{ status: "awaiting_input" as "todo" }])).toBe("1 awaiting input");
  });

  it("names how recently a task changed", () => {
    const now = new Date(2026, 11, 18, 15, 0, 0).getTime();
    expect(taskPanelRecency(new Date(2026, 11, 18, 14, 30, 0), now)).toBe("Last hour");
    expect(taskPanelRecency(new Date(2026, 11, 18, 9, 0, 0), now)).toBe("Earlier today");
    expect(taskPanelRecency(new Date(2026, 11, 17, 23, 0, 0), now)).toBe("Yesterday");
    expect(taskPanelRecency(new Date(2026, 11, 10, 9, 0, 0), now)).toBe("Earlier");
  });

  it("groups a newest-first list without reordering it", () => {
    const now = new Date(2026, 11, 18, 15, 0, 0).getTime();
    const groups = groupTasksByRecency([
      task({ id: "a", updatedAt: new Date(2026, 11, 18, 14, 50, 0) }),
      task({ id: "b", updatedAt: new Date(2026, 11, 18, 14, 10, 0) }),
      task({ id: "c", updatedAt: new Date(2026, 11, 17, 10, 0, 0) }),
      task({ id: "d", updatedAt: new Date(2026, 11, 1, 10, 0, 0) }),
    ], now);
    expect(groups.map((group) => [group.label, group.items.map((item) => item.id)])).toEqual([
      ["Last hour", ["a", "b"]],
      ["Yesterday", ["c"]],
      ["Earlier", ["d"]],
    ]);
  });

  it("matches every search term against the title, ID, status or assignee", () => {
    const tasks = [
      task({ id: "a", title: "Ship the billing page", status: "in_review", assigneeAgentId: "ada" }),
      task({ id: "b", title: "Billing copy", status: "todo", assigneeAgentId: "grace" }),
    ];
    const name = (item: TaskPanelBrowseTask) => (item.assigneeAgentId === "ada" ? "Ada" : "Grace");
    const index = buildPanelTaskSearchIndex(tasks, name);
    const ids = (query: string) => searchPanelTaskIndex(index, query).map((entry) => entry.task.id);
    expect(ids("billing")).toEqual(["a", "b"]);
    expect(ids("billing ada")).toEqual(["a"]);
    expect(ids("in review")).toEqual(["a"]);
    expect(ids("B")).toEqual(["a", "b"]);
    expect(searchPanelTaskIndex(index, "  ")).toBe(index);
  });

  it("counts, summarizes and searches by the status a person sees", () => {
    const watching = task({ id: "a", status: "in_progress", displayStatus: "monitoring" });
    const working = task({ id: "b", status: "in_progress", displayStatus: "in_progress" });
    const saved = task({ id: "c", status: "done", displayStatus: "in_progress" });
    expect(taskPanelVisibleStatus(watching)).toBe("monitoring");
    expect(taskPanelVisibleStatus(working)).toBe("in_progress");
    expect(taskPanelVisibleStatus(saved)).toBe("done");
    expect([...countTasksByStatus([watching, working, saved])]).toEqual([["monitoring", 1], ["in_progress", 1], ["done", 1]]);
    expect(summarizeOpenSubtasks([watching, working, saved])).toBe("1 in progress, 1 monitoring");
    const index = buildPanelTaskSearchIndex([watching, working, saved], () => "Ada");
    expect(index.map((entry) => entry.status)).toEqual(["monitoring", "in_progress", "done"]);
    expect(searchPanelTaskIndex(index, "monitoring").map((entry) => entry.task.id)).toEqual(["a"]);
    expect(searchPanelTaskIndex(index, "in progress").map((entry) => entry.task.id)).toEqual(["b"]);
  });

  it("keeps the All tasks state per company for the session", () => {
    expect(readTaskPanelBrowseState("company-a")).toEqual({ allOpen: false, query: "", statuses: [] });
    writeTaskPanelBrowseState("company-a", { allOpen: true, query: "billing", statuses: ["todo"] });
    expect(readTaskPanelBrowseState("company-a")).toEqual({ allOpen: true, query: "billing", statuses: ["todo"] });
    expect(readTaskPanelBrowseState("company-b").allOpen).toBe(false);
  });

  it("classifies related issues into Coordinator Chat status groups", () => {
    const base = {
      displayStatus: undefined,
      activeRun: null,
      activeRecoveryAction: null,
      scheduledRetry: null,
      executionPolicy: null,
      executionState: null,
      monitorNextCheckAt: null,
      executionRunId: null,
      checkoutRunId: null,
      assigneeAgentId: "ada",
      assigneeUserId: null,
      blockedBy: undefined,
      blockerAttention: {
        state: "none" as const,
        reason: null,
        unresolvedBlockerCount: 0,
        coveredBlockerCount: 0,
        stalledBlockerCount: 0,
        attentionBlockerCount: 0,
        sampleBlockerIdentifier: null,
        sampleStalledBlockerIdentifier: null,
      },
      liveDescendantCount: 0,
      runningDescendantCount: 0,
      startedAt: null,
    };
    const runningRun = {
      id: "run-1",
      status: "running",
      agentId: "ada",
      invocationSource: "assignment",
      triggerDetail: null,
      startedAt: "2026-12-28T10:00:00Z",
      finishedAt: null,
      createdAt: "2026-12-28T10:00:00Z",
    };

    expect(classifyRelatedTaskGroup({ ...base, status: "done" }, "viewer-1")).toBe("resolved");
    expect(classifyRelatedTaskGroup({ ...base, status: "cancelled" }, "viewer-1")).toBe("resolved");
    expect(classifyRelatedTaskGroup({ ...base, status: "blocked" }, "viewer-1")).toBe("waiting_on_you");
    expect(classifyRelatedTaskGroup({ ...base, status: "in_review" }, "viewer-1")).toBe("waiting_on_you");
    // blockerAttention with state "none" must not force Waiting on you.
    expect(classifyRelatedTaskGroup({ ...base, status: "todo" }, "viewer-1")).toBe("not_started");
    expect(classifyRelatedTaskGroup({ ...base, status: "backlog" }, "viewer-1")).toBe("not_started");
    // Stored in_progress without an active run, monitor, or live descendants is Idle, not Working.
    expect(classifyRelatedTaskGroup({ ...base, status: "in_progress", executionRunId: "old-run" }, "viewer-1")).toBe("idle");
    // Active run or monitoring puts it in Working.
    expect(classifyRelatedTaskGroup({ ...base, status: "in_progress", activeRun: runningRun }, "viewer-1")).toBe("working");
    expect(classifyRelatedTaskGroup({ ...base, status: "in_progress", displayStatus: "monitoring" }, "viewer-1")).toBe("working");
    // Viewer-aware human assignee classification.
    expect(classifyRelatedTaskGroup({ ...base, status: "todo", assigneeAgentId: null, assigneeUserId: "viewer-1" }, "viewer-1")).toBe("waiting_on_you");
    expect(classifyRelatedTaskGroup({ ...base, status: "todo", assigneeAgentId: null, assigneeUserId: "other-user" }, "viewer-1")).toBe("working");
    // Server-computed viewer-aware taskGroup takes precedence when present.
    expect(classifyRelatedTaskGroup({ ...base, status: "in_progress", taskGroup: "waiting_on_you" }, "viewer-1")).toBe("waiting_on_you");
    expect(classifyRelatedTaskGroup({ ...base, status: "todo", taskGroup: "working" }, "viewer-1")).toBe("working");
    // blockerAttention with state "needs_attention" puts an idle task in Waiting on you.
    expect(
      classifyRelatedTaskGroup(
        { ...base, status: "in_progress", blockerAttention: { ...base.blockerAttention, state: "needs_attention" } },
        "viewer-1",
      ),
    ).toBe("waiting_on_you");
  });
});
