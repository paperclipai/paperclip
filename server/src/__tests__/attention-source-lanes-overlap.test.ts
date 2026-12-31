import { sql } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAttentionReadTiming } from "../services/attention-read-timing.js";

const mocks = vi.hoisted(() => ({
  loadSharedAttentionLivenessFacts: vi.fn(),
  loadIdleExternalChatIssueIds: vi.fn(),
  loadBlockedAttentionRootsFast: vi.fn(),
  issueSummaryMap: vi.fn(),
  listAttentionExhaustedRuns: vi.fn(),
  listFailedRunsWithNewerRun: vi.fn(),
  loadNewestSettledConfirmationAt: vi.fn(),
  providerHoldRuns: vi.fn(),
  scheduledProviderWaits: vi.fn(),
  listOpenIncidents: vi.fn(),
  listReviewAttention: vi.fn(),
  listBlockerAttentionBatch: vi.fn(),
  listActiveChatEndpoints: vi.fn(),
  listExternalReviewWaits: vi.fn(),
}));

vi.mock("../services/issue-review-attention-queries.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issue-review-attention-queries.js")>(
    "../services/issue-review-attention-queries.js",
  );
  return { ...actual, loadSharedAttentionLivenessFacts: mocks.loadSharedAttentionLivenessFacts };
});
vi.mock("../services/attention-feed-presentation.js", async () => {
  const actual = await vi.importActual<typeof import("../services/attention-feed-presentation.js")>(
    "../services/attention-feed-presentation.js",
  );
  return {
    ...actual,
    loadIdleExternalChatIssueIds: mocks.loadIdleExternalChatIssueIds,
    loadBlockedAttentionRootsFast: mocks.loadBlockedAttentionRootsFast,
    issueSummaryMap: mocks.issueSummaryMap,
  };
});
vi.mock("../services/attention-exhausted-runs.js", () => ({
  listAttentionExhaustedRuns: mocks.listAttentionExhaustedRuns,
}));
vi.mock("../services/attention-provider-limits.js", () => ({
  providerHoldRuns: mocks.providerHoldRuns,
  scheduledProviderWaits: mocks.scheduledProviderWaits,
}));
vi.mock("../services/attention-source-eligibility.js", async () => {
  const actual = await vi.importActual<typeof import("../services/attention-source-eligibility.js")>(
    "../services/attention-source-eligibility.js",
  );
  return {
    ...actual,
    listFailedRunsWithNewerRun: mocks.listFailedRunsWithNewerRun,
    loadNewestSettledConfirmationAt: mocks.loadNewestSettledConfirmationAt,
  };
});
vi.mock("../services/budgets.js", () => ({
  budgetService: () => ({ listOpenIncidents: mocks.listOpenIncidents }),
}));
vi.mock("../services/issues.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issues.js")>("../services/issues.js");
  return {
    ...actual,
    issueService: () => ({
      listReviewAttention: mocks.listReviewAttention,
      listBlockerAttentionBatch: mocks.listBlockerAttentionBatch,
    }),
  };
});
vi.mock("../services/native-runtime/external-review-wait.js", async () => {
  const actual = await vi.importActual<typeof import("../services/native-runtime/external-review-wait.js")>(
    "../services/native-runtime/external-review-wait.js",
  );
  return {
    ...actual,
    listActiveChatEndpoints: mocks.listActiveChatEndpoints,
    listExternalReviewWaits: mocks.listExternalReviewWaits,
  };
});

import { loadAttentionSourceLanes } from "../services/attention-source-lanes.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createSelectReadDb(resolveSelect: (fields?: Record<string, unknown>) => Promise<unknown[]>) {
  const makeBuilder = (promise: Promise<unknown[]>) => {
    const builder: Record<string, unknown> = {
      from: () => builder,
      innerJoin: () => builder,
      leftJoin: () => builder,
      where: () => builder,
      orderBy: () => builder,
      limit: () => builder,
      then: promise.then.bind(promise),
      catch: promise.catch.bind(promise),
      finally: promise.finally.bind(promise),
    };
    return builder;
  };
  return {
    select: (fields?: Record<string, unknown>) => makeBuilder(resolveSelect(fields)),
    selectDistinct: () => makeBuilder(Promise.resolve([])),
  } as unknown as Parameters<typeof loadAttentionSourceLanes>[0]["readDb"];
}

describe("loadAttentionSourceLanes early overlap", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.loadIdleExternalChatIssueIds.mockResolvedValue([]);
    mocks.loadBlockedAttentionRootsFast.mockResolvedValue([]);
    mocks.issueSummaryMap.mockResolvedValue(new Map());
    mocks.listAttentionExhaustedRuns.mockResolvedValue([]);
    mocks.listFailedRunsWithNewerRun.mockResolvedValue(new Set());
    mocks.loadNewestSettledConfirmationAt.mockResolvedValue(new Map());
    mocks.providerHoldRuns.mockResolvedValue(new Map());
    mocks.scheduledProviderWaits.mockResolvedValue([]);
    mocks.listOpenIncidents.mockResolvedValue([]);
    mocks.listReviewAttention.mockResolvedValue(new Map());
    mocks.listBlockerAttentionBatch.mockResolvedValue({
      attention: new Map(),
      deferredRootIds: new Set(),
      nodeCount: 0,
      edgeCount: 0,
    });
    mocks.listActiveChatEndpoints.mockResolvedValue([]);
    mocks.listExternalReviewWaits.mockResolvedValue([]);
    mocks.loadSharedAttentionLivenessFacts.mockResolvedValue({
      activeRuns: [],
      activeWakes: [],
      livenessEscalationIssues: [],
      strandedRecoveryIssues: [],
      undeliveredToolDeliveries: [],
      runLinkedToolWakes: [],
      deliveredToolContinuationCandidates: [],
    });
  });

  it("starts listActiveChatEndpoints as soon as reviewsPromise yields an external-wait-eligible review, overlapping with interactions and prefilter", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000201";
    const review = {
      id: "00000000-0000-4000-8000-000000000101",
      companyId,
      identifier: "DEMO-101",
      title: "Review awaiting external response",
      status: "in_review",
      priority: "medium",
      reviewPolicy: null,
      assigneeAgentId: agentId,
      assigneeUserId: null,
      createdByAgentId: null,
      lastStatusDecisionId: "00000000-0000-4000-8000-000000000301",
      executionState: null,
      executionPolicy: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const interactionsGate = deferred<unknown[]>();
    const readDb = createSelectReadDb((fields) => {
      if (fields && "reviewPolicy" in fields) return Promise.resolve([review]);
      if (fields && "continuationPolicy" in fields) return interactionsGate.promise;
      if (fields && "reportsTo" in fields) {
        return Promise.resolve([{ id: agentId, companyId, name: "Worker", role: "engineer", reportsTo: null, status: "idle" }]);
      }
      return Promise.resolve([]);
    });

    const runPromise = loadAttentionSourceLanes({
      readDb,
      companyId,
      readCondition: sql`true`,
      dismissals: new Map(),
      timing: createAttentionReadTiming(),
      summaryOnly: true,
      countsOnly: true,
      includeQueues: false,
      includeApprovals: true,
      includeAllSources: true,
      includeJoins: true,
      openDecisionLimit: 50,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);

    interactionsGate.resolve([]);
    await runPromise;
    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
  });
});
