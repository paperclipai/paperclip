import { expect, it } from "vitest";
import type { ChatRun } from "../chat-flow.js";
import { splitTaskReports } from "./runtime-task-reports.js";
const scope = { leadId: "ceo", sourceId: "chat", taskId: "website" };
const worker = (id: string, issueId = "website", status = "succeeded") => ({ id, companyId: "company", agentId: "morgan", status, contextSnapshot: { issueId } }) as ChatRun;
const answer = { id: "answer", companyId: "company", agentId: "ceo", status: "succeeded", contextSnapshot: { issueId: "chat", wakeReason: "issue_commented" } } as ChatRun;
const report = (id: string, extra: Record<string, unknown> = {}, status = "succeeded") => ({ id, companyId: "company", agentId: "ceo", status, contextSnapshot: { issueId: "chat",
  wakeReason: "chat_task_completed", wakeSource: "automation", chatCompletionDeliveryIds: [`delivery-${id}`], chatCompletionUpdates: [{ id: "website", status: "done" }], ...extra } }) as ChatRun;
const ids = (runs: ChatRun[]) => splitTaskReports(runs, scope).work.map(run => run.id);

it("sets the product's report of the finished task aside and keeps every other run", () => {
  const split = splitTaskReports([worker("one"), answer, report("told")], scope);
  expect(split.work.map(run => run.id)).toEqual(["one", "answer"]); expect(split.reports.map(run => run.id)).toEqual(["told"]);
});
it("sets aside a report that is still being prepared and carries only its delivery id", () =>
  expect(ids([worker("one"), report("told", { chatCompletionUpdates: undefined }, "queued")])).toEqual(["one"]));
it("allows one report for each worker turn that could have finished the task, and no more", () => {
  expect(ids([worker("one"), worker("two"), report("a"), report("b")])).toEqual(["one", "two"]);
  expect(ids([worker("one"), report("a"), report("b")])).toEqual(["one", "b"]);
});
it.each([
  ["repeats a delivery", report("again", { chatCompletionDeliveryIds: ["delivery-told"] })],
  ["names another task", report("again", { chatCompletionUpdates: [{ id: "other" }] })],
  ["carries no delivery id", report("again", { chatCompletionDeliveryIds: [] })],
  ["finished without naming what it reported", report("again", { chatCompletionUpdates: undefined })],
  ["was woken by something else", report("again", { wakeReason: "issue_commented" })],
  ["ran on another chat", report("again", { issueId: "elsewhere" })],
  ["belongs to the worker", { ...report("again"), agentId: "morgan" } as ChatRun],
])("keeps a lead turn that %s as work", (_label, extra) =>
  expect(ids([worker("one"), worker("two"), worker("other-work", "other"), report("told"), extra])).toContain("again"));
it("never sets aside a duplicate worker continuation", () => expect(ids([worker("one"), worker("two"), worker("three"), report("told")])).toEqual(["one", "two", "three"]));
it("keeps everything when the chat is unknown", () => expect(splitTaskReports([worker("one"), report("told")], { ...scope, sourceId: undefined }).work).toHaveLength(2));
