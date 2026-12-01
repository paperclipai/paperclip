import { describe, expect, it } from "vitest";
import { currentWeekStart, matchesRunFilter, runTaskId, summarizeWeekRuns } from "./run-log-data";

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
