import { describe, expect, it } from "vitest";
import { currentWeekStart, matchesRunFilter, numberTaskRuns, runTaskId, runTaskTitle, summarizeWeekRuns } from "./run-log-data";

describe("run log filters", () => {
  it("includes queued work and scheduled retries in Running", () => {
    expect(matchesRunFilter("running", "Running")).toBe(true);
    expect(matchesRunFilter("queued", "Running")).toBe(true);
    expect(matchesRunFilter("scheduled_retry", "Running")).toBe(true);
    expect(matchesRunFilter("timed_out", "Running")).toBe(false);
  });

  it("distinguishes failures, completed work, and cancellations", () => {
    expect(matchesRunFilter("failed", "Failed")).toBe(true);
    expect(matchesRunFilter("timed_out", "Failed")).toBe(true);
    expect(matchesRunFilter("interrupted", "Failed")).toBe(true);
    expect(matchesRunFilter("succeeded", "Done")).toBe(true);
    expect(matchesRunFilter("cancelled", "Done")).toBe(false);
    expect(matchesRunFilter("cancelled", "All")).toBe(true);
  });
});

describe("weekly run summary", () => {
  it("starts at local midnight on Monday, including when today is Sunday", () => {
    expect(currentWeekStart(new Date(2026, 11, 6, 16))).toEqual(new Date(2026, 10, 30));
  });

  it("includes the boundary and marks a saturated window as a lower bound", () => {
    const start = new Date(2026, 10, 30);
    const current = { createdAt: start };
    const previous = { createdAt: new Date(start.getTime() - 1) };
    expect(summarizeWeekRuns([current, previous], start, 2)).toEqual({ count: 1, isLowerBound: false });
    expect(summarizeWeekRuns([current, current], start, 2)).toEqual({ count: 2, isLowerBound: true });
  });
});

describe("run task reference", () => {
  it("uses the explicit task, falls back to legacy context, and respects redaction", () => {
    const run = { issueId: null, contextSnapshot: { taskId: "older-task" } };
    expect(runTaskId(run)).toBe("older-task");
    expect(runTaskId({ ...run, issueId: "current-task" })).toBe("current-task");
    expect(runTaskId({ ...run, redacted: true })).toBeUndefined();
  });
});

describe("run titles", () => {
  it("uses the task title or identifier, then falls back to the agent and run kind", () => {
    const uuid = "ff57da93-f015-437a-9eb1-361f5fe93e24";
    const run = { invocationSource: "timer" as const, contextSnapshot: { taskKey: uuid } };
    expect(runTaskTitle(run, { title: "Fix permissions", identifier: "VET-123", scope: "board" }, "Engineer")).toBe("Fix permissions");
    expect(runTaskTitle(run, { title: uuid, identifier: "VET-123", scope: "board" }, "Engineer")).toBe("VET-123");
    expect(runTaskTitle(run, undefined, "Engineer")).toBe("Engineer · heartbeat");
    expect(runTaskTitle(run, { title: "", identifier: null, scope: "chat" }, "Engineer")).toBe("Engineer · chat run");
    expect(runTaskTitle({ ...run, redacted: true }, undefined, "Engineer")).toBe("Private task");
  });
});

describe("run numbers", () => {
  it("numbers all loaded runs per task in start order, including retries and queued runs", () => {
    const createdAt = new Date("2026-12-01T09:00:00Z");
    const later = new Date("2026-12-01T10:00:00Z");
    const queuedAt = new Date("2026-12-01T11:00:00Z");
    const runs = [
      { id: "retry", issueId: "a", startedAt: later, createdAt, contextSnapshot: null },
      { id: "another", issueId: "b", startedAt: createdAt, createdAt, contextSnapshot: null },
      { id: "first", issueId: "a", startedAt: createdAt, createdAt: later, contextSnapshot: null },
      { id: "queued", issueId: null, startedAt: null, createdAt: queuedAt, contextSnapshot: { taskId: "a" } },
      { id: "standalone", issueId: null, startedAt: later, createdAt, contextSnapshot: null },
    ];
    expect(numberTaskRuns(runs)).toEqual(new Map([["first", 1], ["another", 1], ["retry", 2], ["queued", 3]]));
  });
});
