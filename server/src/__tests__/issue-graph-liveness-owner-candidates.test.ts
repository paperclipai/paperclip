import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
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

  it("cuts classification CPU sharply when owner candidates are omitted for review attention", () => {
    const input = buildWorkload(150, 120);
    const iterations = 10;

    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) {
      classifyIssueGraphLiveness(input);
      createIssueReviewPathClassifier(input);
    }
    const beforeMs = performance.now() - t0;

    const t1 = performance.now();
    for (let i = 0; i < iterations; i++) {
      const index = createIssueGraphLivenessIndex(input);
      classifyIssueGraphLiveness(input, { index, includeOwnerCandidates: false });
      createIssueReviewPathClassifier(input, { index });
    }
    const afterMs = performance.now() - t1;

    expect(afterMs).toBeLessThan(beforeMs);
    console.log(
      `[liveness-owner-candidates-bench] ${iterations}x(150 issues x 120 agents): before=${beforeMs.toFixed(2)}ms after=${afterMs.toFixed(2)}ms speedup=${(beforeMs / Math.max(afterMs, 0.01)).toFixed(1)}x`,
    );
  });
});
