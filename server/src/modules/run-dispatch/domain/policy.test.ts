import { describe, expect, it } from "vitest";
import {
  decideQueuedRunStaleness,
  decideScheduledRetryGate,
  type QueuedRunFacts,
  type ReviewParticipantFacts,
  type ScheduledRetryFacts,
} from "./policy.js";

const NOW = new Date("2026-01-01T00:00:00.000Z");

const NO_PARTICIPANT: ReviewParticipantFacts = {
  isInReview: false,
  hasParticipant: false,
  participantIsAgent: false,
  participantAgentId: null,
  currentStageType: null,
  currentParticipant: null,
};

function baseGateFacts(): ScheduledRetryFacts {
  return {
    runId: "run-1",
    runAgentId: "agent-1",
    issueId: "issue-1",
    retryReasonKind: "other",
    enforceIssueExecutionLock: false,
    budgetBlock: null,
    agentInvokable: true,
    agentInvokabilityDetails: {},
    agentInvokabilityInvalidOrgChain: false,
    heartbeatWakeOnDemandEnabled: true,
    issueFound: true,
    issueStatus: "in_progress",
    issueAssigneeAgentId: "agent-1",
    issueExecutionRunId: "run-1",
    isNonAssigneeWorkspaceBusyRetry: false,
    isPendingInteractionWakeOrigin: false,
    isAddressedPendingInteractionWake: false,
    reviewParticipant: NO_PARTICIPANT,
    activePauseHold: null,
    dependenciesBlocked: null,
    dispositionRepair: null,
  };
}

function baseStalenessFacts(): QueuedRunFacts {
  return {
    runId: "run-1",
    runAgentId: "agent-1",
    issueId: "issue-1",
    retryReasonKind: "other",
    issueFound: true,
    issueStatus: "in_progress",
    issueAssigneeAgentId: "agent-1",
    issueExecutionRunId: "run-1",
    isResolvedInteractionContinuation: false,
    isInteractionWake: false,
    isAuthorizedSourceScopedRecovery: false,
    isNonAssigneeWorkspaceBusyRetry: false,
    isPendingInteractionWakeOrigin: false,
    isAddressedPendingInteractionWake: false,
    resumeIntent: false,
    wakeCommentIdPresent: false,
    continuationParkApplies: false,
    continuationParksExecutor: false,
    continuationSummaryBody: null,
    wakeReason: null,
    retryReason: null,
    reviewParticipant: NO_PARTICIPANT,
  };
}

describe("decideScheduledRetryGate", () => {
  it("allows the current reviewer and rejects a replaced participant", () => {
    const facts: ScheduledRetryFacts = {
      ...baseGateFacts(), issueStatus: "in_review", issueAssigneeAgentId: "implementor",
      reviewParticipant: { isInReview: true, hasParticipant: true, participantIsAgent: true,
        participantAgentId: "agent-1", currentStageType: "review", currentParticipant: { type: "agent", agentId: "agent-1" } },
    };
    expect(decideScheduledRetryGate(facts, NOW)).toEqual({ allowed: true });
    expect(decideScheduledRetryGate({ ...facts, reviewParticipant: { ...facts.reviewParticipant, participantAgentId: "new-reviewer" } }, NOW))
      .toMatchObject({ allowed: false, errorCode: "issue_reassigned" });
    expect(decideScheduledRetryGate({ ...facts, reviewParticipant: NO_PARTICIPANT }, NOW))
      .toMatchObject({ allowed: false, errorCode: "issue_reassigned" });
  });

  it("allows a run with no issueId before any issue check runs", () => {
    const facts = { ...baseGateFacts(), issueId: null, issueFound: false };
    expect(decideScheduledRetryGate(facts, NOW)).toEqual({ allowed: true });
  });

  it("allows a run when every rule passes", () => {
    expect(decideScheduledRetryGate(baseGateFacts(), NOW)).toEqual({
      allowed: true,
    });
  });

  it.each([
    {
      name: "budget_blocked",
      overrides: {
        budgetBlock: { reason: "over budget", scopeType: "company", scopeId: "co-1" },
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "budget_blocked",
    },
    {
      name: "agent_not_invokable",
      overrides: { agentInvokable: false } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "agent_not_invokable",
    },
    {
      name: "heartbeat_wake_on_demand_disabled",
      overrides: {
        heartbeatWakeOnDemandEnabled: false,
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "heartbeat_wake_on_demand_disabled",
    },
    {
      name: "issue_not_found",
      overrides: { issueFound: false } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_not_found",
    },
    {
      name: "issue_reassigned",
      overrides: {
        issueAssigneeAgentId: "agent-2",
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_reassigned",
    },
    {
      name: "issue_cancelled",
      overrides: { issueStatus: "cancelled" } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_cancelled",
    },
    {
      name: "issue_terminal_status (done)",
      overrides: { issueStatus: "done" } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_terminal_status",
    },
    {
      name: "issue_not_in_progress",
      overrides: {
        retryReasonKind: "max_turn_continuation",
        issueStatus: "todo",
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_not_in_progress",
    },
    {
      name: "issue_execution_lock_changed",
      overrides: {
        retryReasonKind: "max_turn_continuation",
        enforceIssueExecutionLock: true,
        issueExecutionRunId: "run-2",
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_execution_lock_changed",
    },
    {
      name: "issue_review_participant_changed",
      overrides: {
        issueStatus: "in_review",
        reviewParticipant: {
          isInReview: true,
          hasParticipant: true,
          participantIsAgent: true,
          participantAgentId: "agent-2",
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: "agent-2" },
        },
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_review_participant_changed",
    },
    {
      name: "issue_paused",
      overrides: {
        activePauseHold: { holdId: "hold-1", rootIssueId: "issue-root" },
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_paused",
    },
    {
      name: "issue_dependencies_blocked",
      overrides: {
        dependenciesBlocked: {
          unresolvedBlockerIssueIds: ["issue-2"],
          unresolvedBlockerCount: 1,
        },
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_dependencies_blocked",
    },
    {
      name: "issue_disposition_repair_superseded (fingerprint mismatch)",
      overrides: {
        retryReasonKind: "disposition_repair",
        dispositionRepair: {
          expectedFingerprintPresent: true,
          fingerprintMatches: false,
          hasActiveExecutionPath: false,
          hasDurableWaitingPath: false,
          expectedFingerprint: "fp-old",
          currentFingerprint: "fp-new",
          durablePathReason: null,
        },
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_disposition_repair_superseded",
    },
    {
      name: "issue_disposition_repair_superseded (active execution path)",
      overrides: {
        retryReasonKind: "disposition_repair",
        dispositionRepair: {
          expectedFingerprintPresent: true,
          fingerprintMatches: true,
          hasActiveExecutionPath: true,
          hasDurableWaitingPath: false,
          expectedFingerprint: "fp-1",
          currentFingerprint: "fp-1",
          durablePathReason: null,
        },
      } satisfies Partial<ScheduledRetryFacts>,
      errorCode: "issue_disposition_repair_superseded",
    },
  ])("blocks with $errorCode", ({ overrides, errorCode }) => {
    const facts = { ...baseGateFacts(), ...overrides };
    const decision = decideScheduledRetryGate(facts, NOW);
    expect(decision.allowed).toBe(false);
    expect(decision).toMatchObject({ errorCode });
  });

  it("allows a disposition repair retry when the fingerprint matches and no other path is active", () => {
    const facts: ScheduledRetryFacts = {
      ...baseGateFacts(),
      retryReasonKind: "disposition_repair",
      dispositionRepair: {
        expectedFingerprintPresent: true,
        fingerprintMatches: true,
        hasActiveExecutionPath: false,
        hasDurableWaitingPath: false,
        expectedFingerprint: "fp-1",
        currentFingerprint: "fp-1",
        durablePathReason: null,
      },
    };
    expect(decideScheduledRetryGate(facts, NOW)).toEqual({ allowed: true });
  });

  it("allows a reassigned issue when the retry is a non-assignee workspace-busy retry", () => {
    const facts: ScheduledRetryFacts = {
      ...baseGateFacts(),
      issueAssigneeAgentId: "agent-2",
      isNonAssigneeWorkspaceBusyRetry: true,
    };
    expect(decideScheduledRetryGate(facts, NOW)).toEqual({ allowed: true });
  });

  it("allows a retry for a pending card addressed to this agent on another agent's issue", () => {
    const facts: ScheduledRetryFacts = {
      ...baseGateFacts(),
      issueAssigneeAgentId: "agent-2",
      isAddressedPendingInteractionWake: true,
    };
    expect(decideScheduledRetryGate(facts, NOW)).toEqual({ allowed: true });
  });

  it("still rejects a retried card wake when the card was answered, even as a non-assignee workspace-busy retry", () => {
    const facts: ScheduledRetryFacts = {
      ...baseGateFacts(),
      issueAssigneeAgentId: "agent-2",
      isPendingInteractionWakeOrigin: true,
      isAddressedPendingInteractionWake: false,
      isNonAssigneeWorkspaceBusyRetry: true,
    };
    expect(decideScheduledRetryGate(facts, NOW)).toMatchObject({ allowed: false, errorCode: "issue_reassigned" });
  });

  it("keeps the legacy missing-issue exception's precondition: issue_not_found is reported the same way for a non-max-turn retry as for a max-turn retry", () => {
    const nonMaxTurn = decideScheduledRetryGate(
      { ...baseGateFacts(), retryReasonKind: "other", issueFound: false },
      NOW,
    );
    const maxTurn = decideScheduledRetryGate(
      {
        ...baseGateFacts(),
        retryReasonKind: "max_turn_continuation",
        issueFound: false,
      },
      NOW,
    );
    expect(nonMaxTurn).toMatchObject({ allowed: false, errorCode: "issue_not_found" });
    expect(maxTurn).toMatchObject({ allowed: false, errorCode: "issue_not_found" });
  });
});

describe("decideQueuedRunStaleness", () => {
  it("continues a task its agent blocked to wait for the answered question", () => {
    const answer = { ...baseStalenessFacts(), isResolvedInteractionContinuation: true,
      issueStatus: "blocked", isAgentBlockingQuestionAnswer: true };
    expect(decideQueuedRunStaleness(answer, NOW)).toEqual({ stale: false });
    expect(decideQueuedRunStaleness({ ...answer, isAgentBlockingQuestionAnswer: false }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_not_in_progress" });
    expect(decideQueuedRunStaleness({ ...answer, issueAssigneeAgentId: "other-agent" }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_assignee_changed" });
    for (const issueStatus of ["backlog", "done", "cancelled"]) {
      expect(decideQueuedRunStaleness({ ...answer, issueStatus }, NOW)).toMatchObject({ stale: true });
    }
  });

  it("keeps a verified response bounded to a blocked task and its current assignee", () => {
    const response = { ...baseStalenessFacts(), isResolvedInteractionContinuation: true,
      issueStatus: "blocked", isDependencyBlockedInteractionResponse: true };
    expect(decideQueuedRunStaleness(response, NOW)).toEqual({ stale: false });
    expect(decideQueuedRunStaleness({ ...response, isDependencyBlockedInteractionResponse: false }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_not_in_progress" });
    expect(decideQueuedRunStaleness({ ...response, issueAssigneeAgentId: "other-agent" }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_assignee_changed" });
    for (const issueStatus of ["backlog", "todo", "done", "cancelled"]) {
      expect(decideQueuedRunStaleness({ ...response, issueStatus }, NOW)).toMatchObject({ stale: true });
    }
    expect(decideQueuedRunStaleness({ ...response, pendingResponse: "approval" }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_waiting_for_response" });
  });

  it("delivers a queued response to a reviewer only while the reviewer keeps the issue", () => {
    const reviewer: ReviewParticipantFacts = { isInReview: true, hasParticipant: true, participantIsAgent: true,
      participantAgentId: "agent-1", currentStageType: "review", currentParticipant: { type: "agent", agentId: "agent-1" } };
    const response = { ...baseStalenessFacts(), isResolvedInteractionContinuation: true,
      issueStatus: "in_review", reviewParticipant: reviewer };
    expect(decideQueuedRunStaleness(response, NOW)).toEqual({ stale: false });
    expect(decideQueuedRunStaleness({ ...response, issueAssigneeAgentId: "agent-2",
      reviewParticipant: { ...reviewer, participantAgentId: "agent-2", currentStageType: "approval",
        currentParticipant: { type: "agent", agentId: "agent-2" } } }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_assignee_changed" });
  });

  it("is not stale when every rule passes", () => {
    expect(decideQueuedRunStaleness(baseStalenessFacts(), NOW)).toEqual({
      stale: false,
    });
  });

  it.each([
    {
      name: "issue_not_found",
      overrides: { issueFound: false } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_not_found",
    },
    {
      name: "issue_assignee_changed (general ownership)",
      overrides: {
        issueAssigneeAgentId: "agent-2",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_assignee_changed",
    },
    {
      name: "issue_assignee_changed (resolved-interaction continuation)",
      overrides: {
        isResolvedInteractionContinuation: true,
        issueAssigneeAgentId: "agent-2",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_assignee_changed",
    },
    {
      name: "issue_not_in_progress (resolved-interaction continuation)",
      overrides: {
        isResolvedInteractionContinuation: true,
        issueStatus: "todo",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_not_in_progress",
    },
    {
      name: "issue_not_in_progress (resolved-interaction continuation, unstarted answer on a non-todo task)",
      overrides: {
        isResolvedInteractionContinuation: true,
        isUnstartedTaskQuestionAnswer: true,
        issueStatus: "backlog",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_not_in_progress",
    },
    {
      name: "issue_not_in_progress (max-turn continuation)",
      overrides: {
        retryReasonKind: "max_turn_continuation",
        issueStatus: "todo",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_not_in_progress",
    },
    {
      name: "issue_terminal_status",
      overrides: { issueStatus: "done" } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_terminal_status",
    },
    {
      name: "issue_execution_lock_changed",
      overrides: {
        retryReasonKind: "max_turn_continuation",
        issueExecutionRunId: "run-2",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_execution_lock_changed",
    },
    {
      name: "issue_review_participant_changed",
      overrides: {
        issueStatus: "in_review",
        reviewParticipant: {
          isInReview: true,
          hasParticipant: true,
          participantIsAgent: true,
          participantAgentId: "agent-2",
          currentStageType: "review",
          currentParticipant: { type: "agent", agentId: "agent-2" },
        },
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_review_participant_changed",
    },
    {
      name: "issue_continuation_waiting_on_review (parked-summary case)",
      overrides: {
        continuationParkApplies: true,
        continuationParksExecutor: true,
        continuationSummaryBody: "Waiting for reviewer approval before continuing.",
        wakeReason: "issue_continuation_needed",
      } satisfies Partial<QueuedRunFacts>,
      errorCode: "issue_continuation_waiting_on_review",
    },
  ])("cancels with $errorCode", ({ overrides, errorCode }) => {
    const facts = { ...baseStalenessFacts(), ...overrides };
    const decision = decideQueuedRunStaleness(facts, NOW);
    expect(decision.stale).toBe(true);
    expect(decision).toMatchObject({ errorCode });
  });

  describe.each([
    { name: "resolved connection", isResolvedInteractionContinuation: true, wakeReason: "issue_interaction_resolved" },
    { name: "tool snapshot refresh", isResolvedInteractionContinuation: false, wakeReason: "connection_tools_updated" },
  ])("$name continuation", ({ isResolvedInteractionContinuation, wakeReason }) => {
    const connectionFacts = (): QueuedRunFacts => ({
      ...baseStalenessFacts(),
      isConnectionContinuation: true,
      isResolvedInteractionContinuation,
      wakeReason,
      issueStatus: "in_review",
      reviewParticipant: { ...NO_PARTICIPANT, isInReview: true },
    });

    it("continues an owned task waiting in review after connection access becomes ready", () => {
      expect(decideQueuedRunStaleness(connectionFacts(), NOW)).toEqual({ stale: false });
    });

    it.each(["done", "cancelled", "todo", "backlog", "blocked"])("rejects a task in %s", (issueStatus) => {
      expect(decideQueuedRunStaleness({ ...connectionFacts(), issueStatus }, NOW)).toMatchObject({
        stale: true,
        errorCode: "issue_not_in_progress",
      });
    });

    it("rejects a reassigned task even when an interaction wake normally bypasses ownership", () => {
      expect(decideQueuedRunStaleness({
        ...connectionFacts(),
        issueAssigneeAgentId: "agent-2",
        isInteractionWake: true,
        wakeCommentIdPresent: true,
      }, NOW)).toMatchObject({ stale: true, errorCode: "issue_assignee_changed" });
    });
  });

  it("allows a resolved non-connection interaction to claim its review task", () => {
    expect(decideQueuedRunStaleness({
      ...baseStalenessFacts(),
      isResolvedInteractionContinuation: true,
      isConnectionContinuation: false,
      issueStatus: "in_review",
      reviewParticipant: { ...NO_PARTICIPANT, isInReview: true },
    }, NOW)).toEqual({ stale: false });
  });

  it("allows an answer to a question no run asked to start a todo task that has never started", () => {
    expect(decideQueuedRunStaleness({
      ...baseStalenessFacts(),
      isResolvedInteractionContinuation: true,
      isUnstartedTaskQuestionAnswer: true,
      issueStatus: "todo",
    }, NOW)).toEqual({ stale: false });
  });

  it("does not cancel a parked continuation summary when the classifier says it does not park the executor", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      continuationParkApplies: true,
      continuationParksExecutor: false,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toEqual({ stale: false });
  });

  it("allows a comment wake to bypass the ownership, terminal-status, and review-participant checks", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueAssigneeAgentId: "agent-1",
      isInteractionWake: true,
      wakeCommentIdPresent: true,
      issueStatus: "in_review",
      reviewParticipant: {
        isInReview: true,
        hasParticipant: true,
        participantIsAgent: true,
        participantAgentId: "agent-2",
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: "agent-2" },
      },
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toEqual({ stale: false });
  });

  it("allows resume intent to bypass a terminal status", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueStatus: "done",
      resumeIntent: true,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toEqual({ stale: false });
  });

  describe("completed onboarding handoff report", () => {
    const reportingFacts = (): QueuedRunFacts => ({
      ...baseStalenessFacts(), issueStatus: "done", wakeReason: "issue_children_completed",
      isCompletedOnboardingHandoffWake: true,
    });

    it("allows a verified child-completion report without reopening the parent", () => {
      expect(decideQueuedRunStaleness(reportingFacts(), NOW)).toEqual({ stale: false });
    });

    it.each([
      { overrides: { isCompletedOnboardingHandoffWake: false }, errorCode: "issue_terminal_status" },
      { overrides: { wakeReason: "issue_assigned" }, errorCode: "issue_terminal_status" },
      { overrides: { issueStatus: "cancelled" }, errorCode: "issue_terminal_status" },
      { overrides: { issueAssigneeAgentId: "agent-2" }, errorCode: "issue_assignee_changed" },
      { overrides: { retryReasonKind: "max_turn_continuation" as const }, errorCode: "issue_not_in_progress" },
    ])("preserves $errorCode guard with $overrides", ({ overrides, errorCode }) => {
      expect(decideQueuedRunStaleness({ ...reportingFacts(), ...overrides }, NOW))
        .toMatchObject({ stale: true, errorCode });
    });
  });

  describe("completed task timer delivery", () => {
    const timerFacts = (): QueuedRunFacts => ({
      ...baseStalenessFacts(), issueStatus: "done", wakeReason: "issue_timer_due",
      isAuthorizedIssueTimerWake: true,
    });

    it("allows a verified timer delivery on a done task without reopening it", () => {
      expect(decideQueuedRunStaleness(timerFacts(), NOW)).toEqual({ stale: false });
    });

    it.each([
      { overrides: { isAuthorizedIssueTimerWake: false }, errorCode: "issue_terminal_status" },
      { overrides: { wakeReason: "issue_assigned" }, errorCode: "issue_terminal_status" },
      { overrides: { issueStatus: "cancelled" }, errorCode: "issue_terminal_status" },
      { overrides: { issueAssigneeAgentId: "agent-2" }, errorCode: "issue_assignee_changed" },
    ])("preserves $errorCode guard with $overrides", ({ overrides, errorCode }) => {
      expect(decideQueuedRunStaleness({ ...timerFacts(), ...overrides }, NOW))
        .toMatchObject({ stale: true, errorCode });
    });
  });

  it("allows a non-assignee workspace-busy retry to bypass the ownership check", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueAssigneeAgentId: "agent-2",
      isNonAssigneeWorkspaceBusyRetry: true,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toEqual({ stale: false });
  });

  it("allows a pending card addressed to this agent to run on another agent's issue", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueAssigneeAgentId: "agent-2",
      isAddressedPendingInteractionWake: true,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toEqual({ stale: false });
  });

  it.each([
    { kind: "non-assignee workspace-busy retry", facts: { isNonAssigneeWorkspaceBusyRetry: true } },
    { kind: "interaction wake", facts: { isInteractionWake: true } },
    { kind: "authorized source-scoped recovery", facts: { isAuthorizedSourceScopedRecovery: true } },
  ])("still cancels a retried card wake when the card was answered, even as a $kind", ({ facts: other }) => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueAssigneeAgentId: "agent-2",
      isPendingInteractionWakeOrigin: true,
      isAddressedPendingInteractionWake: false,
      ...other,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toMatchObject({
      stale: true,
      errorCode: "issue_assignee_changed",
    });
  });

  it("still cancels a non-assignee pending-card wake when the addressee is not verified", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueAssigneeAgentId: "agent-2",
      isPendingInteractionWakeOrigin: true,
      isAddressedPendingInteractionWake: false,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toMatchObject({
      stale: true,
      errorCode: "issue_assignee_changed",
    });
  });

  it("allows an authorized source-scoped recovery to bypass the ownership check", () => {
    const facts: QueuedRunFacts = {
      ...baseStalenessFacts(),
      issueAssigneeAgentId: "agent-2",
      isAuthorizedSourceScopedRecovery: true,
    };
    expect(decideQueuedRunStaleness(facts, NOW)).toEqual({ stale: false });
  });
});

describe("native replacement execution authority", () => {
  it("rejects unresolved dependencies added after replacement promotion", () => {
    expect(decideQueuedRunStaleness({ ...baseStalenessFacts(), retryReasonKind: "native_safe_replacement",
      dependenciesBlocked: { unresolvedBlockerIssueIds: ["blocker"], unresolvedBlockerCount: 1 } }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_dependencies_blocked" });
    expect(decideQueuedRunStaleness({ ...baseStalenessFacts(), retryReasonKind: "native_safe_replacement", dependenciesBlocked: null }, NOW))
      .toEqual({ stale: false });
  });

  it("rejects a task blocked after safe replacement was scheduled", () => {
    expect(decideScheduledRetryGate({ ...baseGateFacts(), retryReasonKind: "native_safe_replacement", issueStatus: "blocked" }, NOW))
      .toMatchObject({ allowed: false, errorCode: "issue_blocked" });
    expect(decideQueuedRunStaleness({ ...baseStalenessFacts(), retryReasonKind: "native_safe_replacement", issueStatus: "blocked" }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_blocked" });
  });

  it.each([
    { issueExecutionRunId: "newer-run", issueCheckoutRunId: null },
    { issueExecutionRunId: null, issueCheckoutRunId: "newer-run" },
  ])("rejects another owner's lock at both retry gates: %j", (locks) => {
    expect(decideScheduledRetryGate({ ...baseGateFacts(), retryReasonKind: "native_safe_replacement", ...locks }, NOW))
      .toMatchObject({ allowed: false, errorCode: "issue_execution_lock_changed" });
    expect(decideQueuedRunStaleness({ ...baseStalenessFacts(), retryReasonKind: "native_safe_replacement", ...locks }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_execution_lock_changed" });
  });
  it.each([null, "run-1"])("allows vacant or already-owned replacement locks: %s", (owner) => {
    const locks = { issueExecutionRunId: owner, issueCheckoutRunId: owner };
    expect(decideScheduledRetryGate({ ...baseGateFacts(), retryReasonKind: "native_safe_replacement", ...locks }, NOW)).toEqual({ allowed: true });
    expect(decideQueuedRunStaleness({ ...baseStalenessFacts(), retryReasonKind: "native_safe_replacement", ...locks }, NOW)).toEqual({ stale: false });
  });
});


describe("AI subscription wait ownership", () => {
  it.each([null, "another-run"])("preserves assignee lock guards and admits only recorded non-assignee waits: %s", (issueExecutionRunId) => {
    const gate = {
      ...baseGateFacts(), retryReasonKind: "ai_connection_wait" as const,
      enforceIssueExecutionLock: true, issueExecutionRunId,
    };
    const queued = { ...baseStalenessFacts(), retryReasonKind: "ai_connection_wait" as const, issueExecutionRunId };
    expect(decideScheduledRetryGate(gate, NOW)).toMatchObject({ allowed: false, errorCode: "issue_execution_lock_changed" });
    expect(decideQueuedRunStaleness(queued, NOW)).toMatchObject({ stale: true, errorCode: "issue_execution_lock_changed" });
    const nonAssignee = { issueAssigneeAgentId: "another-agent", isNonAssigneeWorkspaceBusyRetry: true };
    expect(decideScheduledRetryGate({ ...gate, ...nonAssignee }, NOW)).toEqual({ allowed: true });
    expect(decideQueuedRunStaleness({ ...queued, ...nonAssignee }, NOW)).toEqual({ stale: false });
    expect(decideScheduledRetryGate({ ...gate, ...nonAssignee, retryReasonKind: "max_turn_continuation" }, NOW))
      .toMatchObject({ allowed: false, errorCode: "issue_execution_lock_changed" });
    expect(decideQueuedRunStaleness({ ...queued, ...nonAssignee, retryReasonKind: "max_turn_continuation" }, NOW))
      .toMatchObject({ stale: true, errorCode: "issue_execution_lock_changed" });
  });
});
