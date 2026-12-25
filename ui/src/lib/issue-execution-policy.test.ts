import { afterEach, describe, expect, it, vi } from "vitest";
import { issueExecutionPolicySchema, type IssueExecutionPolicy } from "@paperclipai/shared";
import {
  buildExecutionPolicy,
  buildExecutionStageDecisionUpdate,
  getPendingExecutionStageForUser,
  stageParticipantValues,
  statusRequiresExecutionStageDecision,
} from "./issue-execution-policy";

const AGENT_ID = "00000000-0000-4000-8000-000000000001";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STAGE_ID = "00000000-0000-4000-8000-000000000002";
const PARTICIPANT_ID = "00000000-0000-4000-8000-000000000003";

describe("reading execution policy defaults", () => {
  it.each([
    {},
    { authorizationPolicy: { trustPreset: "standard" } },
    { monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" } },
    { stages: [{ type: "review" }] },
  ])("reads schema-valid omitted collections without changing the input: %j", (input) => {
    expect(issueExecutionPolicySchema.safeParse(input).success).toBe(true);
    const before = structuredClone(input);
    expect(stageParticipantValues(input as IssueExecutionPolicy, "review")).toEqual([]);
    expect(stageParticipantValues(input as IssueExecutionPolicy, "approval")).toEqual([]);
    expect(input).toEqual(before);
  });

  it("retains configured reviewers when an unrelated stage omits participants", () => {
    const policy = {
      stages: [
        { type: "approval" },
        { id: STAGE_ID, type: "review", participants: [
          { id: PARTICIPANT_ID, type: "agent", agentId: AGENT_ID },
          { type: "user", userId: "board-reviewer" },
        ] },
      ],
    } as IssueExecutionPolicy;
    expect(stageParticipantValues(policy, "review")).toEqual([`agent:${AGENT_ID}`, "user:board-reviewer"]);
    expect(stageParticipantValues(policy, "approval")).toEqual([]);
  });
});

// Persisted monitor-only policies can omit fields supplied by schema defaults.
const monitorOnlyPolicy = {
  monitor: {
    nextCheckAt: "2026-10-08T16:00:00.000Z",
    notes: "Check pull request",
    scheduledBy: "assignee",
    kind: "external_service",
    serviceName: "github-pr",
    externalRef: "https://github.com/example/repo/pull/1",
    maxAttempts: 5,
  },
} as IssueExecutionPolicy;

describe("stageParticipantValues", () => {
  it.each(["review", "approval"] as const)("reads %s participants from a monitor-only policy", (stageType) => {
    expect(issueExecutionPolicySchema.safeParse(monitorOnlyPolicy).success).toBe(true);
    expect(stageParticipantValues(monitorOnlyPolicy, stageType)).toEqual([]);
  });
});

describe("buildExecutionPolicy", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("adds review and approval stages to a monitor-only policy without losing its monitor", () => {
    const policy = buildExecutionPolicy({
      existingPolicy: monitorOnlyPolicy,
      reviewerValues: [`agent:${AGENT_ID}`],
      approverValues: ["user:local-board"],
    });

    expect(issueExecutionPolicySchema.safeParse(policy).success).toBe(true);
    expect(policy?.monitor).toEqual(monitorOnlyPolicy.monitor);
    expect(stageParticipantValues(policy, "review")).toEqual([`agent:${AGENT_ID}`]);
    expect(stageParticipantValues(policy, "approval")).toEqual(["user:local-board"]);
  });

  it("keeps a monitor-only policy when there are no review or approval stages", () => {
    expect(buildExecutionPolicy({
      existingPolicy: monitorOnlyPolicy,
      reviewerValues: [],
      approverValues: [],
    })).toEqual({
      mode: "normal",
      commentRequired: true,
      stages: [],
      monitor: monitorOnlyPolicy.monitor,
    });
  });

  it("generates schema-valid UUIDs when crypto.randomUUID is unavailable", () => {
    vi.stubGlobal("crypto", {
      getRandomValues: (bytes: Uint8Array) => {
        for (let index = 0; index < bytes.length; index += 1) {
          bytes[index] = index;
        }
        return bytes;
      },
    });

    const policy = buildExecutionPolicy({
      existingPolicy: null,
      reviewerValues: [`agent:${AGENT_ID}`],
      approverValues: ["user:local-board"],
    });

    expect(policy).not.toBeNull();
    expect(issueExecutionPolicySchema.safeParse(policy).success).toBe(true);
    expect(policy?.stages).toHaveLength(2);

    for (const stage of policy?.stages ?? []) {
      expect(stage.id).toMatch(UUID_PATTERN);
      expect(stage.participants).toHaveLength(1);
      expect(stage.participants[0]?.id).toMatch(UUID_PATTERN);
    }
  });

  it("adds reviewers to a policy with omitted stages and retains other policy fields", () => {
    const existingPolicy = {
      authorizationPolicy: { trustPreset: "standard" },
      maxReviewRounds: 4,
      monitor: { nextCheckAt: "2099-01-01T00:00:00.000Z" },
    } as IssueExecutionPolicy;
    const before = structuredClone(existingPolicy);
    const policy = buildExecutionPolicy({ existingPolicy, reviewerValues: [`agent:${AGENT_ID}`], approverValues: [] });
    expect(issueExecutionPolicySchema.safeParse(policy).success).toBe(true);
    expect(policy).toMatchObject(before);
    expect(stageParticipantValues(policy, "review")).toEqual([`agent:${AGENT_ID}`]);
    expect(existingPolicy).toEqual(before);
  });

  it("keeps stage and participant identities and governance fields when editing reviewers", () => {
    const existingPolicy: IssueExecutionPolicy = {
      mode: "normal", commentRequired: true, maxReviewRounds: 4,
      authorizationPolicy: { trustPreset: "standard" },
      stages: [{ id: STAGE_ID, type: "review", approvalsNeeded: 1, participants: [
        { id: PARTICIPANT_ID, type: "agent", agentId: AGENT_ID, userId: null },
      ] }],
    };
    const policy = buildExecutionPolicy({
      existingPolicy, reviewerValues: [`agent:${AGENT_ID}`, "user:board-reviewer"], approverValues: [],
    });
    expect(policy).toMatchObject({
      authorizationPolicy: existingPolicy.authorizationPolicy,
      maxReviewRounds: 4,
      stages: [{ id: STAGE_ID, participants: [
        existingPolicy.stages[0].participants[0],
        { type: "user", userId: "board-reviewer" },
      ] }],
    });
    expect(issueExecutionPolicySchema.safeParse(policy).success).toBe(true);
  });

  it("does not remove authorization settings when the last reviewer is removed", () => {
    const existingPolicy = {
      mode: "normal", commentRequired: true, stages: [],
      authorizationPolicy: { trustPreset: "standard" },
    } as IssueExecutionPolicy;
    expect(buildExecutionPolicy({ existingPolicy, reviewerValues: [], approverValues: [] }))
      .toEqual(existingPolicy);
  });

  it.each([
    { maxReviewRounds: 4 },
    { maxReviewRounds: 4, stages: [{ id: STAGE_ID, type: "review", participants: [
      { id: PARTICIPANT_ID, type: "user", userId: "board-reviewer" },
    ] }] },
  ])("retains an independent review-round limit when no participants remain: %j", (existingPolicy) => {
    expect(buildExecutionPolicy({ existingPolicy: existingPolicy as IssueExecutionPolicy, reviewerValues: [], approverValues: [] }))
      .toEqual({ mode: "normal", commentRequired: true, stages: [], maxReviewRounds: 4 });
  });

  it("still clears a policy with no participants, monitor, or other settings", () => {
    expect(buildExecutionPolicy({
      existingPolicy: { mode: "normal", commentRequired: true, stages: [] },
      reviewerValues: [], approverValues: [],
    })).toBeNull();
  });

  it.each([{ stages: {} }, { stages: [null] }, { stages: [{ type: "review", participants: {} }] }])(
    "refuses to manufacture a replacement for a malformed policy: %j", (input) => {
      expect(() => buildExecutionPolicy({ existingPolicy: input as unknown as IssueExecutionPolicy,
        reviewerValues: [], approverValues: [] })).toThrow();
    },
  );
});

describe("getPendingExecutionStageForUser", () => {
  const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";
  const baseExecutionState = {
    status: "pending" as const,
    currentStageId: STAGE_ID,
    currentStageAttemptId: ATTEMPT_ID,
    currentStageIndex: 0,
    currentStageType: "approval" as const,
    currentParticipant: { type: "user" as const, agentId: null, userId: "board-approver" },
    returnAssignee: { type: "agent" as const, agentId: AGENT_ID, userId: null },
    reviewRequest: null,
    completedStageIds: [],
    lastDecisionId: null,
    lastDecisionOutcome: null,
  };

  it("returns the active pending stage for the matching user participant", () => {
    expect(
      getPendingExecutionStageForUser(
        { status: "in_review", executionState: baseExecutionState },
        "board-approver",
      ),
    ).toEqual({
      stageId: STAGE_ID,
      stageAttemptId: ATTEMPT_ID,
      stageType: "approval",
      canRequestChanges: true,
    });
  });

  it("reports stageAttemptId=null for legacy pending states without currentStageAttemptId and canRequestChanges=false without return assignee", () => {
    const { currentStageAttemptId: _omitted, ...legacyState } = baseExecutionState;
    expect(
      getPendingExecutionStageForUser(
        {
          status: "in_review",
          executionState: { ...legacyState, currentStageType: "review", returnAssignee: null },
        },
        "board-approver",
      ),
    ).toEqual({
      stageId: STAGE_ID,
      stageAttemptId: null,
      stageType: "review",
      canRequestChanges: false,
    });
  });

  it("returns null for non-participants, agent participants, non-pending stages, or terminal tasks", () => {
    expect(
      getPendingExecutionStageForUser(
        { status: "in_review", executionState: baseExecutionState },
        "other-user",
      ),
    ).toBeNull();
    expect(
      getPendingExecutionStageForUser(
        {
          status: "in_review",
          executionState: {
            ...baseExecutionState,
            currentParticipant: { type: "agent", agentId: AGENT_ID, userId: null },
          },
        },
        "board-approver",
      ),
    ).toBeNull();
    expect(
      getPendingExecutionStageForUser(
        {
          status: "in_review",
          executionState: { ...baseExecutionState, status: "changes_requested" },
        },
        "board-approver",
      ),
    ).toBeNull();
    expect(
      getPendingExecutionStageForUser(
        { status: "done", executionState: baseExecutionState },
        "board-approver",
      ),
    ).toBeNull();
    expect(
      getPendingExecutionStageForUser(
        { status: "in_review", executionState: baseExecutionState },
        null,
      ),
    ).toBeNull();
  });
});

describe("buildExecutionStageDecisionUpdate", () => {
  const ATTEMPT_ID = "22222222-2222-4222-8222-222222222222";

  it("builds a fenced approval update with status done and trimmed comment", () => {
    expect(
      buildExecutionStageDecisionUpdate({
        stageId: STAGE_ID,
        stageAttemptId: ATTEMPT_ID,
        decision: "approve",
        comment: "  Approved for release.  ",
      }),
    ).toEqual({
      status: "done",
      comment: "Approved for release.",
      expectedExecutionStageId: STAGE_ID,
      expectedExecutionStageAttemptId: ATTEMPT_ID,
    });
  });

  it("builds a fenced request-changes update with status in_progress and trimmed comment", () => {
    expect(
      buildExecutionStageDecisionUpdate({
        stageId: STAGE_ID,
        stageAttemptId: null,
        decision: "request_changes",
        comment: "  Please fix the layout spacing.  ",
      }),
    ).toEqual({
      status: "in_progress",
      comment: "Please fix the layout spacing.",
      expectedExecutionStageId: STAGE_ID,
      expectedExecutionStageAttemptId: null,
    });
  });
});

describe("statusRequiresExecutionStageDecision", () => {
  const stageWithReturn = { stageId: STAGE_ID, stageAttemptId: null, stageType: "approval" as const, canRequestChanges: true };
  const stageWithoutReturn = { stageId: STAGE_ID, stageAttemptId: null, stageType: "approval" as const, canRequestChanges: false };

  it("requires a decision for done, and for in_progress only when changes can be requested", () => {
    expect(statusRequiresExecutionStageDecision("done", stageWithReturn)).toBe(true);
    expect(statusRequiresExecutionStageDecision("done", stageWithoutReturn)).toBe(true);
    expect(statusRequiresExecutionStageDecision("in_progress", stageWithReturn)).toBe(true);
    expect(statusRequiresExecutionStageDecision("in_progress", stageWithoutReturn)).toBe(false);
    expect(statusRequiresExecutionStageDecision("cancelled", stageWithReturn)).toBe(false);
    expect(statusRequiresExecutionStageDecision("todo", stageWithReturn)).toBe(false);
    expect(statusRequiresExecutionStageDecision("done", null)).toBe(false);
  });
});
