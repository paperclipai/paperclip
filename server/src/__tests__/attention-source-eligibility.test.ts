import { describe, expect, it } from "vitest";
import { collapsePendingConfirmationsToNewest } from "../services/attention-source-eligibility.js";
import {
  REVIEW_MONITOR_PREFILTER_MARGIN_MS,
  createConcurrencyLimiter,
  extractDismissedUuidIds,
  isReviewGuaranteedCovered,
  needsAudienceContextInSummary,
  type ReviewCoverageCandidate,
  type ReviewCoveragePrefilterContext,
} from "../services/attention-summary-enrichment.js";

function confirmation(id: string, at: number, fields: {
  addresseeUserId?: string | null;
  addresseeAgentId?: string | null;
  payload?: unknown;
} = {}) {
  return { id, issueId: "task", kind: "request_confirmation", createdAt: new Date(at),
    payload: { version: 1, prompt: "Approve?" }, ...fields };
}

describe("pending confirmation selection", () => {
  it("replaces only an ordinary confirmation for the same recipient", () => {
    const rows = [
      confirmation("old", 0), confirmation("new", 1),
      confirmation("scott", 2, { addresseeUserId: "scott" }),
      confirmation("dotta", 3, { addresseeUserId: "dotta" }),
      confirmation("agent", 4, { addresseeAgentId: "agent" }),
    ];
    expect(collapsePendingConfirmationsToNewest(rows).map(row => row.id))
      .toEqual(["new", "scott", "dotta", "agent"]);
  });

  it.each(["toolAction", "secretProposal", "connectionAuthorization", "qualityReview"])(
    "keeps each pending %s gate independent of other requests", (key) => {
      const rows = [confirmation("ordinary", 0),
        confirmation("gate-a", 1, { payload: { [key]: { id: "a" } } }),
        confirmation("gate-b", 2, { payload: { [key]: { id: "b" } } })];
      expect(collapsePendingConfirmationsToNewest(rows).map(row => row.id))
        .toEqual(["ordinary", "gate-a", "gate-b"]);
    },
  );
});

describe("attention summary enrichment helpers", () => {
  const baseNow = Date.parse("2026-09-01T12:00:00.000Z");

  function review(overrides: Partial<ReviewCoverageCandidate> = {}): ReviewCoverageCandidate {
    return {
      id: "review-1",
      companyId: "company-1",
      identifier: "TST-1",
      title: "Review me",
      status: "in_review",
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
      executionState: null,
      executionPolicy: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: null,
      ...overrides,
    };
  }

  function coverageContext(overrides: Partial<ReviewCoveragePrefilterContext> = {}): ReviewCoveragePrefilterContext {
    return {
      pendingApprovalIssueIds: new Set(),
      pendingInteractionIssueIds: new Set(),
      activeRecoveryIssueIds: new Set(),
      isAgentInvokable: () => false,
      monitorSafetyNowMs: baseNow + REVIEW_MONITOR_PREFILTER_MARGIN_MS,
      ...overrides,
    };
  }

  it("identifies guaranteed-covered reviews and keeps suspect or boundary reviews for liveness", () => {
    expect(isReviewGuaranteedCovered(review(), coverageContext())).toBe(false);
    expect(isReviewGuaranteedCovered(review({ assigneeUserId: "user-1" }), coverageContext())).toBe(true);
    expect(isReviewGuaranteedCovered(review(), coverageContext({ pendingApprovalIssueIds: new Set(["review-1"]) }))).toBe(true);
    expect(isReviewGuaranteedCovered(review(), coverageContext({ pendingInteractionIssueIds: new Set(["review-1"]) }))).toBe(true);
    expect(isReviewGuaranteedCovered(review(), coverageContext({ activeRecoveryIssueIds: new Set(["review-1"]) }))).toBe(true);

    // Execution participant: valid user or invokable agent is covered; paused/empty is not.
    const pendingState = (participant: Record<string, unknown> | null) => ({
      status: "pending",
      currentStageId: "11111111-1111-4111-8111-111111111111",
      currentStageIndex: 0,
      currentStageType: "review",
      currentParticipant: participant,
      returnAssignee: null,
      completedStageIds: [],
      lastDecisionId: null,
      lastDecisionOutcome: null,
    });
    expect(isReviewGuaranteedCovered(
      review({ executionState: pendingState({ type: "user", userId: "user-1", agentId: null }) }),
      coverageContext(),
    )).toBe(true);
    expect(isReviewGuaranteedCovered(
      review({ executionState: pendingState({ type: "user", userId: "", agentId: null }) }),
      coverageContext(),
    )).toBe(false);
    expect(isReviewGuaranteedCovered(
      review({ executionState: pendingState({ type: "agent", agentId: "22222222-2222-4222-8222-222222222222", userId: null }) }),
      coverageContext({ isAgentInvokable: (id) => id === "22222222-2222-4222-8222-222222222222" }),
    )).toBe(true);
    expect(isReviewGuaranteedCovered(
      review({ executionState: pendingState({ type: "agent", agentId: "33333333-3333-4333-8333-333333333333", userId: null }) }),
      coverageContext({ isAgentInvokable: (id) => id === "22222222-2222-4222-8222-222222222222" }),
    )).toBe(false);
    // Malformed executionState safely falls through to liveness classification.
    expect(isReviewGuaranteedCovered(
      review({ executionState: { status: "pending" } }),
      coverageContext(),
    )).toBe(false);

    // Monitor path: strictly after safety margin with remaining attempts is covered;
    // due within safety margin or exhausted attempts stays suspect.
    expect(isReviewGuaranteedCovered(
      review({
        monitorNextCheckAt: new Date(baseNow + REVIEW_MONITOR_PREFILTER_MARGIN_MS + 1_000),
        monitorAttemptCount: 1,
        executionPolicy: { monitor: { maxAttempts: 3 } },
      }),
      coverageContext(),
    )).toBe(true);
    expect(isReviewGuaranteedCovered(
      review({
        monitorNextCheckAt: new Date(baseNow + 5_000),
        monitorAttemptCount: 1,
        executionPolicy: { monitor: { maxAttempts: 3 } },
      }),
      coverageContext(),
    )).toBe(false);
    expect(isReviewGuaranteedCovered(
      review({
        monitorNextCheckAt: new Date(baseNow + REVIEW_MONITOR_PREFILTER_MARGIN_MS + 1_000),
        monitorAttemptCount: 3,
        executionPolicy: { monitor: { maxAttempts: 3 } },
      }),
      coverageContext(),
    )).toBe(false);
  });

  it("skips issue audience context in summary mode only when audience and escalation cannot consult ctx", () => {
    const fresh = { since: new Date(baseNow - 2 * 86_400_000), required: false };
    const staleRequired = { since: new Date(baseNow - 31 * 86_400_000), required: true };
    const freshRequired = { since: new Date(baseNow - 2 * 86_400_000), required: true };

    expect(needsAudienceContextInSummary({ issueId: null }, fresh, baseNow, 30)).toBe(false);
    expect(needsAudienceContextInSummary({ issueId: "i1", companyScoped: true }, fresh, baseNow, 30)).toBe(false);
    expect(needsAudienceContextInSummary({ issueId: "i1", addresseeUserId: "u1" }, fresh, baseNow, 30)).toBe(false);
    expect(needsAudienceContextInSummary({ issueId: "i1", requestedByUserId: "u1" }, freshRequired, baseNow, 30)).toBe(false);
    // Required cards past the 30-day escalation boundary need projectOwnerUserId from ctx.
    expect(needsAudienceContextInSummary({ issueId: "i1", requestedByUserId: "u1" }, staleRequired, baseNow, 30)).toBe(true);
    // Unaddressed cards and review participants need issue chain / conversationUserId from ctx.
    expect(needsAudienceContextInSummary({ issueId: "i1" }, fresh, baseNow, 30)).toBe(true);
  });

  it("extracts only valid UUID source ids matching the dismissal key prefix", () => {
    const validA = "11111111-1111-4111-8111-111111111111";
    const validB = "22222222-2222-4222-8222-222222222222";
    const dismissals = new Map<string, unknown>([
      [`attention:approval:${validA}`, {}],
      ["attention:approval:not-a-uuid", {}],
      [`attention:decision:${validB}`, {}],
    ]);
    expect(extractDismissedUuidIds(dismissals, "attention:approval:")).toEqual([validA]);
    expect(extractDismissedUuidIds(dismissals, "attention:decision:")).toEqual([validB]);
  });

  it("bounds concurrent tasks and releases slots when a task rejects", async () => {
    const limit = createConcurrencyLimiter(2);
    let active = 0;
    let peak = 0;

    const results = await Promise.all([
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return "a";
      }),
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        throw new Error("boom");
      }).catch((error: Error) => error.message),
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return "c";
      }),
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 5));
        active -= 1;
        return "d";
      }),
    ]);

    expect(peak).toBeLessThanOrEqual(2);
    expect(active).toBe(0);
    expect(results).toEqual(["a", "boom", "c", "d"]);
  });
});
