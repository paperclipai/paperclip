import { describe, expect, it, vi } from "vitest";
import {
  classifyIssueGraphLiveness,
  createIssueGraphLivenessIndex,
  createIssueReviewPathClassifier,
  type IssueGraphLivenessInput,
} from "../services/recovery/issue-graph-liveness.js";

function buildWorkload(issueCount: number, agentCount: number): IssueGraphLivenessInput {
  const companyId = "company-1";
  const agents = Array.from({ length: agentCount }, (_, i) => ({
    id: `agent-${i}`,
    companyId,
    name: `Agent ${i}`,
    role: "engineer",
    status: "idle",
    reportsTo: i === 0 ? null : "agent-0",
  }));
  const issues = Array.from({ length: issueCount }, (_, i) => ({
    id: `issue-${i}`,
    companyId,
    identifier: `PAP-${i + 1}`,
    title: `Review task ${i + 1}`,
    status: "in_review",
    assigneeAgentId: `agent-${i % agentCount}`,
    assigneeUserId: null,
    createdByAgentId: "agent-0",
    createdByUserId: null,
    executionState: null,
    originKind: null,
    originId: null,
  }));
  return {
    issues,
    relations: [],
    agents,
    activeRuns: [],
    queuedWakeRequests: [],
    pendingInteractions: [],
    pendingApprovals: [],
    externalResponseWaits: [],
    openRecoveryIssues: [],
    now: new Date("2026-12-15T12:00:00.000Z"),
  };
}

describe("issue-graph-liveness lazy owner candidates and shared index", () => {
  it("preserves exact finding metadata when includeOwnerCandidates is false and shares the index", () => {
    const input = buildWorkload(20, 40);
    const full = classifyIssueGraphLiveness(input);
    const sharedIndex = createIssueGraphLivenessIndex(input);
    const lean = classifyIssueGraphLiveness(input, {
      index: sharedIndex,
      includeOwnerCandidates: false,
    });
    const reviewPathsOf = createIssueReviewPathClassifier(input, { index: sharedIndex });

    expect(lean).toHaveLength(full.length);
    for (let i = 0; i < full.length; i++) {
      expect(lean[i]).toEqual({
        ...full[i],
        recommendedOwnerAgentId: null,
        recommendedOwnerCandidateAgentIds: [],
        recommendedOwnerCandidates: [],
      });
      expect(reviewPathsOf(input.issues[i]!)).toEqual([]);
    }
  });

  it("skips invokableAgents enumeration when includeOwnerCandidates is false or reviewFinding exits early", () => {
    const input = buildWorkload(40, 80);
    const leanIndex = createIssueGraphLivenessIndex(input);
    const leanSpy = vi.spyOn(leanIndex, "invokableAgents");
    const leanFindings = classifyIssueGraphLiveness(input, {
      index: leanIndex,
      includeOwnerCandidates: false,
    });
    expect(leanFindings).toHaveLength(40);
    expect(leanSpy).not.toHaveBeenCalled();

    // When every in_review issue has a valid invokable participant (early return null),
    // even default classification must not enumerate invokableAgents for owner candidates.
    const coveredInput: IssueGraphLivenessInput = {
      ...input,
      issues: input.issues.map((issue) => ({
        ...issue,
        executionState: {
          status: "pending",
          currentParticipant: { type: "agent", agentId: "agent-0" },
        },
      })),
    };
    const coveredIndex = createIssueGraphLivenessIndex(coveredInput);
    const coveredSpy = vi.spyOn(coveredIndex, "invokableAgents");
    expect(classifyIssueGraphLiveness(coveredInput, { index: coveredIndex })).toEqual([]);
    expect(coveredSpy).not.toHaveBeenCalled();
  });
});
