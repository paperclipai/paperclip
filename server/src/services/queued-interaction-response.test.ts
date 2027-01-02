import { describe, expect, it } from "vitest";
import type { IssueComment } from "@paperclipai/shared";
import {
  QUEUED_INTERACTION_DISCARD_REASON,
  discardableQueuedInteractionUserId,
  isVerifiedDependencyInteractionResponse,
  queuedInteractionEntry,
  type QueuedInteractionResponse,
} from "./queued-interaction-response.js";
import { QUEUED_MESSAGE_DISCARD_REASON } from "../modules/wake-queue/index.js";

function makeResponse(overrides: {
  kind: string;
  status: string;
  resolvedByUserId?: string | null;
  resolvedByAgentId?: string | null;
  toolActionOutcome?: boolean;
}): QueuedInteractionResponse {
  const comment: IssueComment = {
    id: "interaction-1",
    companyId: "company-1",
    issueId: "issue-1",
    authorType: overrides.resolvedByUserId ? "user" : "agent",
    authorUserId: overrides.resolvedByUserId ?? null,
    authorAgentId: overrides.resolvedByAgentId ?? null,
    body: "Answered: Confirm staging configuration sync",
    presentation: null,
    metadata: null,
    createdAt: new Date("2026-12-28T19:57:09.000Z"),
    updatedAt: new Date("2026-12-28T19:57:09.000Z"),
  };
  return {
    comment,
    source: {
      kind: "interaction",
      interactionId: "interaction-1",
      interactionKind: overrides.kind,
      requiresFreshSession: false,
      summary: "Answered: Confirm staging configuration sync",
    },
    toolActionOutcome: overrides.toolActionOutcome ?? false,
    discardableByUserId: discardableQueuedInteractionUserId({
      kind: overrides.kind,
      status: overrides.status,
      resolvedByUserId: overrides.resolvedByUserId,
      resolvedByAgentId: overrides.resolvedByAgentId,
    }),
  };
}

describe("discardableQueuedInteractionUserId & queuedInteractionEntry", () => {
  it.each([
    { kind: "ask_user_questions", status: "answered" },
    { kind: "request_confirmation", status: "accepted" },
    { kind: "request_confirmation", status: "rejected" },
    { kind: "request_checkbox_confirmation", status: "accepted" },
    { kind: "connection_intent", status: "accepted" },
    { kind: "connection_intent", status: "rejected" },
  ])("allows the resolving user to discard a queued $kind ($status) response", ({ kind, status }) => {
    const response = makeResponse({ kind, status, resolvedByUserId: "user-1" });

    expect(response.discardableByUserId).toBe("user-1");
    expect(queuedInteractionEntry(response, { actorType: "user", actorId: "user-1" })).toMatchObject({
      canEdit: false,
      canDiscard: true,
    });
    expect(queuedInteractionEntry(response, { actorType: "user", actorId: "other-user" })).toMatchObject({
      canEdit: false,
      canDiscard: false,
    });
    expect(queuedInteractionEntry(response, { actorType: "agent", actorId: "agent-1" })).toMatchObject({
      canEdit: false,
      canDiscard: false,
    });
  });

  it("does not allow discarding an agent-resolved interaction response", () => {
    const response = makeResponse({
      kind: "ask_user_questions",
      status: "answered",
      resolvedByUserId: "user-1",
      resolvedByAgentId: "agent-1",
    });

    expect(response.discardableByUserId).toBeNull();
    expect(queuedInteractionEntry(response, { actorType: "user", actorId: "user-1" })).toMatchObject({
      canEdit: false,
      canDiscard: false,
    });
  });

  it("hides tool action confirmation outcomes from the queue", () => {
    const response = makeResponse({
      kind: "request_confirmation",
      status: "accepted",
      resolvedByUserId: "user-1",
      toolActionOutcome: true,
    });

    expect(queuedInteractionEntry(response, { actorType: "user", actorId: "user-1" })).toBeNull();
  });

  it("keeps the interaction discard reason aligned with wake-queue", () => {
    expect(QUEUED_INTERACTION_DISCARD_REASON).toBe(QUEUED_MESSAGE_DISCARD_REASON);
  });
});

describe("isVerifiedDependencyInteractionResponse", () => {
  const interactionId = "123e4567-e89b-12d3-a456-426614174000";
  const context = {
    interactionId,
    interactionKind: "request_confirmation",
    interactionStatus: "accepted",
    wakeReason: "issue_commented",
  };
  const row: {
    status: string;
    kind: string;
    resolvedByUserId: string | null;
    resolvedAt: Date | null;
  } = {
    status: "accepted",
    kind: "request_confirmation",
    resolvedByUserId: "user-1",
    resolvedAt: new Date("2026-12-30T10:00:00.000Z"),
  };
  const fakeDb = (result: typeof row | null) => ({
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (result ? [result] : []),
        }),
      }),
    }),
  }) as unknown as Parameters<typeof isVerifiedDependencyInteractionResponse>[0];
  const input = { companyId: "company-1", issueId: "issue-1", agentId: "agent-1" };

  it("verifies a human-accepted confirmation whose run context has no mutation marker", async () => {
    await expect(isVerifiedDependencyInteractionResponse(fakeDb(row), { ...input, context })).resolves.toBe(true);
  });

  it("rejects an external chat continuation", async () => {
    await expect(isVerifiedDependencyInteractionResponse(fakeDb(row), {
      ...input,
      context: { ...context, mutation: "interaction", externalChatContinuation: true },
    })).resolves.toBe(false);
  });

  it.each([
    { ...row, resolvedByUserId: null },
    { ...row, resolvedAt: null },
    { ...row, status: "rejected" },
    { ...row, kind: "ask_user_questions" },
    null,
  ])("rejects a stored interaction that does not prove a human answer: %j", async (result) => {
    await expect(isVerifiedDependencyInteractionResponse(fakeDb(result), { ...input, context })).resolves.toBe(false);
  });
});
