import { describe, expect, it, vi } from "vitest";
import { createFreshIssueRunAdmission, type FreshIssueRunStore } from "./fresh-issue-run.js";

describe("createFreshIssueRunAdmission", () => {
  it("keeps new input when a completed turn already received part of a deferred wake", async () => {
    const insertQueuedRun = vi.fn<FreshIssueRunStore<{ id: string }>["insertQueuedRun"]>().mockResolvedValue({ id: "run" });
    const admit = createFreshIssueRunAdmission({
      saveReceipt: async () => ({ id: "new" }),
      readCommentCandidates: async () => ({
        handoffAgentId: null, steeredCommentIds: new Set(["sent", "explicit"]),
        candidates: [{ id: "deferred", reason: "issue_commented", idempotencyKey: null,
          payload: { _paperclipWakeContext: { wakeCommentIds: ["sent", "pending", "explicit"] } } }],
      }),
      readUndeliveredLegacyCommentIds: async (_issueId, _agentId, ids) => ids,
      notifyRunMilestones: async () => {}, insertQueuedRun, bindReceipts: async () => {},
    });
    await admit({
      receipt: { agentId: "agent", source: "automation", triggerDetail: "system", reason: "issue_commented",
        payload: { issueId: "issue" }, requestedByActorType: "user", requestedByActorId: "user", idempotencyKey: null },
      issue: { id: "issue", assigneeAgentId: "agent", isConversation: false },
      contextSnapshot: { issueId: "issue", wakeCommentIds: ["explicit", "new"] },
      ownsReconstructionContinuation: false, resolveSessionIdBefore: async () => null, continuationAttempt: 0,
      explicitContinuationRunId: null, retryOfRunId: null, reconciledSourceRunId: null, reconciledRestoreRetryCount: null,
      resolveResponsibleUserId: async () => "user", recordContinuationDelivery: async () => {},
    });
    expect(insertQueuedRun.mock.calls[0]![0].contextSnapshot).toMatchObject({
      wakeCommentIds: ["pending", "explicit", "new"], queuedCommentSourceWakeIds: ["deferred"],
    });
  });

  it("overlaps receipt insert, milestone notify, responsible user, and session lookup before inserting the run", async () => {
    let releaseReceipt!: () => void;
    let receiptStarted!: () => void;
    const receiptGate = new Promise<{ id: string }>((resolve) => {
      releaseReceipt = () => resolve({ id: "wake-1" });
    });
    const receiptInFlight = new Promise<void>((resolve) => {
      receiptStarted = resolve;
    });

    const events: string[] = [];
    const store: FreshIssueRunStore<{ id: string }> = {
      saveReceipt: vi.fn(async () => {
        events.push("saveReceipt");
        receiptStarted();
        return receiptGate;
      }),
      readCommentCandidates: vi.fn(async () => ({ handoffAgentId: null, candidates: [] })),
      readUndeliveredLegacyCommentIds: vi.fn(async (_issueId, _agentId, ids) => ids),
      notifyRunMilestones: vi.fn(async () => {
        events.push("notifyRunMilestones");
      }),
      insertQueuedRun: vi.fn(async () => {
        events.push("insertQueuedRun");
        return { id: "run-1" };
      }),
      bindReceipts: vi.fn(async () => {
        events.push("bindReceipts");
      }),
    };

    const resolveResponsibleUserId = vi.fn(async () => {
      events.push("resolveResponsibleUserId");
      return "user-1";
    });
    const resolveSessionIdBefore = vi.fn(async () => {
      events.push("resolveSessionIdBefore");
      return "sess-1";
    });

    const admit = createFreshIssueRunAdmission(store);
    const pending = admit({
      receipt: {
        agentId: "agent-1",
        source: "automation",
        triggerDetail: "system",
        reason: "issue_reopened_via_comment",
        payload: { issueId: "issue-1" },
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        idempotencyKey: null,
      },
      issue: { id: "issue-1", assigneeAgentId: "agent-1", isConversation: false },
      ownsReconstructionContinuation: false,
      contextSnapshot: { issueId: "issue-1" },
      resolveSessionIdBefore,
      continuationAttempt: 0,
      explicitContinuationRunId: null,
      retryOfRunId: null,
      reconciledSourceRunId: null,
      reconciledRestoreRetryCount: null,
      resolveResponsibleUserId,
      recordContinuationDelivery: vi.fn(async () => {}),
    });

    await receiptInFlight;
    expect(store.notifyRunMilestones).toHaveBeenCalledTimes(1);
    expect(resolveResponsibleUserId).toHaveBeenCalledTimes(1);
    expect(resolveSessionIdBefore).toHaveBeenCalledTimes(1);
    expect(store.insertQueuedRun).not.toHaveBeenCalled();

    releaseReceipt();
    const run = await pending;
    expect(run).toEqual({ id: "run-1" });
    expect(store.insertQueuedRun).toHaveBeenCalledTimes(1);
    expect(events.indexOf("notifyRunMilestones")).toBeLessThan(events.indexOf("insertQueuedRun"));
  });

  it("does not notify milestones or insert a run when durable receipt insert returns undefined", async () => {
    const store: FreshIssueRunStore<{ id: string }> = {
      saveReceipt: vi.fn(async () => undefined),
      readCommentCandidates: vi.fn(async () => ({ handoffAgentId: null, candidates: [] })),
      readUndeliveredLegacyCommentIds: vi.fn(async (_issueId, _agentId, ids) => ids),
      notifyRunMilestones: vi.fn(async () => {}),
      insertQueuedRun: vi.fn(async () => ({ id: "run-1" })),
      bindReceipts: vi.fn(async () => {}),
    };

    const admit = createFreshIssueRunAdmission(store);
    const run = await admit({
      receipt: {
        agentId: "agent-1",
        source: "automation",
        triggerDetail: "system",
        reason: "issue_commented",
        payload: { issueId: "issue-1" },
        requestedByActorType: "user",
        requestedByActorId: "user-1",
        idempotencyKey: "chat-inbound:1",
      },
      durableReceipt: { id: "durable-1", requestedAt: new Date() },
      issue: { id: "issue-1", assigneeAgentId: "agent-1", isConversation: false },
      ownsReconstructionContinuation: false,
      contextSnapshot: { issueId: "issue-1" },
      resolveSessionIdBefore: vi.fn(async () => null),
      continuationAttempt: 0,
      explicitContinuationRunId: null,
      retryOfRunId: null,
      reconciledSourceRunId: null,
      reconciledRestoreRetryCount: null,
      resolveResponsibleUserId: vi.fn(async () => {
        throw new Error("should not fail when primary receipt is duplicate");
      }),
      recordContinuationDelivery: vi.fn(async () => {}),
    });

    expect(run).toBeUndefined();
    expect(store.notifyRunMilestones).not.toHaveBeenCalled();
    expect(store.insertQueuedRun).not.toHaveBeenCalled();
  });
});
