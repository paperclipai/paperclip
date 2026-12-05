import { describe, expect, it } from "vitest";
import type { Db } from "@paperclipai/db";
import { collapsePendingConfirmationsToNewest } from "../services/attention-source-eligibility.js";
import {
  ATTENTION_READ_CONCURRENCY,
  REVIEW_MONITOR_PREFILTER_MARGIN_MS,
  createConcurrencyLimiter,
  createStatementLimitedDb,
  extractDismissedUuidIds,
  filterSuspectReviews,
  needsAudienceContextInSummary,
  type ReviewCoverageCandidate,
  type ReviewCoveragePrefilterContext,
} from "../services/attention-summary-enrichment.js";
import {
  classifyIssueReviewPaths,
  type IssueLivenessAgentInput,
} from "../services/recovery/issue-graph-liveness.js";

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

  it("keeps plan approvals separate from the newest ordinary document confirmation", () => {
    const rows = [
      confirmation("plain", 0),
      confirmation("earlier-plan", 1, { payload: { target: { type: "issue_document", key: "plan" } } }),
      confirmation("document", 2, { payload: { target: { type: "issue_document", key: "notes" } } }),
      confirmation("later-plan", 3, { payload: { target: { type: "issue_document", key: "plan" } } }),
    ];
    expect(collapsePendingConfirmationsToNewest(rows).map(row => row.id))
      .toEqual(["earlier-plan", "document", "later-plan"]);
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

  const activeAgent: IssueLivenessAgentInput = {
    id: "22222222-2222-4222-8222-222222222222",
    companyId: "company-1",
    name: "Active Reviewer",
    role: "engineer",
    status: "idle",
    reportsTo: null,
  };
  const pausedAgent: IssueLivenessAgentInput = {
    id: "33333333-3333-4333-8333-333333333333",
    companyId: "company-1",
    name: "Paused Reviewer",
    role: "engineer",
    status: "paused",
    reportsTo: null,
  };
  const cyclicAgentA: IssueLivenessAgentInput = {
    id: "44444444-4444-4444-8444-444444444444",
    companyId: "company-1",
    name: "Cycle A",
    role: "engineer",
    status: "idle",
    reportsTo: "55555555-5555-4555-8555-555555555555",
  };
  const cyclicAgentB: IssueLivenessAgentInput = {
    id: "55555555-5555-4555-8555-555555555555",
    companyId: "company-1",
    name: "Cycle B",
    role: "engineer",
    status: "idle",
    reportsTo: "44444444-4444-4444-8444-444444444444",
  };

  function coverageContext(overrides: Partial<ReviewCoveragePrefilterContext> = {}): ReviewCoveragePrefilterContext {
    return {
      agents: [activeAgent, pausedAgent, cyclicAgentA, cyclicAgentB],
      pendingApprovalIssueIds: new Set(),
      pendingInteractionIssueIds: new Set(),
      activeRecoveryIssueIds: new Set(),
      monitorSafetyNowMs: baseNow + REVIEW_MONITOR_PREFILTER_MARGIN_MS,
      ...overrides,
    };
  }

  it("filters guaranteed-covered reviews via the shared liveness classifier and never skips a stalled review", () => {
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

    const cases: Array<{
      label: string;
      candidate: ReviewCoverageCandidate;
      context?: Partial<ReviewCoveragePrefilterContext>;
      expectSuspect: boolean;
    }> = [
      { label: "plain stalled review", candidate: review({ id: "r-stalled" }), expectSuspect: true },
      { label: "user assignee", candidate: review({ id: "r-user", assigneeUserId: "user-1" }), expectSuspect: false },
      {
        label: "pending approval",
        candidate: review({ id: "r-approval" }),
        context: { pendingApprovalIssueIds: new Set(["r-approval"]) },
        expectSuspect: false,
      },
      {
        label: "pending interaction",
        candidate: review({ id: "r-interaction" }),
        context: { pendingInteractionIssueIds: new Set(["r-interaction"]) },
        expectSuspect: false,
      },
      {
        label: "active recovery",
        candidate: review({ id: "r-recovery" }),
        context: { activeRecoveryIssueIds: new Set(["r-recovery"]) },
        expectSuspect: false,
      },
      {
        label: "user execution participant",
        candidate: review({ id: "r-user-part", executionState: pendingState({ type: "user", userId: "user-1", agentId: null }) }),
        expectSuspect: false,
      },
      {
        label: "empty user execution participant",
        candidate: review({ id: "r-empty-user", executionState: pendingState({ type: "user", userId: "", agentId: null }) }),
        expectSuspect: true,
      },
      {
        label: "invokable agent participant",
        candidate: review({ id: "r-agent-ok", executionState: pendingState({ type: "agent", agentId: activeAgent.id, userId: null }) }),
        expectSuspect: false,
      },
      {
        label: "paused agent participant",
        candidate: review({ id: "r-agent-paused", executionState: pendingState({ type: "agent", agentId: pausedAgent.id, userId: null }) }),
        expectSuspect: true,
      },
      {
        label: "invalid org chain agent participant",
        candidate: review({ id: "r-agent-cycle", executionState: pendingState({ type: "agent", agentId: cyclicAgentA.id, userId: null }) }),
        expectSuspect: true,
      },
      {
        label: "malformed executionState",
        candidate: review({ id: "r-malformed", executionState: { status: "pending" } }),
        expectSuspect: true,
      },
      {
        label: "scheduled monitor past safety margin",
        candidate: review({
          id: "r-mon-ok",
          monitorNextCheckAt: new Date(baseNow + REVIEW_MONITOR_PREFILTER_MARGIN_MS + 1_000),
          monitorAttemptCount: 1,
          executionPolicy: { monitor: { maxAttempts: 3 } },
        }),
        expectSuspect: false,
      },
      {
        label: "monitor due inside safety margin stays suspect",
        candidate: review({
          id: "r-mon-soon",
          monitorNextCheckAt: new Date(baseNow + 5_000),
          monitorAttemptCount: 1,
          executionPolicy: { monitor: { maxAttempts: 3 } },
        }),
        expectSuspect: true,
      },
      {
        label: "exhausted monitor stays suspect",
        candidate: review({
          id: "r-mon-exhausted",
          monitorNextCheckAt: new Date(baseNow + REVIEW_MONITOR_PREFILTER_MARGIN_MS + 1_000),
          monitorAttemptCount: 3,
          executionPolicy: { monitor: { maxAttempts: 3 } },
        }),
        expectSuspect: true,
      },
    ];

    for (const testCase of cases) {
      const ctx = coverageContext(testCase.context);
      const suspects = filterSuspectReviews("company-1", [testCase.candidate], ctx);
      const keptAsSuspect = suspects.length === 1;
      expect(keptAsSuspect, testCase.label).toBe(testCase.expectSuspect);

      // Cross-check against the canonical classifier at `baseNow`: any review
      // skipped by the prefilter must classify as covered (at least one path).
      if (!keptAsSuspect) {
        const directPaths = classifyIssueReviewPaths({
          issues: [testCase.candidate],
          relations: [],
          agents: [...ctx.agents],
          pendingApprovals: [...ctx.pendingApprovalIssueIds].map((issueId) => ({
            companyId: "company-1",
            issueId,
            status: "pending",
          })),
          pendingInteractions: [...ctx.pendingInteractionIssueIds].map((issueId) => ({
            companyId: "company-1",
            issueId,
            status: "pending",
          })),
          openRecoveryIssues: [...ctx.activeRecoveryIssueIds].map((issueId) => ({
            companyId: "company-1",
            issueId,
            status: "active",
          })),
          now: new Date(baseNow),
        }, testCase.candidate);
        expect(directPaths.length, `${testCase.label} canonical review paths`).toBeGreaterThan(0);
      }
    }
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

  it("transfers limiter slots atomically without admitting a concurrent continuation above the cap", async () => {
    const limit = createConcurrencyLimiter(1);
    let active = 0;
    let peak = 0;
    const order: string[] = [];

    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const runTask = (label: string, gate?: Promise<void>) =>
      limit(async () => {
        active += 1;
        peak = Math.max(peak, active);
        order.push(label);
        if (gate) await gate;
        else await Promise.resolve();
        active -= 1;
        return label;
      });

    const first = runTask("t1", firstGate);
    const second = runTask("t2");

    // Microtask order after `resolveFirst()`:
    // 1. `first`'s `await firstGate` resumes and returns, queueing `finally { release() }` (MT3).
    // 2. This `firstGate.then` queues `startThird` via `queueMicrotask` (MT4).
    // 3. `release()` runs and resolves `second`'s waiter (MT5).
    // 4. `startThird` calls `limit(...)` AFTER `release()` and BEFORE `second` resumes!
    let thirdPromise!: Promise<string>;
    const thirdScheduled = firstGate.then(() => new Promise<void>((resolve) => {
      queueMicrotask(() => {
        thirdPromise = runTask("t3");
        resolve();
      });
    }));
    resolveFirst();

    await thirdScheduled;
    expect(await Promise.all([first, second, thirdPromise])).toEqual(["t1", "t2", "t3"]);
    expect(peak).toBe(1);
    expect(active).toBe(0);
    expect(order).toEqual(["t1", "t2", "t3"]);
  });

  it("caps concurrent SQL statement executions across nested fanouts and transactions without mutating db", async () => {
    let activeStatements = 0;
    let peakStatements = 0;

    const runMockStatement = async (label: string, shouldFail = false) => {
      activeStatements += 1;
      peakStatements = Math.max(peakStatements, activeStatements);
      await new Promise((resolve) => setTimeout(resolve, 8));
      activeStatements -= 1;
      if (shouldFail) throw new Error(`failed:${label}`);
      return label;
    };

    const baseSession = {
      prepareQuery(label: string) {
        return {
          execute: () => runMockStatement(label, label === "fail-me"),
        };
      },
    };
    const fakeDb = {
      session: baseSession,
      _: { session: baseSession },
      async transaction(callback: (tx: unknown) => Promise<unknown>) {
        // Child transaction runs on its own reserved connection, so nested
        // child queries must not deadlock on the outer statement limiter.
        const tx = {
          runChild: () => runMockStatement("tx-child"),
        };
        return callback(tx);
      },
    };

    const limitedDb = createStatementLimitedDb(fakeDb as unknown as Db, ATTENTION_READ_CONCURRENCY) as unknown as {
      session: typeof baseSession;
      _: { session: typeof baseSession };
      transaction: typeof fakeDb.transaction;
    };

    // Original db session must remain untouched.
    expect(fakeDb.session).toBe(baseSession);
    expect(limitedDb.session).not.toBe(baseSession);
    expect(limitedDb._.session).toBe(limitedDb.session);

    // Simulate overlapping 8-query review fanout + 4-query blocker fanout + transaction + error.
    const nestedLane = (prefix: string, count: number) =>
      Promise.all(
        Array.from({ length: count }, (_, idx) =>
          limitedDb.session.prepareQuery(`${prefix}-${idx}`).execute(),
        ),
      );

    const [reviewResults, blockerResults, failResult, txResult] = await Promise.all([
      nestedLane("review", 8),
      nestedLane("blocker", 4),
      limitedDb.session.prepareQuery("fail-me").execute().catch((error: Error) => error.message),
      limitedDb.transaction(async (tx) => (tx as { runChild: () => Promise<string> }).runChild()),
    ]);

    expect(peakStatements).toBeLessThanOrEqual(ATTENTION_READ_CONCURRENCY);
    expect(peakStatements).toBeGreaterThanOrEqual(2);
    expect(activeStatements).toBe(0);
    expect(reviewResults).toHaveLength(8);
    expect(blockerResults).toHaveLength(4);
    expect(failResult).toBe("failed:fail-me");
    expect(txResult).toBe("tx-child");

    // Passes through gracefully when no Drizzle session is present.
    const plain = {} as Db;
    expect(createStatementLimitedDb(plain, ATTENTION_READ_CONCURRENCY)).toBe(plain);
  });
});
