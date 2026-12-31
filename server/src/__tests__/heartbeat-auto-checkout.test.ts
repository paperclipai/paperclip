import { describe, expect, it } from "vitest";
import {
  autoCheckoutExpectedStatuses,
  shouldAutoCheckoutIssueForWake,
} from "../services/heartbeat.ts";

describe("shouldAutoCheckoutIssueForWake", () => {
  it.each([
    { issueAssigneeAgentId: "another-agent" }, { isDependencyReady: false },
    { issueStatus: "done" }, { issueStatus: "cancelled" },
    { contextSnapshot: {} }, { contextSnapshot: null }, { contextSnapshot: undefined },
    { contextSnapshot: { wakeReason: "issue_comment_mentioned" } },
    { contextSnapshot: { wakeReason: "source_scoped_recovery_action" } },
    { contextSnapshot: { wakeReason: "execution_resumed" } },
    { contextSnapshot: { wakeReason: "context_compaction", contextCompactionRequestId: "req-1" } },
  ])("does not grant an automatic checkout outside the eligible assigned wake: %j", override => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_assigned" }, issueStatus: "todo",
      issueAssigneeAgentId: "agent-1", isDependencyReady: true, agentId: "agent-1", ...override,
    })).toBe(false);
  });

  it("auto-checks out an assigned todo issue for an actionable wake", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_assigned" },
      issueStatus: "todo",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(true);
  });

  it.each(["todo", "backlog", "blocked", "in_progress"])(
    "auto-checks out an assigned %s issue for an actionable wake",
    issueStatus => {
      expect(shouldAutoCheckoutIssueForWake({
        contextSnapshot: { wakeReason: "issue_monitor_due" },
        issueStatus,
        issueAssigneeAgentId: "agent-1",
        isDependencyReady: true,
        agentId: "agent-1",
      })).toBe(true);
    },
  );

  it.each(["issue_commented", "issue_assigned"])(
    "claims a review issue when a %s wake starts new work on it",
    wakeReason => {
      expect(shouldAutoCheckoutIssueForWake({
        contextSnapshot: { wakeReason },
        issueStatus: "in_review",
        issueAssigneeAgentId: "agent-1",
        isDependencyReady: true,
        agentId: "agent-1",
      })).toBe(true);
    },
  );

  it.each(["issue_monitor_due", "issue_children_completed", "issue_blockers_resolved", "issue_comment_mentioned"])(
    "leaves a review issue in review for a %s wake",
    wakeReason => {
      expect(shouldAutoCheckoutIssueForWake({
        contextSnapshot: { wakeReason },
        issueStatus: "in_review",
        issueAssigneeAgentId: "agent-1",
        isDependencyReady: true,
        agentId: "agent-1",
      })).toBe(false);
    },
  );

  it.each(["issue_commented", "issue_assigned"])(
    "leaves a review issue in review for a %s wake that reports a lost review path",
    wakeReason => {
      expect(shouldAutoCheckoutIssueForWake({
        contextSnapshot: { wakeReason, reviewPathLost: true },
        issueStatus: "in_review",
        issueAssigneeAgentId: "agent-1",
        isDependencyReady: true,
        agentId: "agent-1",
      })).toBe(false);
    },
  );

  it.each(["chat:slack", "chat:slack:recovery"])(
    "leaves a review issue in review for a %s wake, so its reviewed chat binding is still checked",
    source => {
      expect(shouldAutoCheckoutIssueForWake({
        contextSnapshot: { wakeReason: "issue_commented", source },
        issueStatus: "in_review",
        issueAssigneeAgentId: "agent-1",
        isDependencyReady: true,
        agentId: "agent-1",
      })).toBe(false);
    },
  );

  it("leaves an idle review issue in review without an actionable wake", () => {
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: {},
      issueStatus: "in_review",
      issueAssigneeAgentId: "agent-1",
      isDependencyReady: true,
      agentId: "agent-1",
    })).toBe(false);
  });

  it("does not auto-checkout pending execution-review state even if the row status is todo", () => {
    const reviewerAgentId = "11111111-1111-4111-8111-111111111111";
    const coderAgentId = "22222222-2222-4222-8222-222222222222";
    expect(shouldAutoCheckoutIssueForWake({
      contextSnapshot: { wakeReason: "issue_recovery_action_restored" },
      issueStatus: "todo",
      issueAssigneeAgentId: reviewerAgentId,
      issueExecutionState: {
        status: "pending",
        currentStageId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        currentStageIndex: 0,
        currentStageType: "review",
        currentParticipant: { type: "agent", agentId: reviewerAgentId },
        returnAssignee: { type: "agent", agentId: coderAgentId },
        reviewRequest: null,
        completedStageIds: [],
        lastDecisionId: null,
        lastDecisionOutcome: null,
      },
      isDependencyReady: true,
      agentId: reviewerAgentId,
    })).toBe(false);
  });
});

describe("autoCheckoutExpectedStatuses", () => {
  it.each([
    [{ issueStatus: "todo", workspaceReconstructionActionId: undefined }, ["todo", "backlog", "blocked"]],
    [{ issueStatus: "in_review", workspaceReconstructionActionId: undefined }, ["todo", "backlog", "blocked", "in_review"]],
    [{ issueStatus: "in_review", workspaceReconstructionActionId: "action-1" }, ["todo"]],
    [{ issueStatus: "todo", workspaceReconstructionActionId: "action-1" }, ["todo"]],
    [{ issueStatus: null, workspaceReconstructionActionId: 42 }, ["todo", "backlog", "blocked"]],
  ])("expects %j to be in %j", (input, expected) => {
    expect(autoCheckoutExpectedStatuses(input)).toEqual(expected);
  });
});
