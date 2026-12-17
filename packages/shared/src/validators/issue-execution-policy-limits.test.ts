import { describe, expect, it } from "vitest";
import {
  createIssueSchema,
  issueExecutionPolicySchema,
  MAX_ISSUE_EXECUTION_STAGE_PARTICIPANTS,
  MAX_ISSUE_EXECUTION_STAGES,
  updateIssueSchema,
} from "./issue.js";

function participants(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    type: "agent" as const,
    agentId: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
  }));
}

function policy(stageCount: number, participantCount = 1) {
  return {
    stages: Array.from({ length: stageCount }, () => ({
      type: "review" as const,
      participants: participants(participantCount),
    })),
  };
}

describe("execution policy limits", () => {
  it("caps stages and participants in create and update bodies", () => {
    for (const schema of [createIssueSchema, updateIssueSchema]) {
      const parse = (executionPolicy: unknown) =>
        schema.safeParse({ title: "Task", executionPolicy }).success;

      expect(parse(policy(MAX_ISSUE_EXECUTION_STAGES))).toBe(true);
      expect(parse(policy(MAX_ISSUE_EXECUTION_STAGES + 1))).toBe(false);
      expect(parse(policy(1, MAX_ISSUE_EXECUTION_STAGE_PARTICIPANTS))).toBe(true);
      expect(parse(policy(1, MAX_ISSUE_EXECUTION_STAGE_PARTICIPANTS + 1))).toBe(false);
    }
  });

  it("keeps saved policies over the limits readable", () => {
    expect(issueExecutionPolicySchema.safeParse(policy(MAX_ISSUE_EXECUTION_STAGES + 1)).success).toBe(true);
    expect(
      issueExecutionPolicySchema.safeParse(policy(1, MAX_ISSUE_EXECUTION_STAGE_PARTICIPANTS + 1)).success,
    ).toBe(true);
  });
});
