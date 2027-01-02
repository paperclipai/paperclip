import { describe, expect, it } from "vitest";
import type { IssueCommentMetadata } from "@paperclipai/shared";
import {
  dispositionRetryUnavailableReason,
  readDispositionRecoverySnapshot,
  type DispositionRecoveryAction,
  type DispositionRecoveryContextValue,
} from "./DispositionRecoveryNotice";

function makeMetadata(sourceRunId: string, actionId: string): IssueCommentMetadata {
  return {
    version: 1,
    sourceRunId,
    sections: [
      {
        title: "Recovery",
        rows: [
          {
            type: "key_value",
            label: "Action ID",
            value: actionId,
          },
        ],
      },
    ],
  };
}

function makeReviewPathAction(overrides: Partial<DispositionRecoveryAction> = {}): DispositionRecoveryAction {
  return {
    id: "action-review-path",
    status: "active",
    kind: "missing_disposition",
    ownerType: "board",
    returnOwnerAgentId: "reviewer-1",
    wakePolicy: { type: "board_escalation" },
    cause: "issue_review_path_lost",
    attemptCount: 2,
    maxAttempts: 2,
    evidence: {
      correctiveRunId: "run-corrective-1",
      terminalReason: "issue_review_path_lost",
      sourceAttemptCount: 2,
      sourceMaxAttempts: 2,
    },
    ...overrides,
  };
}

function makeContext(
  action: DispositionRecoveryAction,
  overrides: Partial<DispositionRecoveryContextValue> = {},
): DispositionRecoveryContextValue {
  return {
    issue: {
      status: "blocked",
      assigneeAgentId: "reviewer-1",
      executionRunId: null,
      checkoutRunId: null,
      executionState: null,
      blockedBy: [],
      activeRecoveryAction: action,
    },
    agentMap: new Map([["reviewer-1", { name: "Reviewer", status: "idle" }]]),
    onRetry: async () => {},
    ...overrides,
  };
}

describe("readDispositionRecoverySnapshot", () => {
  it("recognizes review-path missing_disposition matched via evidence.correctiveRunId", () => {
    const action = makeReviewPathAction();
    const metadata = makeMetadata("run-corrective-1", "action-review-path");
    expect(readDispositionRecoverySnapshot(metadata, action)).toEqual({
      kind: "disposition_repair_escalated",
      actionId: "action-review-path",
      attemptCount: 2,
      maxAttempts: 2,
      reason: "issue_review_path_lost",
      assigneeAgentId: "reviewer-1",
    });
  });

  it("recognizes successful-run handoff missing_disposition with maxAttempts null", () => {
    const action: DispositionRecoveryAction = {
      id: "action-handoff",
      status: "active",
      kind: "missing_disposition",
      ownerType: "board",
      returnOwnerAgentId: "agent-1",
      wakePolicy: { type: "board_escalation" },
      cause: "successful_run_missing_state",
      attemptCount: 3,
      maxAttempts: null,
      evidence: {
        latestRunId: "run-handoff-1",
      },
    };
    const metadata = makeMetadata("run-handoff-1", "action-handoff");
    expect(readDispositionRecoverySnapshot(metadata, action)).toEqual({
      kind: "disposition_repair_escalated",
      actionId: "action-handoff",
      attemptCount: 3,
      maxAttempts: 3,
      reason: "successful_run_missing_state",
      assigneeAgentId: "agent-1",
    });
  });

  it("rejects missing_disposition when ownerType is not board", () => {
    const action = makeReviewPathAction({ ownerType: "agent" });
    const metadata = makeMetadata("run-corrective-1", "action-review-path");
    expect(readDispositionRecoverySnapshot(metadata, action)).toBeNull();
  });

  it("rejects missing_disposition when wakePolicy type is not board_escalation", () => {
    const action = makeReviewPathAction({ wakePolicy: { type: "automatic_retry" } });
    const metadata = makeMetadata("run-corrective-1", "action-review-path");
    expect(readDispositionRecoverySnapshot(metadata, action)).toBeNull();
  });

  it("rejects missing_disposition when sourceRunId does not match evidence run IDs", () => {
    const action = makeReviewPathAction();
    const metadata = makeMetadata("run-other", "action-review-path");
    expect(readDispositionRecoverySnapshot(metadata, action)).toBeNull();
  });

  it("rejects missing_disposition when no key_value row matches action id", () => {
    const action = makeReviewPathAction();
    const metadata = makeMetadata("run-corrective-1", "different-action");
    expect(readDispositionRecoverySnapshot(metadata, action)).toBeNull();
  });

  it("preserves legacy deliberate_wait_without_target matching", () => {
    const action: DispositionRecoveryAction = {
      id: "action-legacy",
      status: "active",
      kind: "deliberate_wait_without_target",
      ownerType: "board",
      returnOwnerAgentId: "agent-legacy",
      wakePolicy: { type: "board_escalation" },
      evidence: {
        latestRunId: "run-legacy",
        terminalReason: "unchanged_source_state_exhausted",
        sourceAttemptCount: 2,
        sourceMaxAttempts: 2,
      },
    };
    const metadata = makeMetadata("run-legacy", "action-legacy");
    expect(readDispositionRecoverySnapshot(metadata, action)).toEqual({
      kind: "disposition_repair_escalated",
      actionId: "action-legacy",
      attemptCount: 2,
      maxAttempts: 2,
      reason: "unchanged_source_state_exhausted",
      assigneeAgentId: "agent-legacy",
    });
  });
});

describe("dispositionRetryUnavailableReason", () => {
  const snapshot = {
    kind: "disposition_repair_escalated" as const,
    actionId: "action-review-path",
    attemptCount: 2,
    maxAttempts: 2,
    reason: "issue_review_path_lost",
    assigneeAgentId: "reviewer-1",
  };

  it("allows retrying an active board-escalated missing_disposition action", () => {
    expect(dispositionRetryUnavailableReason(snapshot, makeContext(makeReviewPathAction()))).toBeNull();
  });

  it("rejects when ownerType is not board", () => {
    const context = makeContext(makeReviewPathAction({ ownerType: "agent" }));
    expect(dispositionRetryUnavailableReason(snapshot, context)).toBe(
      "The task’s recovery state has changed. Refresh to see the current action.",
    );
  });

  it("rejects when wakePolicy type is not board_escalation", () => {
    const context = makeContext(makeReviewPathAction({ wakePolicy: { type: "automatic_retry" } }));
    expect(dispositionRetryUnavailableReason(snapshot, context)).toBe(
      "The task’s recovery state has changed. Refresh to see the current action.",
    );
  });

  it("rejects when assigned agent changed", () => {
    const action = makeReviewPathAction();
    const context = makeContext(action, {
      issue: {
        ...makeContext(action).issue,
        assigneeAgentId: "other-agent",
      },
    });
    expect(dispositionRetryUnavailableReason(snapshot, context)).toBe(
      "The assigned agent has changed. Review the task before retrying.",
    );
  });

  it("rejects when there is a pending interaction", () => {
    const context = makeContext(makeReviewPathAction(), { hasPendingInteraction: true });
    expect(dispositionRetryUnavailableReason(snapshot, context)).toBe(
      "Respond to the pending question or confirmation before retrying.",
    );
  });
});
