import { expect, test } from "vitest";
import type { HeartbeatRun, Issue, IssueThreadInteraction } from "@paperclipai/shared";
import {
  nativeConversationCandidateRunIds,
  nativeConversationContinuationStarted,
  nativeConversationIsWaiting,
} from "./task-conversation-continuation";

const answeredAt = new Date("2026-01-01T00:05:00Z");
const card = { id: "card", status: "answered", resolvedAt: answeredAt } as IssueThreadInteraction;
const source = { id: "source", status: "in_progress", assigneeAgentId: "member" } as Issue;
const old = {
  id: "old", issueId: source.id, agentId: source.assigneeAgentId,
  processStartedAt: new Date("2026-01-01T00:04:00Z"),
} as HeartbeatRun;

test("a queued input on an older process is not a continuation start", () => {
  expect(nativeConversationContinuationStarted(old, source, card, old.id)).toBe(false);
  expect(nativeConversationContinuationStarted({
    ...old, processStartedAt: answeredAt, contextSnapshot: { interactionId: card.id, interactionStatus: "answered" },
  }, source, card, null)).toBe(true);
});

test("a queued delivery receipt does not hide a later native continuation", () => {
  const run = { ...old, id: "later", processStartedAt: answeredAt,
    contextSnapshot: { interactionId: card.id, interactionStatus: "answered" } };
  const summaries = [{ runId: run.id, agentId: run.agentId, createdAt: answeredAt.toISOString() }];
  const ids = nativeConversationCandidateRunIds(summaries, source.assigneeAgentId, answeredAt.getTime(), old.id);
  expect(ids).toEqual([old.id, run.id]);
  expect(ids.map(id => nativeConversationContinuationStarted(id === old.id ? old : run, source, card, old.id)))
    .toEqual([false, true]);
});

test("a run assigned to the previous member does not attest for the current member", () => {
  expect(nativeConversationContinuationStarted({
    ...old, processStartedAt: answeredAt,
  }, { ...source, assigneeAgentId: "new-member" }, card, old.id)).toBe(false);
});

test("a named dependency or a future monitor is a recorded wait", () => {
  expect(nativeConversationIsWaiting(source, answeredAt.getTime())).toBe(false);
  expect(nativeConversationIsWaiting({ ...source, status: "blocked",
    unblockDescriptor: { action: "Return the final edits", owner: { agentId: "editor" } },
  }, answeredAt.getTime())).toBe(true);
  expect(nativeConversationIsWaiting({ ...source, monitorNextCheckAt: new Date("2026-01-01T01:00:00Z") },
    answeredAt.getTime())).toBe(true);
});
