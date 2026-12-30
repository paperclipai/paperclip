import { describe, expect, it, vi } from "vitest";
import { DEFERRED_WAKE_CONTEXT_KEY, withQueuedCommentIdsInWakePayload } from "../../../lib/queued-comment-context.js";
import { createAdmitWakeBehindIssueExecution, createReleaseIssueExecution } from "./use-cases.js";
import type { AdmitWakeBehindIssueExecutionInput } from "./use-cases.js";
import { WakeQueueApplicationError } from "./types.js";
import type {
  DeferredWakeCandidate,
  InvokableAgentSnapshot,
  IssueLockWriter,
  IssueSnapshot,
  PromoteDeferredWakeInput,
  RecoveryEscalationPort,
  RunSnapshot,
  RunSummary,
  WakeAdmissionActiveExecutionRun,
  WakeAdmissionHeartbeatHelpers,
  WakeAdmissionReader,
  WakeAdmissionWriter,
  WakeQueueHost,
  WakeQueueTransaction,
} from "./ports.js";

const RUN: RunSnapshot = {
  id: "run-1",
  companyId: "company-1",
  agentId: "finishing-agent",
  status: "failed",
  runtimeMode: "process",
  errorCode: null,
  responsibleUserId: "user-1",
  contextSnapshot: {},
  configurationIncompletePayload: null,
};

const ISSUE: IssueSnapshot = {
  id: "issue-1",
  companyId: "company-1",
  identifier: "ISSUE-1",
  status: "in_progress",
  assigneeAgentId: "finishing-agent",
  assigneeUserId: null,
  hiddenAt: null,
  originKind: null,
  monitorNextCheckAt: null,
  executionState: null,
  responsibleUserId: null,
  parentId: null,
  originId: null,
  originRunId: null,
};

const AGENT: InvokableAgentSnapshot = {
  id: "deferred-agent",
  companyId: "company-1",
  name: "Deferred Agent",
  invokable: true,
};

function wakeCandidate(overrides: Partial<DeferredWakeCandidate> = {}): DeferredWakeCandidate {
  return {
    id: overrides.id ?? "wake-1",
    companyId: "company-1",
    agentId: "deferred-agent",
    reason: "issue_commented",
    source: "automation",
    triggerDetail: null,
    requestedByActorType: "user",
    requestedByActorId: "actor-1",
    payload: {},
    queuedCommentIds: [],
    preservesIndependentContinuation: false,
    executionStageFollowUp: false,
    deferredContextSeed: {},
    deferredCommentIds: [],
    wakeReason: "issue_commented",
    ...overrides,
  };
}

function runSummary(id: string): RunSummary {
  return {
    id,
    companyId: "company-1",
    agentId: "deferred-agent",
    invocationSource: "automation",
    triggerDetail: null,
    wakeupRequestId: `wakeup-${id}`,
  };
}

function createFakeHost(overrides: Partial<WakeQueueHost> = {}): WakeQueueHost {
  return {
    resolveResponsibleUserId: vi.fn(async () => "user-1"),
    getRoutineEnv: vi.fn(async () => ({ routineId: null, env: null, responsibleUserId: null })),
    resolveSessionBeforeForWakeup: vi.fn(async () => null),
    ...overrides,
  };
}

function createFakeTransaction(overrides: Partial<WakeQueueTransaction> = {}): WakeQueueTransaction {
  return {
    findInvokableAgent: vi.fn(async () => AGENT),
    isCompletedOnboardingHandoffWake: vi.fn(async () => false),
    isAuthorizedIssueTimerWake: vi.fn(async () => false),
    skipAlreadyReportedChatWake: vi.fn(async () => false),
    findNextDeferredWake: vi.fn(async () => null),
    getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: [], containedSelfAuthoredComment: false })),
    cancelDeferredWake: vi.fn(async () => true),
    normalizeDeferredWakeCommentIds: vi.fn(async (input) => wakeCandidate({ id: input.wakeId, queuedCommentIds: input.liveCommentIds })),
    failDeferredWake: vi.fn(async () => true),
    getPauseHoldFacts: vi.fn(async () => ({
      activePauseHold: false,
      treeHoldInteractionWake: false,
      holdId: null,
      rootIssueId: null,
      mode: null,
      reason: null,
      releasePolicy: null,
    })),
    getCommentSelfAuthorship: vi.fn(async () => ({ allSelfAuthored: false, includesPersonComment: false })),
    isWatcherCommentDuringFinishingRun: vi.fn(async () => false),
    owedInteractionAnswer: vi.fn(async (): Promise<"deliver" | "blocked" | null> => null),
    isCompletedDelegationMention: vi.fn(async () => false),
    reopenIssue: vi.fn(async () => null),
    claimDeferredWakeForPromotion: vi.fn(async () => true),
    finalizePromotedWake: vi.fn(async (input) => runSummary(input.wakeId)),
    hasExistingExecutionPath: vi.fn(async () => false),
    hasPendingWakeInteraction: vi.fn(async () => false),
    hasExplicitBlockerPath: vi.fn(async () => false),
    isAutomaticRecoverySuppressedByPauseHold: vi.fn(async () => false),
    isImmediateRecoverySourceBlocked: vi.fn(async () => false),
    queueReviewParticipantRecoveryRun: vi.fn(async () => runSummary("review-recovery")),
    queueImmediateRecoveryRun: vi.fn(async () => runSummary("immediate-recovery")),
    ...overrides,
  };
}

function createFakeIssueLock(host: WakeQueueHost, transaction: WakeQueueTransaction, issue = ISSUE, run = RUN): IssueLockWriter {
  return {
    withIssueExecutionLock: vi.fn(async (_input, fn) => {
      const result = await fn({ primaryIssue: issue, run }, { host, transaction });
      return { ...result, run };
    }),
  };
}

function createFakeRecovery(): RecoveryEscalationPort {
  return {
    escalateStrandedAssignedIssue: vi.fn(async () => {}),
    escalateStrandedRecoveryIssueInPlace: vi.fn(async () => {}),
  };
}

describe("releaseIssueExecution", () => {
  const original = "original-comment";
  const earlier = "earlier-correction";
  const correction = "target-correction";

  it.each([
    { scenario: "intended wake", promotedIds: [original, correction] },
    { scenario: "different wake", otherWake: true, promotedIds: [correction] },
    { scenario: "different agent", otherAgent: true, promotedIds: [correction] },
    {
      scenario: "delivered correction",
      commentIds: [original, earlier, correction],
      deliveredIds: [original, correction],
      promotedIds: null,
    },
    {
      scenario: "discarded correction",
      commentIds: [original, earlier, correction],
      liveIds: [original, earlier],
      promotedIds: null,
    },
    { scenario: "discard retargeted to an earlier correction", commentIds: [original, earlier], promotedIds: null },
    { scenario: "discard left just one earlier correction", commentIds: [earlier], promotedIds: null },
    {
      scenario: "one of two targets remains unread after the later one was delivered",
      commentIds: [original, earlier, correction],
      deliveredIds: [original, correction],
      targetIds: [earlier, correction],
      promotedIds: [original, earlier, correction],
    },
  ])("releases a deferred reply with the correct context for $scenario", async ({
    otherWake, otherAgent, commentIds = [original, correction], liveIds = commentIds,
    deliveredIds = [original], targetIds = [correction], promotedIds,
  }) => {
    const wakeId = "deferred-reply-wake";
    const candidateId = otherWake ? "another-wake" : wakeId;
    const agentId = otherAgent ? AGENT.id : RUN.agentId;
    const run: RunSnapshot = { ...RUN, status: "succeeded", runtimeMode: "native",
      contextSnapshot: { issueId: ISSUE.id, skipIssueComment: true, deferredReplyWakeId: wakeId, deferredReplyCommentIds: targetIds } };
    const payload = withQueuedCommentIdsInWakePayload({
      issueId: ISSUE.id,
      [DEFERRED_WAKE_CONTEXT_KEY]: { issueId: ISSUE.id, wakeReason: "issue_commented" },
    }, commentIds);
    const candidate = wakeCandidate({ id: candidateId, agentId, source: "on_demand", triggerDetail: "manual",
      reason: "issue_execution_deferred", payload, queuedCommentIds: commentIds,
      deferredContextSeed: payload[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown>, deferredCommentIds: commentIds });
    const queue = [candidate];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      findInvokableAgent: vi.fn(async input => ({ ...AGENT, id: input.agentId })),
      getQueuedCommentLiveness: vi.fn(async input => ({
        liveNonSelfCommentIds: input.retainDeliveredCommentBindings ? liveIds : liveIds.filter(id => !deliveredIds.includes(id)),
        containedSelfAuthoredComment: false,
        deliveredCommentIds: deliveredIds,
      })),
      normalizeDeferredWakeCommentIds: vi.fn(async input => {
        const normalizedPayload = withQueuedCommentIdsInWakePayload(input.payload, input.liveCommentIds);
        return { ...candidate, payload: normalizedPayload, queuedCommentIds: input.liveCommentIds,
          deferredContextSeed: normalizedPayload[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown>,
          deferredCommentIds: input.liveCommentIds };
      }),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, assigneeAgentId: agentId }, run),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    expect(transaction.getQueuedCommentLiveness).toHaveBeenCalledExactlyOnceWith({
      companyId: RUN.companyId, issueId: ISSUE.id, wakeAgentId: agentId, finishingRunId: RUN.id,
      finishingRunAgentId: RUN.agentId, queuedCommentIds: commentIds,
      ...(!otherAgent && !otherWake ? { retainDeliveredCommentBindings: true } : {}),
    });
    if (!promotedIds) {
      expect(result.outcome.kind).toBe("released");
      expect(transaction.cancelDeferredWake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ wakeId }));
      expect(transaction.claimDeferredWakeForPromotion).not.toHaveBeenCalled();
      expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
      expect(transaction.reopenIssue).not.toHaveBeenCalled();
      return;
    }

    expect(result.outcome.kind).toBe("promoted");
    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      wakeId: candidateId,
      deferredAgent: expect.objectContaining({ id: agentId }),
      contextSnapshot: expect.objectContaining({
        wakeCommentId: promotedIds.at(-1),
        wakeCommentIds: promotedIds,
      }),
    }));
  });

  it.each([true, false])("settles an already-reported chat wake without a run (%s)", async reported => {
    const completion = wakeCandidate({ id: "completion-wake", reason: "chat_task_completed", wakeReason: "chat_task_completed" });
    const queue = [completion];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      skipAlreadyReportedChatWake: vi.fn(async () => reported),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction), recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(transaction.skipAlreadyReportedChatWake).toHaveBeenCalledWith(expect.objectContaining({ issueId: ISSUE.id, wake: completion }));
    if (reported) {
      expect(result.outcome.kind).not.toBe("promoted");
      expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
    } else {
      expect(result.outcome.kind).toBe("promoted");
    }
  });
  it.each([false, true])("preserves a paused head without blocking an eligible follower (%s)", async withFollower => {
    const paused = wakeCandidate({ id: "paused-wake", wakeReason: "issue_comment_mentioned", queuedCommentIds: ["paused-comment"] });
    const ready = wakeCandidate({ id: "ready-wake", agentId: "ready-agent", queuedCommentIds: ["ready-comment"] });
    const pending = withFollower ? [paused, ready] : [paused];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async input => pending.find(wake => !input.excludedWakeIds?.includes(wake.id)) ?? null),
      findInvokableAgent: vi.fn(async input => input.agentId === paused.agentId
        ? { ...AGENT, invokable: false, paused: true } : { ...AGENT, id: ready.agentId }),
      getQueuedCommentLiveness: vi.fn(async input => ({ liveNonSelfCommentIds: input.queuedCommentIds, containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({ issueLock: createFakeIssueLock(createFakeHost(), transaction,
      { ...ISSUE, status: "blocked", assigneeAgentId: ready.agentId }, { ...RUN, status: "succeeded" }), recovery: createFakeRecovery() });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date(), resumeStrandedQueue: true });
    expect(result.outcome.kind).toBe(withFollower ? "promoted" : "released");
    expect(transaction.failDeferredWake).not.toHaveBeenCalled();
    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
    expect(transaction.normalizeDeferredWakeCommentIds).not.toHaveBeenCalled();
    expect(transaction.findNextDeferredWake).toHaveBeenNthCalledWith(2, expect.objectContaining({ excludedWakeIds: [paused.id] }));
    if (withFollower) expect(transaction.finalizePromotedWake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ wakeId: ready.id }));
    else expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
  });

  it.each(["closing", "mixed_comments", "explicit_resume", "interaction", "other_source_task", "parent_open"])(
    "checks late completed-delegation mentions without dropping independent input (%s)", async (scenario) => {
      const originalCommentIds = ["closing-comment", "second-comment"];
      const candidate = wakeCandidate({
        reason: "issue_comment_mentioned", wakeReason: "issue_comment_mentioned",
        requestedByActorType: "agent", requestedByActorId: RUN.agentId,
        queuedCommentIds: [originalCommentIds[0]], deferredCommentIds: originalCommentIds,
        preservesIndependentContinuation: scenario === "explicit_resume",
        payload: scenario === "interaction" ? { mutation: "interaction" } : {},
        deferredContextSeed: scenario === "explicit_resume" ? { resumeIntent: true } : {},
      });
      const queue = [candidate];
      const transaction = createFakeTransaction({
        findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
        isCompletedDelegationMention: vi.fn(async () => scenario !== "mixed_comments"),
        getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: [originalCommentIds[0]], containedSelfAuthoredComment: false })),
      });
      const issue = { ...ISSUE, status: scenario === "parent_open" ? "in_progress" : "done" };
      const run = { ...RUN, status: "succeeded", contextSnapshot: { issueId: scenario === "other_source_task" ? "other-issue" : ISSUE.id } };
      const release = createReleaseIssueExecution({
        issueLock: createFakeIssueLock(createFakeHost(), transaction, issue, run), recovery: createFakeRecovery(),
      });
      const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
      if (scenario === "closing" || scenario === "mixed_comments") {
        expect(transaction.isCompletedDelegationMention).toHaveBeenCalledWith({
          companyId: RUN.companyId, issueId: ISSUE.id, finishingRunId: RUN.id,
          wakeAgentId: AGENT.id, commentIds: originalCommentIds,
        });
      } else {
        expect(transaction.isCompletedDelegationMention).not.toHaveBeenCalled();
      }
      if (scenario === "closing") {
        expect(result.outcome.kind).toBe("released");
        expect(transaction.cancelDeferredWake).toHaveBeenCalledTimes(1);
        expect(transaction.claimDeferredWakeForPromotion).not.toHaveBeenCalled();
        expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
      } else {
        expect(result.outcome.kind).toBe("promoted");
        expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
      }
    },
  );

  it("preserves an accepted assignment when a legacy mention was coalesced last", async () => {
    const assignedIssue = { ...ISSUE, assigneeAgentId: AGENT.id };
    const queue = [wakeCandidate({
      source: "assignment", reason: "issue_execution_deferred", wakeReason: "issue_comment_mentioned",
      deferredContextSeed: { issueId: ISSUE.id, wakeReason: "issue_comment_mentioned", source: "comment.mention" },
    })];
    const transaction = createFakeTransaction({ findNextDeferredWake: vi.fn(async () => queue.shift() ?? null) });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, assignedIssue), recovery: createFakeRecovery(),
    });
    expect((await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() })).outcome.kind).toBe("promoted");
    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).toHaveBeenCalledWith(expect.objectContaining({
      source: "assignment", deferredAgent: expect.objectContaining({ id: AGENT.id }),
    }));
  });

  it("preserves the former owner's queue for handoff adoption while draining the new owner's wake", async () => {
    const stale = wakeCandidate({ agentId: RUN.agentId, queuedCommentIds: ["saved-user-direction"] });
    const current = wakeCandidate({ id: "wake-new-owner", agentId: "new-agent" });
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async (input: { companyId: string; issueId: string; excludedWakeIds?: string[] }) =>
        input.excludedWakeIds?.includes(stale.id) ? current : stale),
      getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: ["saved-user-direction"], containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, assigneeAgentId: "new-agent" }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe("promoted");
    expect(transaction.finalizePromotedWake).toHaveBeenCalledWith(expect.objectContaining({ wakeId: current.id }));
    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
  });

  it.each(["done", "in_progress"])("does not promote a former assignee's saved instruction after handoff (%s)", async (status) => {
    const queuedCommentIds = ["saved-user-direction"];
    const queue = [wakeCandidate({
      agentId: "previous-agent",
      reason: "issue_execution_deferred",
      queuedCommentIds,
      deferredCommentIds: queuedCommentIds,
      deferredContextSeed: { wakeReason: "issue_commented", wakeCommentIds: queuedCommentIds },
    })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: queuedCommentIds, containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status }),
      recovery: createFakeRecovery(),
    });
    await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date(), suppressImmediateRecovery: true });
    expect(transaction.cancelDeferredWake).toHaveBeenCalledWith(expect.objectContaining({ wakeId: "wake-1" }));
    expect(transaction.claimDeferredWakeForPromotion).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
    expect(transaction.reopenIssue).not.toHaveBeenCalled();
  });

  it.each([
    { agentId: ISSUE.assigneeAgentId!, wakeReason: "issue_commented", preservesIndependentContinuation: false, authorizedFailedChatRetry: false },
    { agentId: "mentioned-agent", wakeReason: "issue_comment_mentioned", preservesIndependentContinuation: false, authorizedFailedChatRetry: false },
    { agentId: "interaction-agent", wakeReason: "issue_commented", preservesIndependentContinuation: true, authorizedFailedChatRetry: false },
    { agentId: "interaction-payload-agent", wakeReason: "issue_commented", preservesIndependentContinuation: false, authorizedFailedChatRetry: false, payload: { mutation: "interaction" } },
    { agentId: "chat-agent", wakeReason: "issue_commented", preservesIndependentContinuation: false, authorizedFailedChatRetry: true },
  ])("preserves the independently authorized $agentId/$wakeReason wake", async (authority) => {
    const queuedCommentIds = ["saved-user-direction"];
    const queue = [wakeCandidate({ ...authority, queuedCommentIds, deferredCommentIds: queuedCommentIds })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: queuedCommentIds, containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({ issueLock: createFakeIssueLock(createFakeHost(), transaction), recovery: createFakeRecovery() });
    expect((await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() })).outcome.kind).toBe("promoted");
    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
  });

  it("promotes a deferred execution-stage follow-up question for a non-assignee while a human remains assigned", async () => {
    const queuedCommentIds = ["question-comment"];
    const candidate = wakeCandidate({
      agentId: AGENT.id,
      queuedCommentIds,
      deferredCommentIds: queuedCommentIds,
      preservesIndependentContinuation: true,
      executionStageFollowUp: true,
      deferredContextSeed: {
        issueId: ISSUE.id,
        wakeReason: "issue_commented",
        wakeCommentIds: queuedCommentIds,
        executionStageFollowUpAgentId: AGENT.id,
      },
    });
    const queue = [candidate];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: queuedCommentIds, containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(
        createFakeHost(),
        transaction,
        { ...ISSUE, status: "in_review", assigneeAgentId: null, assigneeUserId: "human-approver" },
        { ...RUN, agentId: "return-agent", status: "succeeded" },
      ),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    expect(result.outcome.kind).toBe("promoted");
    expect(transaction.finalizePromotedWake).toHaveBeenCalledWith(expect.objectContaining({
      wakeId: candidate.id,
      deferredAgent: expect.objectContaining({ id: AGENT.id }),
    }));
    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
  });

  it("delivers a queued execution-stage follow-up question without reopening an approved task", async () => {
    const queuedCommentIds = ["question-comment"];
    const completedState = {
      status: "pending",
      currentStageId: "approval-stage",
      currentStageIndex: 1,
      currentStageType: "approval",
      currentParticipant: { type: "user", userId: "human-approver" },
      completedStageIds: [],
      lastDecisionId: "decision-1",
      lastDecisionOutcome: "approved",
    };
    const candidate = wakeCandidate({
      agentId: AGENT.id,
      queuedCommentIds,
      deferredCommentIds: queuedCommentIds,
      preservesIndependentContinuation: true,
      executionStageFollowUp: true,
      deferredContextSeed: {
        issueId: ISSUE.id,
        wakeReason: "issue_commented",
        wakeCommentIds: queuedCommentIds,
        executionStageFollowUpAgentId: AGENT.id,
      },
    });
    const queue = [candidate];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: queuedCommentIds, containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(
        createFakeHost(),
        transaction,
        { ...ISSUE, status: "done", assigneeAgentId: AGENT.id, assigneeUserId: null, executionState: completedState },
        { ...RUN, agentId: "return-agent", status: "succeeded" },
      ),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    expect(result.outcome.kind).toBe("promoted");
    expect(transaction.reopenIssue).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).toHaveBeenCalledWith(expect.objectContaining({
      wakeId: candidate.id,
      issue: expect.objectContaining({ status: "done", executionState: completedState }),
    }));
  });

  it("does not promote an unmarked non-assignee comment wake while a human remains assigned", async () => {
    const queuedCommentIds = ["ordinary-comment"];
    const candidate = wakeCandidate({
      agentId: AGENT.id,
      queuedCommentIds,
      deferredCommentIds: queuedCommentIds,
      preservesIndependentContinuation: false,
      deferredContextSeed: {
        issueId: ISSUE.id,
        wakeReason: "issue_commented",
        wakeCommentIds: queuedCommentIds,
      },
    });
    const queue = [candidate];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      getQueuedCommentLiveness: vi.fn(async () => ({ liveNonSelfCommentIds: queuedCommentIds, containedSelfAuthoredComment: false })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(
        createFakeHost(),
        transaction,
        { ...ISSUE, status: "in_review", assigneeAgentId: null, assigneeUserId: "human-approver" },
        { ...RUN, agentId: "return-agent", status: "succeeded" },
      ),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    expect(result.outcome.kind).not.toBe("promoted");
    expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "preserves failed-chat retry input without reopening only with adapter proof: %s",
    async (authorizedFailedChatRetry) => {
      const queue = [
        wakeCandidate({
          agentId: authorizedFailedChatRetry ? AGENT.id : ISSUE.assigneeAgentId!,
          authorizedFailedChatRetry,
          queuedCommentIds: ["original-comment"],
          deferredCommentIds: ["original-comment"],
          deferredContextSeed: {
            issueId: ISSUE.id,
            wakeCommentIds: ["original-comment"],
            retryOfRunId: "original-failed-run",
            chatFailedRunRetry: { requestId: "exact-request" },
          },
        }),
      ];
      const transaction = createFakeTransaction({
        findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      });
      const host = createFakeHost();
      const release = createReleaseIssueExecution({
        issueLock: createFakeIssueLock(host, transaction, {
          ...ISSUE,
          status: "done",
        }),
        recovery: createFakeRecovery(),
      });

      const result = await release({
        companyId: RUN.companyId,
        runId: RUN.id,
        now: new Date(),
      });

      expect(transaction.normalizeDeferredWakeCommentIds).not.toHaveBeenCalled();
      expect(transaction.reopenIssue).not.toHaveBeenCalled();
      if (authorizedFailedChatRetry) {
        expect(transaction.getQueuedCommentLiveness).not.toHaveBeenCalled();
        expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
        expect(transaction.finalizePromotedWake).toHaveBeenCalledWith(
          expect.objectContaining({
            authorizedFailedChatRetry: true,
            contextSnapshot: expect.objectContaining({
              wakeCommentIds: ["original-comment"],
              retryOfRunId: "original-failed-run",
              chatFailedRunRetry: { requestId: "exact-request" },
            }),
          }),
        );
        expect(result.outcome.kind).toBe("promoted");
      } else {
        expect(transaction.getQueuedCommentLiveness).toHaveBeenCalledTimes(1);
        expect(transaction.cancelDeferredWake).toHaveBeenCalledTimes(1);
        expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
        expect(result.outcome.kind).toBe("released");
      }
    },
  );

  it.each([false, true])(
    "applies an exact source denial only after independent deferred input: %s",
    async (hasDeferredInput) => {
      const transaction = createFakeTransaction({
        findNextDeferredWake: vi.fn(async () =>
          hasDeferredInput ? wakeCandidate() : null,
        ),
        isImmediateRecoverySourceBlocked: vi.fn(async () => true),
      });
      const release = createReleaseIssueExecution({
        issueLock: createFakeIssueLock(createFakeHost(), transaction),
        recovery: createFakeRecovery(),
      });

      const result = await release({
        companyId: RUN.companyId,
        runId: RUN.id,
        now: new Date(),
      });

      expect(transaction.queueImmediateRecoveryRun).not.toHaveBeenCalled();
      if (hasDeferredInput) {
        expect(transaction.isImmediateRecoverySourceBlocked).not.toHaveBeenCalled();
        expect(result.outcome.kind).toBe("promoted");
      } else {
        expect(transaction.isImmediateRecoverySourceBlocked).toHaveBeenCalledWith({
          companyId: RUN.companyId,
          runId: RUN.id,
        });
        expect(result.outcome.kind).toBe("blocked");
      }
    },
  );

  it("processes the deferred wakes in requestedAt order", async () => {
    const claimOrder: string[] = [];
    const queue = [wakeCandidate({ id: "wake-earliest" }), wakeCandidate({ id: "wake-latest" })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => {
        const next = queue.shift() ?? null;
        if (next) claimOrder.push(next.id);
        return next;
      }),
      // Every wake fails invokability so the loop keeps draining without promoting.
      findInvokableAgent: vi.fn(async () => null),
    });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(claimOrder).toEqual(["wake-earliest", "wake-latest"]);
    expect(transaction.failDeferredWake).toHaveBeenCalledTimes(2);
  });

  it("stops the loop after the first promotion", async () => {
    const findNextDeferredWake = vi.fn(async () => wakeCandidate({ id: "wake-promotes" }));
    const transaction = createFakeTransaction({ findNextDeferredWake });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(result.outcome.kind).toBe("promoted");
    expect(findNextDeferredWake).toHaveBeenCalledTimes(1);
  });

  it("continues the loop after a cancel outcome, a fail outcome, and a normalize outcome, then promotes", async () => {
    const queue = [
      // cancel_empty: queued comments, none live, no independent continuation.
      wakeCandidate({ id: "wake-cancel", queuedCommentIds: ["c1"] }),
      // fail_not_invokable: agent lookup misses for this one wake only.
      wakeCandidate({ id: "wake-fail", agentId: "uninvokable-agent" }),
      // normalize: queued comments differ from the live set, then promotes.
      wakeCandidate({ id: "wake-normalize", queuedCommentIds: ["c1", "c2"] }),
    ];
    const findNextDeferredWake = vi.fn(async () => queue.shift() ?? null);
    const findInvokableAgent = vi.fn(async (input: { agentId: string }) =>
      input.agentId === "deferred-agent" ? AGENT : null,
    );
    const getQueuedCommentLiveness = vi.fn(async (input: { queuedCommentIds: string[] }) =>
      input.queuedCommentIds.length === 1
        ? { liveNonSelfCommentIds: [], containedSelfAuthoredComment: false }
        : { liveNonSelfCommentIds: ["c2"], containedSelfAuthoredComment: false },
    );
    const transaction = createFakeTransaction({ findNextDeferredWake, findInvokableAgent, getQueuedCommentLiveness });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction, { ...ISSUE, assigneeAgentId: AGENT.id });
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(transaction.cancelDeferredWake).toHaveBeenCalledTimes(1);
    expect(transaction.failDeferredWake).toHaveBeenCalledTimes(1);
    expect(transaction.normalizeDeferredWakeCommentIds).toHaveBeenCalledTimes(1);
    expect(findNextDeferredWake).toHaveBeenCalledTimes(3);
    expect(result.outcome.kind).toBe("promoted");
  });

  it("rejects with deferred_wake_not_advanced when the queue read returns the same wake id twice, instead of looping forever", async () => {
    // queuedCommentIds with no live comments and no independent continuation
    // routes to "cancel_empty", so the drain calls cancelDeferredWake and
    // discards its result, then reads the queue again for the same row.
    const repeatedCandidate = wakeCandidate({ id: "wake-repeat", queuedCommentIds: ["c1"] });
    const findNextDeferredWake = vi.fn(async () => repeatedCandidate);
    const cancelDeferredWake = vi.fn(async () => false);
    const transaction = createFakeTransaction({ findNextDeferredWake, cancelDeferredWake });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    await expect(
      releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() }),
    ).rejects.toMatchObject({
      constructor: WakeQueueApplicationError,
      code: "deferred_wake_not_advanced",
    });
    expect(findNextDeferredWake).toHaveBeenCalledTimes(2);
  });

  it("returns the post-commit effects as data without running them", async () => {
    const transaction = createFakeTransaction({ findNextDeferredWake: vi.fn(async () => wakeCandidate()) });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction);
    const recovery = createFakeRecovery();
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(result.postCommitEffects).toEqual([{ kind: "run_queued", run: runSummary("wake-1") }]);
    expect(recovery.escalateStrandedAssignedIssue).not.toHaveBeenCalled();
    expect(recovery.escalateStrandedRecoveryIssueInPlace).not.toHaveBeenCalled();
  });

  it("carries the deferred wake's raw issue, interaction, execution-stage, and accepted-plan context onto the promoted run, and clears only the rendered text projections", async () => {
    const finalizePromotedWake = vi.fn(async (input: PromoteDeferredWakeInput) => runSummary(input.wakeId));
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () =>
        wakeCandidate({
          deferredContextSeed: {
            issueId: ISSUE.id,
            wakeCommentIds: ["comment-1"],
            // A queue-time render from a prior coalesced run. Promotion must
            // not persist this alongside the current (unrelated) comment id.
            paperclipTaskMarkdown: "queue-time markdown",
            paperclipTaskMarkdownCompact: "queue-time compact markdown",
            paperclipWake: { commentId: "comment-1" },
            executionStage: { stage: "review" },
            planReviewInteraction: { acceptedTargetRevision: { revisionId: "revision-1" } },
            acceptedPlanWakeRouting: { targetAgentId: "agent-1" },
          },
        }),
      ),
      finalizePromotedWake,
    });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(result.outcome.kind).toBe("promoted");
    expect(finalizePromotedWake).toHaveBeenCalledTimes(1);
    const promotedContextSnapshot = finalizePromotedWake.mock.calls[0]![0].contextSnapshot;
    // The rendered text is cleared; `executeRun` rebuilds it, with proper
    // trust-based redaction, from the current issue and comment rows before
    // the run dispatches.
    expect(promotedContextSnapshot.paperclipTaskMarkdown).toBeUndefined();
    expect(promotedContextSnapshot.paperclipTaskMarkdownCompact).toBeUndefined();
    expect(promotedContextSnapshot.paperclipWake).toBeUndefined();
    // The raw fields that render depends on are not dropped.
    expect(promotedContextSnapshot.issueId).toBe(ISSUE.id);
    expect(promotedContextSnapshot.executionStage).toEqual({ stage: "review" });
    expect(promotedContextSnapshot.planReviewInteraction).toEqual({
      acceptedTargetRevision: { revisionId: "revision-1" },
    });
    expect(promotedContextSnapshot.acceptedPlanWakeRouting).toEqual({ targetAgentId: "agent-1" });
  });

  it.each(["done", "cancelled"])("cancels stale assignee continuations before claiming promotion on %s tasks", async (status) => {
    const queue = [wakeCandidate({ agentId: ISSUE.assigneeAgentId!, requestedByActorType: "agent" })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status }),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    expect(transaction.cancelDeferredWake).toHaveBeenCalledWith(expect.objectContaining({
      wakeId: "wake-1",
      reason: "Deferred execution wake no longer applies to a terminal task",
    }));
    expect(transaction.claimDeferredWakeForPromotion).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
    expect(result.outcome.kind).toBe("released");
  });

  it.each(["verified", "unverified", "cancelled", "ordinary-task"])("handles a completed onboarding handoff report: %s", async scenario => {
    const queue = [wakeCandidate({ agentId: ISSUE.assigneeAgentId!, requestedByActorType: "system",
      reason: "issue_children_completed", wakeReason: "issue_children_completed",
      deferredContextSeed: { completedChildIssueId: "child", onboardingCompletion: true } })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      isCompletedOnboardingHandoffWake: vi.fn(async () => scenario !== "unverified"),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE,
        originKind: scenario === "ordinary-task" ? "manual" : "onboarding_first_task",
        status: scenario === "cancelled" ? "cancelled" : "done" }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe(scenario === "verified" ? "promoted" : "released");
    expect(transaction.reopenIssue).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).toHaveBeenCalledTimes(scenario === "verified" ? 1 : 0);
    expect(transaction.cancelDeferredWake).toHaveBeenCalledTimes(scenario === "verified" ? 0 : 1);
  });

  it.each(["verified", "unverified", "cancelled"])("handles a deferred issue timer wake on a terminal task: %s", async scenario => {
    const queue = [wakeCandidate({ agentId: ISSUE.assigneeAgentId!, requestedByActorType: "system",
      reason: "issue_timer_due", wakeReason: "issue_timer_due",
      deferredContextSeed: { source: "issue.timer", taskTimer: { timerId: "timer-1" } } })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      isAuthorizedIssueTimerWake: vi.fn(async () => scenario !== "unverified"),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE,
        status: scenario === "cancelled" ? "cancelled" : "done" }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe(scenario === "verified" ? "promoted" : "released");
    expect(transaction.reopenIssue).not.toHaveBeenCalled();
    expect(transaction.finalizePromotedWake).toHaveBeenCalledTimes(scenario === "verified" ? 1 : 0);
    expect(transaction.cancelDeferredWake).toHaveBeenCalledTimes(scenario === "verified" ? 0 : 1);
  });

  it("reopens a completed task before promoting its assignee's human follow-up", async () => {
    const queue = [wakeCandidate({
      agentId: ISSUE.assigneeAgentId!,
      requestedByActorType: "user",
      deferredCommentIds: ["human-follow-up"],
    })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      reopenIssue: vi.fn(async () => ({ ...ISSUE, status: "todo" })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status: "done" }),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
    expect(transaction.reopenIssue).toHaveBeenCalledTimes(1);
    expect(transaction.finalizePromotedWake).toHaveBeenCalledTimes(1);
    expect(result.outcome.kind).toBe("promoted");
  });

  it.each([
    ["owed answer on a done task", "done", "user", "deliver", "promoted"],
    ["answer already delivered or saved after completion", "done", "user", null, "released"],
    ["answer on a cancelled task", "cancelled", "user", "deliver", "released"],
    ["agent-requested interaction wake", "done", "agent", "deliver", "released"],
  ] as const)("handles a person's answer queued behind a turn that closed the task: %s", async (_label, status, actor, owed, outcome) => {
    const queue = [wakeCandidate({ agentId: ISSUE.assigneeAgentId!, requestedByActorType: actor,
      payload: { issueId: ISSUE.id, mutation: "interaction", interactionId: "11111111-1111-4111-8111-111111111111", interactionStatus: "answered" } })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      owedInteractionAnswer: vi.fn(async () => owed),
      reopenIssue: vi.fn(async () => ({ ...ISSUE, status: "in_progress" })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe(outcome);
    if (outcome === "promoted") {
      expect(transaction.reopenIssue).toHaveBeenCalledWith(expect.objectContaining({ status: "in_progress" }));
      expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
    } else {
      expect(transaction.reopenIssue).not.toHaveBeenCalled();
      expect(transaction.cancelDeferredWake).toHaveBeenCalledWith(expect.objectContaining({ reason: "Deferred execution wake no longer applies to a terminal task" }));
    }
  });

  it("cancels an owed answer without reopening or failing the drain while blockers forbid in_progress", async () => {
    const queue = [wakeCandidate({ id: "answer", agentId: ISSUE.assigneeAgentId!, requestedByActorType: "user",
      payload: { issueId: ISSUE.id, mutation: "interaction", interactionId: "11111111-1111-4111-8111-111111111111", interactionStatus: "answered" } }),
      wakeCandidate({ id: "next", agentId: ISSUE.assigneeAgentId!, requestedByActorType: "agent" })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      owedInteractionAnswer: vi.fn(async () => "blocked" as const),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status: "done" }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe("released");
    expect(transaction.reopenIssue).not.toHaveBeenCalled();
    expect(transaction.cancelDeferredWake).toHaveBeenCalledWith(expect.objectContaining({ wakeId: "answer", reason: "Queued answer cannot continue a task with unresolved blockers" }));
    // The drain continues past the answer to the next queued wake.
    expect(transaction.cancelDeferredWake).toHaveBeenCalledWith(expect.objectContaining({ wakeId: "next" }));
  });

  it.each(["done_live", "cancelled_live", "done_missing", "done_self", "done_no_resume", "done_untracked_comment", "done_watcher_during_run"])("handles explicit agent feedback after completion: %s", async (scenario) => {
    const commentIds = ["accepted-agent-feedback"];
    const queue = [wakeCandidate({
      agentId: ISSUE.assigneeAgentId!,
      requestedByActorType: "agent",
      requestedByActorId: "delegating-agent",
      queuedCommentIds: scenario === "done_untracked_comment" ? [] : commentIds,
      deferredCommentIds: commentIds,
      payload: { resumeIntent: scenario !== "done_no_resume", followUpRequested: true },
      deferredContextSeed: { resumeIntent: scenario !== "done_no_resume", followUpRequested: true, wakeCommentIds: commentIds },
    })];
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => queue.shift() ?? null),
      getQueuedCommentLiveness: vi.fn(async () => ({
        liveNonSelfCommentIds: scenario === "done_missing" || scenario === "done_self" ? [] : commentIds,
        containedSelfAuthoredComment: scenario === "done_self",
      })),
      getCommentSelfAuthorship: vi.fn(async () => ({ allSelfAuthored: scenario === "done_self", includesPersonComment: false })),
      isWatcherCommentDuringFinishingRun: vi.fn(async () => scenario === "done_watcher_during_run"),
      reopenIssue: vi.fn(async () => ({ ...ISSUE, status: "todo" })),
    });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status: scenario === "cancelled_live" ? "cancelled" : "done" }),
      recovery: createFakeRecovery(),
    });

    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });

    if (scenario === "done_live") {
      expect(transaction.cancelDeferredWake).not.toHaveBeenCalled();
      expect(transaction.reopenIssue).toHaveBeenCalledTimes(1);
      expect(transaction.finalizePromotedWake).toHaveBeenCalledTimes(1);
      expect(result.outcome.kind).toBe("promoted");
    } else {
      expect(transaction.cancelDeferredWake).toHaveBeenCalledTimes(1);
      expect(transaction.reopenIssue).not.toHaveBeenCalled();
      expect(transaction.finalizePromotedWake).not.toHaveBeenCalled();
      expect(result.outcome.kind).toBe("released");
    }
  });

  it("never reopens the issue when the promotion claim loses the race, and moves on to the next wake", async () => {
    const doneIssue: IssueSnapshot = { ...ISSUE, status: "done" };
    const queue = [
      // Carries a comment that would reopen the done issue, but the
      // promotion claim below loses the race before that reopen can run.
      wakeCandidate({
        id: "wake-lost-race",
        deferredCommentIds: ["c1"],
        requestedByActorType: "user",
      }),
      wakeCandidate({ id: "wake-promotes" }),
    ];
    const findNextDeferredWake = vi.fn(async () => queue.shift() ?? null);
    const claimDeferredWakeForPromotion = vi.fn(async ({ wakeId }: { wakeId: string }) => wakeId !== "wake-lost-race");
    const reopenIssue = vi.fn(async () => null);
    const transaction = createFakeTransaction({ findNextDeferredWake, claimDeferredWakeForPromotion, reopenIssue });
    const host = createFakeHost();
    const issueLock: IssueLockWriter = {
      withIssueExecutionLock: vi.fn(async (_input, fn) => {
        const result = await fn({ primaryIssue: doneIssue, run: RUN }, { host, transaction });
        return { ...result, run: RUN };
      }),
    };
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(reopenIssue).not.toHaveBeenCalled();
    expect(claimDeferredWakeForPromotion).toHaveBeenCalledTimes(2);
    expect(result.outcome.kind).toBe("promoted");
    expect(result.postCommitEffects).toEqual([{ kind: "run_queued", run: runSummary("wake-promotes") }]);
  });

  it("throws WakeQueueApplicationError with code responsible_user_unresolved when the responsible user cannot resolve", async () => {
    const transaction = createFakeTransaction({ findNextDeferredWake: vi.fn(async () => wakeCandidate()) });
    const host = createFakeHost({ resolveResponsibleUserId: vi.fn(async () => null) });
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    await expect(
      releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() }),
    ).rejects.toMatchObject({
      constructor: WakeQueueApplicationError,
      code: "responsible_user_unresolved",
    });
  });

  it("resolves the responsible user for an immediate recovery run before queuing it", async () => {
    const resolveResponsibleUserId = vi.fn(
      async (_input: Parameters<WakeQueueHost["resolveResponsibleUserId"]>[0]) => "resolved-user",
    );
    const queueImmediateRecoveryRun = vi.fn(
      async (input: Parameters<WakeQueueTransaction["queueImmediateRecoveryRun"]>[0]) => runSummary("immediate-recovery"),
    );
    const transaction = createFakeTransaction({ queueImmediateRecoveryRun });
    const host = createFakeHost({ resolveResponsibleUserId });
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(result.outcome.kind).toBe("queued_recovery");
    expect(resolveResponsibleUserId).toHaveBeenCalledTimes(1);
    const resolveCall = resolveResponsibleUserId.mock.calls[0]![0];
    expect(resolveCall.requestedByActorType).toBe("system");
    expect(resolveCall.requestedByActorId).toBeNull();
    expect(resolveCall.source).toBe("automation");
    expect(resolveCall.triggerDetail).toBe("system");
    expect(resolveCall.existingRunResponsibleUserId).toBe(RUN.responsibleUserId);
    // ISSUE.status is "in_progress", so the stalled-continuation labels apply.
    expect(resolveCall.contextSnapshot).toEqual({
      issueId: ISSUE.id,
      taskId: ISSUE.id,
      wakeReason: "issue_continuation_needed",
      retryReason: "issue_continuation_needed",
      source: "issue.continuation_recovery",
      retryOfRunId: RUN.id,
    });

    expect(queueImmediateRecoveryRun).toHaveBeenCalledTimes(1);
    const queueCall = queueImmediateRecoveryRun.mock.calls[0]![0];
    expect(queueCall.reason).toBe("issue_continuation_needed");
    expect(queueCall.responsibleUserId).toBe("resolved-user");
    expect(queueCall.contextSnapshot).toBe(resolveCall.contextSnapshot);
  });

  it.each([
    ["board cancel", { errorCode: "cancelled", operatorStopped: true }],
    ["agent pause", { errorCode: "agent_paused", operatorStopped: true }],
  ] as const)("does not re-queue or escalate a run a person stopped (%s)", async (_label, stop) => {
    // Regression: a board cancel of a queued wake re-created it as
    // issue_continuation_needed / issue_assignment_recovery within a second.
    for (const status of ["in_progress", "todo"]) {
      const transaction = createFakeTransaction();
      const recovery = createFakeRecovery();
      const release = createReleaseIssueExecution({
        issueLock: createFakeIssueLock(createFakeHost(), transaction, { ...ISSUE, status }, { ...RUN, status: "cancelled", ...stop }),
        recovery,
      });
      const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
      expect(result.outcome.kind).toBe("released");
      expect(transaction.queueImmediateRecoveryRun).not.toHaveBeenCalled();
      expect(recovery.escalateStrandedAssignedIssue).not.toHaveBeenCalled();
    }
  });

  it("still recovers a control-plane cancelled run that no person stopped", async () => {
    const transaction = createFakeTransaction();
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, ISSUE, { ...RUN, status: "cancelled", errorCode: "cancelled", operatorStopped: false }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe("queued_recovery");
    expect(transaction.queueImmediateRecoveryRun).toHaveBeenCalledTimes(1);
  });

  it("throws WakeQueueApplicationError with code responsible_user_unresolved for a recovery run, without queuing it", async () => {
    const transaction = createFakeTransaction();
    const host = createFakeHost({ resolveResponsibleUserId: vi.fn(async () => null) });
    const issueLock = createFakeIssueLock(host, transaction);
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    await expect(
      releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() }),
    ).rejects.toMatchObject({
      constructor: WakeQueueApplicationError,
      code: "responsible_user_unresolved",
    });
    expect(transaction.queueImmediateRecoveryRun).not.toHaveBeenCalled();
  });

  it.each([
    ["retries a continuation that lost its controller lease before provider work through the bounded sweep", true, "released"],
    ["still blocks a continuation whose automatic retry failed after provider work could have started", false, "blocked"],
  ] as const)("%s", async (_label, retryableBeforeProviderWork, expected) => {
    const transaction = createFakeTransaction();
    const recovery = createFakeRecovery();
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, ISSUE, { ...RUN, runtimeMode: "legacy",
        errorCode: "controller_lease_lost", retryableBeforeProviderWork,
        contextSnapshot: { issueId: ISSUE.id, retryReason: "issue_continuation_needed", source: "issue.continuation_recovery" } }),
      recovery,
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe(expected);
    expect(transaction.queueImmediateRecoveryRun).not.toHaveBeenCalled();
    expect(recovery.escalateStrandedAssignedIssue).toHaveBeenCalledTimes(expected === "blocked" ? 1 : 0);
  });

  it("leaves a failed interrupted-preparation successor of a continuation to its bounded lane instead of queuing a fresh continuation", async () => {
    const transaction = createFakeTransaction();
    const recovery = createFakeRecovery();
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, ISSUE, { ...RUN, runtimeMode: "legacy",
        errorCode: "controller_lease_lost", retryableBeforeProviderWork: true,
        contextSnapshot: { issueId: ISSUE.id, retryReason: "interrupted_preparation",
          executionRetryAccounting: { version: 1, failureRetries: 0, maxTurnContinuations: 0, interruptedPreparations: 4 } } }),
      recovery,
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe("released");
    expect(transaction.queueImmediateRecoveryRun).not.toHaveBeenCalled();
    expect(recovery.escalateStrandedAssignedIssue).not.toHaveBeenCalled();
  });

  it("carries the chain's retry accounting into an immediate continuation", async () => {
    const accounting = { version: 1, failureRetries: 1, maxTurnContinuations: 0, interruptedPreparations: 3 };
    const queueImmediateRecoveryRun = vi.fn(
      async (_input: Parameters<WakeQueueTransaction["queueImmediateRecoveryRun"]>[0]) => runSummary("immediate-recovery"),
    );
    const transaction = createFakeTransaction({ queueImmediateRecoveryRun });
    const release = createReleaseIssueExecution({
      issueLock: createFakeIssueLock(createFakeHost(), transaction, ISSUE, { ...RUN, executionRetryAccounting: accounting }),
      recovery: createFakeRecovery(),
    });
    const result = await release({ companyId: RUN.companyId, runId: RUN.id, now: new Date() });
    expect(result.outcome.kind).toBe("queued_recovery");
    expect(queueImmediateRecoveryRun.mock.calls[0]![0].contextSnapshot).toMatchObject({ executionRetryAccounting: accounting });
  });

  it("escalates through the recovery port for a blocked outcome, after the transaction resolves", async () => {
    const transaction = createFakeTransaction({
      findNextDeferredWake: vi.fn(async () => null),
      hasExistingExecutionPath: vi.fn(async () => false),
      isAutomaticRecoverySuppressedByPauseHold: vi.fn(async () => false),
      // The recovery agent (the finishing run's own agent) is not invokable, which forces "blocked".
      findInvokableAgent: vi.fn(async () => null),
    });
    const host = createFakeHost();
    const issueLock = createFakeIssueLock(host, transaction);
    const recovery = createFakeRecovery();
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(result.outcome.kind).toBe("blocked");
    expect(result.outcome.kind === "blocked" && result.outcome.noticeKind).toBe("immediate_execution_path");
    expect(recovery.escalateStrandedAssignedIssue).toHaveBeenCalledTimes(1);
  });

  it("drains deferred wakes for released secondary issues without running recovery on them", async () => {
    const secondaryIssue = { ...ISSUE, id: "issue-secondary", identifier: "PAP-2" };
    const secondaryWake = wakeCandidate({
      id: "wake-secondary",
      payload: { issueId: secondaryIssue.id },
      deferredContextSeed: { issueId: secondaryIssue.id, wakeReason: "issue_assigned" },
      reason: "issue_assigned",
      wakeReason: "issue_assigned",
    });
    const findNextDeferredWake = vi.fn(async (input: { issueId: string }) => {
      if (input.issueId === secondaryIssue.id && findNextDeferredWake.mock.calls.filter(([arg]) => arg.issueId === secondaryIssue.id).length === 1) {
        return secondaryWake;
      }
      return null;
    });
    const finalizePromotedWake = vi.fn(async (input: PromoteDeferredWakeInput) => runSummary(input.wakeId));
    const transaction = createFakeTransaction({
      findNextDeferredWake,
      finalizePromotedWake,
      hasExistingExecutionPath: vi.fn(async () => true),
    });
    const host = createFakeHost();
    const issueLock: IssueLockWriter = {
      withIssueExecutionLock: vi.fn(async (_input, fn) => {
        const res = await fn(
          {
            primaryIssue: ISSUE,
            run: RUN,
            secondaryIssues: [secondaryIssue],
            primaryOutcome: { kind: "released" },
          },
          { host, transaction },
        );
        return { ...res, run: RUN };
      }),
    };
    const releaseIssueExecution = createReleaseIssueExecution({ issueLock, recovery: createFakeRecovery() });

    const result = await releaseIssueExecution({ companyId: "company-1", runId: "run-1", now: new Date() });

    expect(result.outcome).toEqual({ kind: "released" });
    expect(finalizePromotedWake).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      wakeId: secondaryWake.id,
      issue: expect.objectContaining({ id: secondaryIssue.id }),
    }));
    expect(result.postCommitEffects).toContainEqual(expect.objectContaining({
      kind: "run_queued",
      run: expect.objectContaining({ id: "wake-secondary" }),
    }));
    expect(transaction.queueImmediateRecoveryRun).not.toHaveBeenCalled();
  });
});

const ACTIVE_EXECUTION_RUN: WakeAdmissionActiveExecutionRun = {
  id: "active-run-1",
  agentId: "execution-agent",
  status: "running",
  contextSnapshot: { taskKey: "issue-1" },
};

function admissionInput(
  overrides: Partial<AdmitWakeBehindIssueExecutionInput> = {},
): AdmitWakeBehindIssueExecutionInput {
  return {
    companyId: "company-1",
    issueId: "issue-1",
    agentId: "wake-agent",
    agentNameKey: "codexcoder",
    issueExecutionAgentNameKey: null,
    activeExecutionRun: ACTIVE_EXECUTION_RUN,
    liveRunExecutions: { has: () => true },
    wakeCommentId: null,
    forceFreshSession: false,
    contextSnapshot: { wakeReason: "issue_commented" },
    source: "on_demand",
    triggerDetail: null,
    payload: { issueId: "issue-1" },
    requestedByActorType: "user",
    requestedByActorId: "user-1",
    idempotencyKey: null,
    ...overrides,
  };
}

function createFakeAdmissionReader(overrides: Partial<WakeAdmissionReader> = {}): WakeAdmissionReader {
  return {
    isSameExecutionAgent: vi.fn(async () => true),
    matchesActiveWakeActor: vi.fn(async () => true),
    findExistingDeferredWake: vi.fn(async () => null),
    ...overrides,
  };
}

function createFakeAdmissionWriter(overrides: Partial<WakeAdmissionWriter> = {}): WakeAdmissionWriter {
  return {
    coalesceIntoActiveExecutionRun: vi.fn(async () => ({ id: "merged-run-1" })),
    mergeIntoExistingDeferredWake: vi.fn(async () => {}),
    insertNewDeferredWake: vi.fn(async () => {}),
    ...overrides,
  };
}

// Test doubles for the four heartbeat.ts decision helpers the module
// receives as a port. The defaults mirror the real helpers' behaviour for
// the plain wake in `admissionInput()`: no comment id, no forced fresh
// session, and a live coalesce target when `liveRunExecutions.has` says so.
function createFakeAdmissionHelpers(
  overrides: Partial<WakeAdmissionHeartbeatHelpers> = {},
): WakeAdmissionHeartbeatHelpers {
  return {
    filterZombieCoalesceTarget: vi.fn((target, liveRunExecutions) =>
      target && liveRunExecutions.has(target.id) ? target : null,
    ),
    mergeCoalescedContextSnapshot: vi.fn((existingRaw, incoming) => ({
      ...(existingRaw && typeof existingRaw === "object" ? (existingRaw as Record<string, unknown>) : {}),
      ...incoming,
    })),
    shouldDeferFollowupWakeForSameIssue: vi.fn(() => false),
    shouldQueueFollowupForRunningIssueWake: vi.fn(() => false),
    ...overrides,
  };
}

describe("admitWakeBehindIssueExecution", () => {
  it.each(["running", "queued"])(
    "keeps a dedicated durable continuation separate from a %s execution and an existing deferred wake",
    async (status) => {
      const durableReceipt = {
        id: "dedicated-receipt",
        requestedAt: new Date("2026-09-10T00:00:00Z"),
      };
      const writer = createFakeAdmissionWriter();
      const reader = createFakeAdmissionReader({
        findExistingDeferredWake: vi.fn(async () => ({
          id: "unrelated-deferred-wake",
          payload: {},
          deferredContext: {},
          coalescedCount: 0,
        })),
      });
      const helpers = createFakeAdmissionHelpers();
      const admit = createAdmitWakeBehindIssueExecution({
        reader,
        writer,
        helpers,
      });
      const contextSnapshot = {
        issueId: "issue-1",
        externalChatContinuation: true,
        interactionId: "exact-interaction",
        sourceRunId: "exact-source-run",
      };

      const result = await admit(
        admissionInput({
          activeExecutionRun: { ...ACTIVE_EXECUTION_RUN, status },
          allowRunCoalescing: false,
          durableReceipt,
          contextSnapshot,
        }),
      );

      expect(result).toEqual({ kind: "deferred" });
      expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
      expect(reader.findExistingDeferredWake).not.toHaveBeenCalled();
      expect(writer.mergeIntoExistingDeferredWake).not.toHaveBeenCalled();
      expect(writer.insertNewDeferredWake).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          durableReceipt,
          payload: {
            issueId: "issue-1",
            _paperclipWakeContext: contextSnapshot,
          },
        }),
      );
    },
  );

  it.each(["incoming", "queued", "deferred"])("does not coalesce a %s interaction with comments", async (location) => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader({
      isSameExecutionAgent: vi.fn(async () => location !== "deferred"),
      findExistingDeferredWake: vi.fn(async () => location === "deferred" ? {
        id: "existing", payload: { interactionId: "approval" },
        deferredContext: {}, coalescedCount: 0,
      } : null),
    });
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers: createFakeAdmissionHelpers() });
    await admit(admissionInput({
      contextSnapshot: location === "incoming" ? { interactionId: "approval" } : {},
      activeExecutionRun: { ...ACTIVE_EXECUTION_RUN, status: "queued",
        contextSnapshot: location === "queued" ? { interactionId: "approval" } : {} },
    }));
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(writer.mergeIntoExistingDeferredWake).not.toHaveBeenCalled();
    expect(writer.insertNewDeferredWake).toHaveBeenCalledOnce();
  });

  it.each([
    { label: "another conversation's queued run", active: "conversation-a", incoming: "conversation-b", coalesces: false },
    { label: "the same conversation's queued run", active: "conversation-a", incoming: "conversation-a", coalesces: true },
    { label: "a queued run without a conversation", active: undefined, incoming: "conversation-b", coalesces: true },
    { label: "a conversation's queued run from a non-chat wake", active: "conversation-a", incoming: undefined, coalesces: true },
  ])("coalesces a chat reply into $label only when one conversation is attested", async ({ active, incoming, coalesces }) => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers: createFakeAdmissionHelpers() });
    await admit(admissionInput({
      contextSnapshot: incoming ? { chatConversationId: incoming } : {},
      activeExecutionRun: { ...ACTIVE_EXECUTION_RUN, status: "queued",
        contextSnapshot: active ? { chatConversationId: active } : {} },
    }));
    expect(writer.coalesceIntoActiveExecutionRun).toHaveBeenCalledTimes(coalesces ? 1 : 0);
    if (!coalesces) {
      // The separated reply still merges with its own conversation's deferred wake.
      expect(reader.findExistingDeferredWake).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ chatConversationId: incoming }));
      expect(writer.insertNewDeferredWake).toHaveBeenCalledOnce();
    }
  });

  it("partitions durable admission by the exact actor before considering a deferred merge", async () => {
    const durableReceipt = {
      id: "other-actor-receipt",
      requestedAt: new Date("2026-09-10T00:00:00Z"),
    };
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader({
      matchesActiveWakeActor: vi.fn(async () => false),
    });
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({
      reader,
      writer,
      helpers,
    });

    const result = await admit(
      admissionInput({
        activeExecutionRun: {
          ...ACTIVE_EXECUTION_RUN,
          wakeupRequestId: "active-wake",
        },
        durableReceipt,
        requestedByActorType: "user",
        requestedByActorId: "other-user",
      }),
    );

    expect(result).toEqual({ kind: "deferred" });
    expect(reader.matchesActiveWakeActor).toHaveBeenCalledExactlyOnceWith(
      {
        companyId: "company-1",
        wakeupRequestId: "active-wake",
        requestedByActorType: "user",
        requestedByActorId: "other-user",
      },
    );
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(reader.findExistingDeferredWake).toHaveBeenCalledExactlyOnceWith(
      {
        companyId: "company-1",
        agentId: "wake-agent",
        issueId: "issue-1",
        chatConversationId: null,
        durableActor: { type: "user", id: "other-user" },
      },
    );
    expect(writer.insertNewDeferredWake).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ durableReceipt }),
    );
  });

  it("retains the durable receipt when the exact actor coalesces into the active execution", async () => {
    const durableReceipt = {
      id: "coalesced-receipt",
      requestedAt: new Date("2026-09-10T00:00:00Z"),
    };
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader();
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({
      reader,
      writer,
      helpers,
    });

    const result = await admit(
      admissionInput({
        activeExecutionRun: {
          ...ACTIVE_EXECUTION_RUN,
          wakeupRequestId: "active-wake",
        },
        durableReceipt,
      }),
    );

    expect(result).toEqual({ kind: "coalesced", run: { id: "merged-run-1" } });
    expect(reader.matchesActiveWakeActor).toHaveBeenCalledExactlyOnceWith(
      {
        companyId: "company-1",
        wakeupRequestId: "active-wake",
        requestedByActorType: "user",
        requestedByActorId: "user-1",
      },
    );
    expect(
      writer.coalesceIntoActiveExecutionRun,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ durableReceipt }),
    );
    expect(reader.findExistingDeferredWake).not.toHaveBeenCalled();
  });

  it("retains an independent receipt when durable input merges into an existing deferred wake", async () => {
    const durableReceipt = {
      id: "merged-deferred-receipt",
      requestedAt: new Date("2026-09-10T00:00:00Z"),
    };
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader({
      isSameExecutionAgent: vi.fn(async () => false),
      findExistingDeferredWake: vi.fn(async () => ({
        id: "existing-deferred-wake",
        runId: "existing-deferred-run",
        payload: { issueId: "issue-1", preserved: true },
        deferredContext: { preservedContext: true },
        coalescedCount: 2,
      })),
    });
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({
      reader,
      writer,
      helpers,
    });

    const result = await admit(
      admissionInput({
        durableReceipt,
        reason: "question_response",
        idempotencyKey: "exact-receipt-key",
      }),
    );

    expect(result).toEqual({ kind: "deferred" });
    expect(
      writer.mergeIntoExistingDeferredWake,
    ).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        existingDeferredWakeId: "existing-deferred-wake",
        nextCoalescedCount: 3,
        mergedPayload: {
          issueId: "issue-1",
          preserved: true,
          _paperclipWakeContext: {
            preservedContext: true,
            wakeReason: "issue_commented",
          },
        },
        coalescedReceipt: {
          ...durableReceipt,
          agentId: "wake-agent",
          source: "on_demand",
          triggerDetail: null,
          reason: "question_response",
          payload: {
            issueId: "issue-1",
            coalescedIntoWakeupRequestId: "existing-deferred-wake",
          },
          requestedByActorType: "user",
          requestedByActorId: "user-1",
          idempotencyKey: "exact-receipt-key",
          runId: "existing-deferred-run",
        },
      }),
    );
    expect(writer.insertNewDeferredWake).not.toHaveBeenCalled();
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
  });

  it("records an ordinary merged comment under its own actor without requiring durable receipt identity", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader({ findExistingDeferredWake: vi.fn(async () => ({
      id: "existing-deferred-wake", runId: null, payload: { issueId: "issue-1" }, deferredContext: {}, coalescedCount: 1,
    })) });
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer,
      helpers: createFakeAdmissionHelpers({ shouldDeferFollowupWakeForSameIssue: vi.fn(() => true) }) });
    await expect(admit(admissionInput({ wakeCommentId: "second-comment", requestedByActorId: "second-user",
      payload: { commentId: "second-comment", coalescedIntoWakeupRequestId: "forged-target" },
    }))).resolves.toEqual({ kind: "deferred" });
    const input = vi.mocked(writer.mergeIntoExistingDeferredWake).mock.calls[0][0];
    expect(input.coalescedReceipt).toEqual({ agentId: "wake-agent", source: "on_demand", triggerDetail: null,
      reason: null, payload: { issueId: "issue-1", commentId: "second-comment", coalescedIntoWakeupRequestId: "existing-deferred-wake" },
      requestedByActorType: "user", requestedByActorId: "second-user", idempotencyKey: null, runId: null });
    expect(input.coalescedReceipt).not.toHaveProperty("id");
    expect(input.coalescedReceipt).not.toHaveProperty("requestedAt");
    expect(reader.matchesActiveWakeActor).not.toHaveBeenCalled();
  });

  it("binds authoritative issue scope when durable merged input omits it from payload", async () => {
    const writer = createFakeAdmissionWriter();
    const durableReceipt = { id: "own-request", requestedAt: new Date("2026-09-10T00:00:00Z") };
    const admit = createAdmitWakeBehindIssueExecution({ writer,
      reader: createFakeAdmissionReader({ findExistingDeferredWake: vi.fn(async () => ({
        id: "saved-wake", runId: null, payload: { issueId: "issue-1" }, deferredContext: {}, coalescedCount: 0,
      })) }), helpers: createFakeAdmissionHelpers({ shouldDeferFollowupWakeForSameIssue: vi.fn(() => true) }) });
    await admit(admissionInput({ durableReceipt, payload: { text: "saved input" } }));
    expect(vi.mocked(writer.mergeIntoExistingDeferredWake).mock.calls[0][0].coalescedReceipt).toEqual(expect.objectContaining({
      ...durableReceipt, payload: { text: "saved input", issueId: "issue-1", coalescedIntoWakeupRequestId: "saved-wake" },
    }));
  });

  it.each(["agent", "system"])("does not create a user-comment authority receipt for an ordinary %s merge", async actor => {
    const writer = createFakeAdmissionWriter();
    const admit = createAdmitWakeBehindIssueExecution({ writer,
      reader: createFakeAdmissionReader({ findExistingDeferredWake: vi.fn(async () => ({
        id: "existing-deferred-wake", runId: null, payload: { issueId: "issue-1" }, deferredContext: {}, coalescedCount: 1,
      })) }), helpers: createFakeAdmissionHelpers({ shouldDeferFollowupWakeForSameIssue: vi.fn(() => true) }) });
    await admit(admissionInput({ wakeCommentId: "second-comment", requestedByActorType: actor }));
    expect(vi.mocked(writer.mergeIntoExistingDeferredWake).mock.calls[0][0]).not.toHaveProperty("coalescedReceipt");
  });

  it("gives manual input its own run boundary even when the active receipt has the same requester", async () => {
    const writer = createFakeAdmissionWriter();
    const admit = createAdmitWakeBehindIssueExecution({
      reader: createFakeAdmissionReader(), writer, helpers: createFakeAdmissionHelpers(),
    });
    expect(await admit(admissionInput({ payload: { issueId: "issue-1", manualUserWake: true } })))
      .toEqual({ kind: "deferred" });
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(writer.insertNewDeferredWake).toHaveBeenCalledTimes(1);
  });

  it("keeps ordinary non-durable coalescing independent of durable actor lookup", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader({
      matchesActiveWakeActor: vi.fn(async () => false),
    });
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({
      reader,
      writer,
      helpers,
    });

    expect(await admit(admissionInput())).toEqual({
      kind: "coalesced",
      run: { id: "merged-run-1" },
    });
    expect(reader.matchesActiveWakeActor).not.toHaveBeenCalled();
    expect(writer.coalesceIntoActiveExecutionRun).toHaveBeenCalledTimes(1);
  });

  it("returns the coalesce outcome and calls the writer one time when the same agent's run absorbs the wake", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader();
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers });

    const result = await admit(admissionInput());

    expect(result).toEqual({ kind: "coalesced", run: { id: "merged-run-1" } });
    expect(writer.coalesceIntoActiveExecutionRun).toHaveBeenCalledTimes(1);
    expect(writer.mergeIntoExistingDeferredWake).not.toHaveBeenCalled();
    expect(writer.insertNewDeferredWake).not.toHaveBeenCalled();
  });

  it("never reads for an existing deferred wake on the coalesce path", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader();
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers });

    const result = await admit(admissionInput());

    expect(result.kind).toBe("coalesced");
    expect(reader.findExistingDeferredWake).not.toHaveBeenCalled();
  });

  it("retains incoming receipt authority when the locked coalesce target has changed", async () => {
    const writer = createFakeAdmissionWriter({ coalesceIntoActiveExecutionRun: vi.fn(async () => null) });
    const reader = createFakeAdmissionReader();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers: createFakeAdmissionHelpers() });
    const durableReceipt = { id: "incoming-source", requestedAt: new Date("2026-11-04T00:00:00Z") };
    expect(await admit(admissionInput({ durableReceipt, wakeCommentId: "new-comment",
      contextSnapshot: { issueId: "issue-1", wakeCommentId: "new-comment" }, payload: { issueId: "issue-1", commentId: "new-comment" },
    }))).toEqual({ kind: "deferred" });
    expect(writer.insertNewDeferredWake).toHaveBeenCalledWith(expect.objectContaining({
      companyId: "company-1", agentId: "wake-agent", durableReceipt,
      requestedByActorType: "user", requestedByActorId: "user-1",
      payload: expect.objectContaining({ issueId: "issue-1", commentId: "new-comment" }),
    }));
    expect(writer.mergeIntoExistingDeferredWake).not.toHaveBeenCalled();
  });

  it("merges into the existing deferred wake when the policy returns a merge target", async () => {
    const mergeIntoExistingDeferredWake = vi.fn(
      async (_input: Parameters<WakeAdmissionWriter["mergeIntoExistingDeferredWake"]>[0]) => {},
    );
    const writer = createFakeAdmissionWriter({ mergeIntoExistingDeferredWake });
    const reader = createFakeAdmissionReader({
      isSameExecutionAgent: vi.fn(async () => false),
      findExistingDeferredWake: vi.fn(async () => ({
        id: "deferred-1",
        payload: { issueId: "issue-1", foo: "bar" },
        deferredContext: { wakeReason: "issue_commented" },
        coalescedCount: 2,
      })),
    });
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers });

    const result = await admit(admissionInput());

    expect(result).toEqual({ kind: "deferred" });
    expect(mergeIntoExistingDeferredWake).toHaveBeenCalledTimes(1);
    const call = mergeIntoExistingDeferredWake.mock.calls[0]![0];
    expect(call.existingDeferredWakeId).toBe("deferred-1");
    expect(call.nextCoalescedCount).toBe(3);
    expect(call.mergedPayload.foo).toBe("bar");
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(writer.insertNewDeferredWake).not.toHaveBeenCalled();
  });

  it("inserts a new deferred wake when a different agent holds the lock and none is queued yet", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader({ isSameExecutionAgent: vi.fn(async () => false) });
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers });

    const result = await admit(admissionInput());

    expect(result).toEqual({ kind: "deferred" });
    expect(writer.insertNewDeferredWake).toHaveBeenCalledTimes(1);
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(writer.mergeIntoExistingDeferredWake).not.toHaveBeenCalled();
  });

  it("proceeds, and never reads for an existing deferred wake, when the zombie-run filter leaves no live coalesce target", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader();
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers });

    const result = await admit(admissionInput({ liveRunExecutions: { has: () => false } }));

    expect(result).toEqual({ kind: "proceed" });
    expect(reader.findExistingDeferredWake).not.toHaveBeenCalled();
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(writer.mergeIntoExistingDeferredWake).not.toHaveBeenCalled();
    expect(writer.insertNewDeferredWake).not.toHaveBeenCalled();
  });

  it("defers instead of coalescing when the active execution run is scoped to a different issue", async () => {
    const writer = createFakeAdmissionWriter();
    const reader = createFakeAdmissionReader();
    const helpers = createFakeAdmissionHelpers();
    const admit = createAdmitWakeBehindIssueExecution({ reader, writer, helpers });

    const result = await admit(admissionInput({
      issueId: "issue-b",
      activeExecutionRun: {
        id: "run-issue-a",
        agentId: "wake-agent",
        status: "running",
        issueId: "issue-a",
        contextSnapshot: {
          issueId: "issue-a",
          taskId: "issue-a",
          wakeCommentId: "comment-on-issue-a",
        },
      },
      contextSnapshot: {
        issueId: "issue-b",
        taskId: "issue-b",
        wakeReason: "issue_assigned",
        source: "issue.assigned_work_invariant",
      },
      payload: { issueId: "issue-b", mutation: "assigned_work_invariant" },
      wakeCommentId: null,
    }));

    expect(result).toEqual({ kind: "deferred" });
    expect(writer.coalesceIntoActiveExecutionRun).not.toHaveBeenCalled();
    expect(writer.insertNewDeferredWake).toHaveBeenCalledTimes(1);
    expect(writer.insertNewDeferredWake).toHaveBeenCalledWith(expect.objectContaining({
      payload: expect.objectContaining({ issueId: "issue-b" }),
    }));
  });
});
