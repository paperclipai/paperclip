import { expect, it } from "vitest";
import { deriveTaskGroup, isTaskRunning, type TaskGroupFacts } from "./chat-coordination.js";

const facts = (extra: Partial<TaskGroupFacts> = {}): TaskGroupFacts => ({
  status: "in_progress", request: null, run: null, stopped: false, retrying: false, nextCheckAt: null,
  agentReview: false, openBlockers: [], assignee: "agent", everRan: true, ...extra,
});
const running = (parent: Partial<TaskGroupFacts>, ...subtasks: Partial<TaskGroupFacts>[]) => {
  const { group, reason } = deriveTaskGroup(facts(parent), subtasks.map((subtask) => deriveTaskGroup(facts(subtask))));
  return [reason, isTaskRunning({ group, groupReason: reason })];
};

it("shows a task as running only while it or a subtask has a run", () => {
  expect(running({ run: "running" })).toEqual(["Running", true]);
  expect(running({}, { run: "queued" })).toEqual(["A subtask is running", true]);
  expect(running({}, { nextCheckAt: "2020-01-01T00:00:00.000Z" })).toEqual(["Waits for a subtask", false]);
  expect(running({}, { assignee: "other_person" })).toEqual(["Waits for a subtask", false]);
  expect(running({ retrying: true })).toEqual(["Retrying", false]);
});
