import { describe, expect, it } from "vitest";
import type { Issue } from "@paperclipai/shared";
import { buildIssuePropertiesPanelKey } from "./issue-properties-panel-key";

function createIssue(overrides: Partial<Issue> = {}) {
  return {
    id: "issue-1",
    status: "in_progress" as const,
    priority: "medium" as const,
    assigneeAgentId: "agent-1",
    assigneeUserId: null,
    projectId: "project-1",
    projectWorkspaceId: null,
    parentId: null,
    createdByUserId: "user-1",
    hiddenAt: null,
    labelIds: ["label-1"],
    executionPolicy: null,
    executionState: null,
    executionWorkspaceId: null,
    executionWorkspacePreference: null,
    executionWorkspaceSettings: null,
    currentExecutionWorkspace: null,
    blocks: [],
    blockedBy: [],
    ancestors: [],
    updatedAt: new Date("2026-04-12T12:00:00.000Z"),
    ...overrides,
  };
}

describe("buildIssuePropertiesPanelKey", () => {
  it("ignores plain updatedAt churn", () => {
    const first = buildIssuePropertiesPanelKey(createIssue(), []);
    const second = buildIssuePropertiesPanelKey(
      createIssue({ updatedAt: new Date("2026-04-12T12:05:00.000Z") }),
      [],
    );

    expect(second).toBe(first);
  });

  it("changes when a displayed property changes", () => {
    const first = buildIssuePropertiesPanelKey(createIssue(), []);
    const second = buildIssuePropertiesPanelKey(
      createIssue({ assigneeAgentId: "agent-2" }),
      [],
    );

    expect(second).not.toBe(first);
  });

  it("changes when only workMode changes", () => {
    const standard = buildIssuePropertiesPanelKey(createIssue({ workMode: "standard" }), []);
    const ask = buildIssuePropertiesPanelKey(createIssue({ workMode: "ask" }), []);
    const planning = buildIssuePropertiesPanelKey(createIssue({ workMode: "planning" }), []);

    expect(ask).not.toBe(standard);
    expect(planning).not.toBe(ask);
  });

  it("changes when watchdog configuration changes", () => {
    const first = buildIssuePropertiesPanelKey(createIssue({ watchdog: null }), []);
    const second = buildIssuePropertiesPanelKey(
      createIssue({
        watchdog: {
          id: "watchdog-1",
          companyId: "company-1",
          issueId: "issue-1",
          watchdogAgentId: "agent-1",
          instructions: "Keep the tree moving.",
          status: "active",
          watchdogIssueId: null,
          lastObservedFingerprint: null,
          lastReviewedFingerprint: null,
          lastTriggeredAt: null,
          lastCompletedAt: null,
          triggerCount: 0,
          createdAt: new Date("2026-04-12T12:01:00.000Z"),
          updatedAt: new Date("2026-04-12T12:01:00.000Z"),
        },
      }),
      [],
    );

    expect(second).not.toBe(first);
  });

  it("changes when workspace detail hydrates after opening from a cached issue", () => {
    const first = buildIssuePropertiesPanelKey(createIssue(), []);
    const second = buildIssuePropertiesPanelKey(
      createIssue({
        executionWorkspaceId: "workspace-1",
        executionWorkspacePreference: "reuse_existing",
        executionWorkspaceSettings: { mode: "isolated_workspace" },
        currentExecutionWorkspace: {
          id: "workspace-1",
          companyId: "company-1",
          projectId: "project-1",
          projectWorkspaceId: "project-workspace-1",
          sourceIssueId: "issue-1",
          mode: "isolated_workspace",
          strategyType: "git_worktree",
          name: "PAP-1 workspace",
          status: "active",
          deliveryState: "unknown",
          cwd: "/tmp/paperclip/PAP-1",
          repoUrl: null,
          baseRef: "master",
          branchName: "PAP-1-workspace",
          providerType: "git_worktree",
          providerRef: "/tmp/paperclip/PAP-1",
          derivedFromExecutionWorkspaceId: null,
          lastUsedAt: new Date("2026-04-12T12:01:00.000Z"),
          openedAt: new Date("2026-04-12T12:01:00.000Z"),
          closedAt: null,
          cleanupEligibleAt: null,
          cleanupReason: null,
          config: null,
          metadata: null,
          runtimeServices: [],
          createdAt: new Date("2026-04-12T12:01:00.000Z"),
          updatedAt: new Date("2026-04-12T12:01:00.000Z"),
        },
      }),
      [],
    );

    expect(second).not.toBe(first);
  });

  it("changes when executionState.currentStageId advances between stages of the same type", () => {
    const sharedState = {
      status: "pending" as const,
      currentStageIndex: 0,
      currentStageType: "approval" as const,
      currentParticipant: { type: "user" as const, agentId: null, userId: "user-1" },
      returnAssignee: { type: "agent" as const, agentId: "agent-1", userId: null },
      reviewRequest: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    };
    const first = buildIssuePropertiesPanelKey(
      createIssue({
        status: "in_review",
        executionState: { ...sharedState, currentStageId: "11111111-1111-4111-8111-111111111111" },
      }),
      [],
    );
    const second = buildIssuePropertiesPanelKey(
      createIssue({
        status: "in_review",
        executionState: { ...sharedState, currentStageId: "22222222-2222-4222-8222-222222222222" },
      }),
      [],
    );

    expect(second).not.toBe(first);

    const third = buildIssuePropertiesPanelKey(
      createIssue({
        status: "in_review",
        executionState: {
          ...sharedState,
          currentStageId: "11111111-1111-4111-8111-111111111111",
          currentStageAttemptId: "33333333-3333-4333-8333-333333333333",
        },
      }),
      [],
    );
    expect(third).not.toBe(first);
  });

  it("changes when a document is added, renamed or removed", () => {
    const keyOf = (documents: Array<{ key: string; title: string }>) =>
      buildIssuePropertiesPanelKey(createIssue({ documentSummaries: documents as Issue["documentSummaries"] }), []);
    const keys = [[], [{ key: "brief", title: "Brief" }], [{ key: "brief", title: "Launch brief" }]].map(keyOf);
    expect(new Set(keys).size).toBe(3);
  });
});
