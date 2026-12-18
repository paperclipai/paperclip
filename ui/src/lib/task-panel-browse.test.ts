import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  carryTasksTabTo,
  groupTasksByRecency,
  isTasksTabCarriedTo,
  readTaskPanelBrowseState,
  resetTaskPanelBrowseForTests,
  searchPanelTasks,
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
    expect(searchPanelTasks(tasks, "billing", name).map((item) => item.id)).toEqual(["a", "b"]);
    expect(searchPanelTasks(tasks, "billing ada", name).map((item) => item.id)).toEqual(["a"]);
    expect(searchPanelTasks(tasks, "in review", name).map((item) => item.id)).toEqual(["a"]);
    expect(searchPanelTasks(tasks, "B", name).map((item) => item.id)).toEqual(["a", "b"]);
    expect(searchPanelTasks(tasks, "  ", name)).toHaveLength(2);
  });

  it("keeps the All tasks state per company for the session", () => {
    expect(readTaskPanelBrowseState("company-a")).toEqual({ allOpen: false, query: "", statuses: [] });
    writeTaskPanelBrowseState("company-a", { allOpen: true, query: "billing", statuses: ["todo"] });
    expect(readTaskPanelBrowseState("company-a")).toEqual({ allOpen: true, query: "billing", statuses: ["todo"] });
    expect(readTaskPanelBrowseState("company-b").allOpen).toBe(false);
  });

  it("carries the Tasks tab only to the task that was opened, and only briefly", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
    const destination = { id: "uuid-2", identifier: "ACM-2" };
    expect(isTasksTabCarriedTo(destination)).toBe(false);
    carryTasksTabTo("ACM-2");
    expect(isTasksTabCarriedTo(destination)).toBe(true);
    expect(isTasksTabCarriedTo({ id: "uuid-3", identifier: "ACM-3" })).toBe(false);
    vi.setSystemTime(new Date("2026-12-18T12:00:11Z"));
    expect(isTasksTabCarriedTo(destination)).toBe(false);
  });
});
