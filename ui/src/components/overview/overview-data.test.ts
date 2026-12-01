import { describe, expect, it } from "vitest";
import type { CompactIssue } from "@paperclipai/shared";
import {
  costComparison,
  countComparison,
  filteredSpendCents,
  formatDuration,
  median,
  overviewBounds,
  sortDoneRows,
  summarizeDone,
  toDoneTasks,
} from "./overview-data";

const NOW = new Date("2026-12-01T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function issue(partial: Partial<CompactIssue> & { id: string }): CompactIssue {
  return {
    title: `Task ${partial.id}`,
    status: "done",
    scope: "board",
    identifier: partial.id.toUpperCase(),
    assigneeAgentId: null,
    projectId: null,
    reviewPolicy: null,
    startedAt: null,
    completedAt: null,
    createdAt: new Date(NOW.getTime() - 30 * DAY),
    updatedAt: NOW,
    ...partial,
  } as CompactIssue;
}

function ago(ms: number) {
  return new Date(NOW.getTime() - ms);
}

describe("overviewBounds", () => {
  it("uses rolling windows for 7 and 30 days", () => {
    const week = overviewBounds("7d", NOW);
    expect(week.start.getTime()).toBe(NOW.getTime() - 7 * DAY);
    expect(week.previousStart.getTime()).toBe(NOW.getTime() - 14 * DAY);
    expect(overviewBounds("30d", NOW).previousStart.getTime()).toBe(NOW.getTime() - 60 * DAY);
  });

  it("starts today at local midnight and compares with yesterday", () => {
    const today = overviewBounds("today", NOW);
    expect(today.start.getHours()).toBe(0);
    expect(today.start.getTime() - today.previousStart.getTime()).toBeGreaterThanOrEqual(23 * HOUR);
  });
});

describe("toDoneTasks", () => {
  it("leaves out conversations and unfinished tasks, newest first", () => {
    const tasks = toDoneTasks([
      issue({ id: "a", completedAt: ago(2 * HOUR) }),
      issue({ id: "chat", scope: "chat", completedAt: ago(HOUR) }),
      issue({ id: "open", status: "in_progress" }),
      issue({ id: "b", completedAt: ago(HOUR), startedAt: ago(3 * HOUR) }),
    ]);
    expect(tasks.map((task) => task.id)).toEqual(["b", "a"]);
    expect(tasks[0]!.durationMs).toBe(2 * HOUR);
    expect(tasks[1]!.durationMs).toBeNull();
  });
});

describe("summarizeDone", () => {
  const tasks = toDoneTasks([
    issue({ id: "a", completedAt: ago(DAY), startedAt: ago(DAY + 30 * 60_000), assigneeAgentId: "agent-1", reviewPolicy: "anyone" }),
    issue({ id: "b", completedAt: ago(2 * DAY), startedAt: ago(2 * DAY + 90 * 60_000), assigneeAgentId: "agent-2" }),
    issue({ id: "c", completedAt: ago(3 * DAY), startedAt: ago(3 * DAY + 10 * 60_000), assigneeAgentId: "agent-1" }),
    issue({ id: "old", completedAt: ago(9 * DAY), assigneeAgentId: "agent-1" }),
    issue({ id: "older", completedAt: ago(20 * DAY) }),
  ]);
  const bounds = overviewBounds("7d", NOW);

  it("counts the range, the window before it, review, median and longest", () => {
    const summary = summarizeDone(tasks, bounds);
    expect(summary.current.map((task) => task.id)).toEqual(["a", "b", "c"]);
    expect(summary.previousCount).toBe(1);
    expect(summary.reviewedCount).toBe(1);
    expect(summary.medianDurationMs).toBe(30 * 60_000);
    expect(summary.longest?.id).toBe("b");
  });

  it("applies the agent filter to both windows", () => {
    const summary = summarizeDone(tasks, bounds, { agentIds: ["agent-1"], projectIds: [] });
    expect(summary.current.map((task) => task.id)).toEqual(["a", "c"]);
    expect(summary.previousCount).toBe(1);
  });
});

describe("formatting", () => {
  it("formats durations compactly", () => {
    expect(formatDuration(null)).toBe("–");
    expect(formatDuration(20_000)).toBe("<1m");
    expect(formatDuration(41 * 60_000)).toBe("41m");
    expect(formatDuration(72 * 60_000)).toBe("1h 12m");
    expect(formatDuration(51 * HOUR)).toBe("2d 3h");
  });

  it("words comparisons plainly", () => {
    expect(countComparison(14, 9, "7d")).toBe("5 more than the 7 days before");
    expect(countComparison(2, 3, "today")).toBe("1 fewer than yesterday");
    expect(countComparison(4, 4, "30d")).toBe("Same as the 30 days before");
    expect(costComparison(1500, 2333, "7d")).toBe("$8.33 less than the 7 days before");
  });

  it("takes the middle value as the median", () => {
    expect(median([])).toBeNull();
    expect(median([3, 1, 2])).toBe(2);
    expect(median([1, 2, 3, 4])).toBe(3);
  });
});

describe("filteredSpendCents", () => {
  const byAgent = [{ agentId: "agent-1", costCents: 500 }, { agentId: "agent-2", costCents: 200 }];
  const byProject = [{ projectId: "p-1", costCents: 300 }];

  it("sums spend for the chosen agents or projects", () => {
    expect(filteredSpendCents({ agentIds: ["agent-1"], projectIds: [] }, byAgent, byProject)).toBe(500);
    expect(filteredSpendCents({ agentIds: [], projectIds: ["p-1"] }, byAgent, byProject)).toBe(300);
  });

  it("cannot split by agent and project together", () => {
    expect(filteredSpendCents({ agentIds: ["agent-1"], projectIds: ["p-1"] }, byAgent, byProject)).toBeNull();
  });
});

describe("sortDoneRows", () => {
  const rows = toDoneTasks([
    issue({ id: "a", completedAt: ago(HOUR), startedAt: ago(2 * HOUR) }),
    issue({ id: "b", completedAt: ago(2 * HOUR), startedAt: ago(6 * HOUR) }),
  ]);
  it("sorts by time and by cost, highest first", () => {
    expect(sortDoneRows(rows, "time", new Map()).map((row) => row.id)).toEqual(["b", "a"]);
    expect(sortDoneRows(rows, "cost", new Map([["a", 900], ["b", 100]])).map((row) => row.id)).toEqual(["a", "b"]);
    expect(sortDoneRows(rows, "recent", new Map()).map((row) => row.id)).toEqual(["a", "b"]);
  });
});
