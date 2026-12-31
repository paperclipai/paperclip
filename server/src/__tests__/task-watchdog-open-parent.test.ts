import { expect, it } from "vitest";
import { classifyTaskWatchdogSubtree, type TaskWatchdogClassifierIssue } from "../services/task-watchdogs.js";

const parent: TaskWatchdogClassifierIssue = {
  id: "parent", companyId: "company", identifier: null, title: "Review",
  status: "in_review", originKind: "manual", parentId: null,
  assigneeAgentId: null, assigneeUserId: "reviewer", updatedAt: new Date(0),
};
const input = {
  watchdog: { issueId: parent.id, companyId: parent.companyId, lastReviewedFingerprint: null },
  issues: [
    parent,
    { ...parent, id: "evidence", parentId: parent.id, status: "done" },
    { ...parent, id: "obsolete", parentId: parent.id, status: "cancelled" },
  ],
};

it("reports a waiting parent after its last child finishes and deduplicates unchanged waits", () => {
  const args = { ...input, pendingInteractions: [
    { id: "question", issueId: parent.id, companyId: parent.companyId, status: "pending" },
  ] };
  const result = classifyTaskWatchdogSubtree(args);
  expect(result).toMatchObject({ state: "stopped", stoppedLeaves: [
    { issueId: parent.id, assigneeUserId: "reviewer", pendingInteractionIds: ["question"] },
  ] });
  if (result.state !== "stopped") throw new Error("Expected stopped subtree");
  const watchdog = { ...args.watchdog, lastReviewedFingerprint: result.stopFingerprint };
  expect(classifyTaskWatchdogSubtree({ ...args, watchdog }).state).toBe("already_reviewed");
  expect(classifyTaskWatchdogSubtree({ ...input, watchdog }).state).toBe("stopped");
});

it("still reports the unfinished child when siblings are terminal", () => {
  const child = { ...parent, id: "test", parentId: parent.id, status: "blocked" };
  expect(classifyTaskWatchdogSubtree({ ...input, issues: [...input.issues, child] }))
    .toMatchObject({ state: "stopped", stoppedLeaves: [{ issueId: child.id }] });
});
