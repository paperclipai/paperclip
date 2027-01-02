import { describe, expect, it } from "vitest";
import {
  classifyTaskWatchdogSubtree,
  parseReviewedStopHistory,
  type TaskWatchdogClassifierIssue,
} from "../services/task-watchdogs.ts";

const companyId = "company-1";
const sourceId = "source-1";
const childId = "child-1";

function issue(overrides: Partial<TaskWatchdogClassifierIssue> = {}): TaskWatchdogClassifierIssue {
  return {
    id: sourceId,
    companyId,
    identifier: "PAP-1",
    title: "Source",
    status: "todo",
    parentId: null,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    originKind: "manual",
    updatedAt: new Date("2026-06-17T20:00:00.000Z"),
    ...overrides,
  };
}

function classify(overrides: Partial<Parameters<typeof classifyTaskWatchdogSubtree>[0]> = {}) {
  return classifyTaskWatchdogSubtree({
    watchdog: { companyId, issueId: sourceId, lastReviewedFingerprint: null },
    issues: [issue()],
    ...overrides,
  });
}

const blockedSource = () => issue({ status: "blocked" });
const openChild = (status = "in_progress") =>
  issue({ id: childId, identifier: "PAP-2", title: "Child", parentId: sourceId, status });

function stopped(issues: TaskWatchdogClassifierIssue[]) {
  const result = classify({ issues });
  if (result.state !== "stopped") throw new Error(`expected a stopped fixture, got ${result.state}`);
  return result;
}

function entry(result: ReturnType<typeof stopped>, reviewedAt: string) {
  return { fingerprint: result.stopFingerprint, snapshot: result.stopSnapshot, reviewedAt };
}

describe("task watchdog reviewed stop history", () => {
  it("does not trigger again when the subtree returns to a stop reviewed earlier (A -> B -> A)", () => {
    const a = stopped([blockedSource()]);
    const b = stopped([blockedSource(), openChild()]);
    expect(b.stopFingerprint).not.toBe(a.stopFingerprint);

    const backToA = classify({
      watchdog: {
        companyId,
        issueId: sourceId,
        lastReviewedFingerprint: b.stopFingerprint,
        lastReviewedStopHistory: [entry(a, "2026-06-18T17:00:00.000Z"), entry(b, "2026-06-18T18:00:00.000Z")],
      },
      issues: [blockedSource()],
    });

    expect(backToA).toMatchObject({ state: "already_reviewed", stopFingerprint: a.stopFingerprint });
  });

  it("still triggers a stop that no earlier review covers", () => {
    const a = stopped([blockedSource()]);
    const result = classify({
      watchdog: {
        companyId,
        issueId: sourceId,
        lastReviewedFingerprint: a.stopFingerprint,
        lastReviewedStopHistory: [entry(a, "2026-06-18T17:00:00.000Z")],
      },
      issues: [blockedSource(), openChild()],
    });

    expect(result.state).toBe("stopped");
  });

  it("treats a shrink of any remembered snapshot as reviewed", () => {
    const larger = stopped([blockedSource(), openChild()]);
    const other = stopped([issue({ status: "in_review" })]);
    const result = classify({
      watchdog: {
        companyId,
        issueId: sourceId,
        lastReviewedFingerprint: other.stopFingerprint,
        lastReviewedStopHistory: [entry(larger, "2026-06-18T17:00:00.000Z"), entry(other, "2026-06-18T18:00:00.000Z")],
      },
      issues: [blockedSource(), openChild("done")],
    });

    expect(result.state).toBe("already_reviewed");
  });

  it("reads a single version-2 snapshot as a one-entry history", () => {
    const a = stopped([blockedSource()]);

    expect(parseReviewedStopHistory(a.stopSnapshot)).toEqual([
      { fingerprint: a.stopFingerprint, snapshot: a.stopSnapshot, reviewedAt: "" },
    ]);
    expect(parseReviewedStopHistory({ version: 3, entries: [entry(a, "2026-06-18T17:00:00.000Z"), { fingerprint: "other" }] }))
      .toEqual([entry(a, "2026-06-18T17:00:00.000Z")]);
    expect(parseReviewedStopHistory(null)).toEqual([]);
  });
});
