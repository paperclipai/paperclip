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
}));

vi.mock("../services/issue-review-attention-queries.js", async () => {
  const actual = await vi.importActual<typeof import("../services/issue-review-attention-queries.js")>(
    "../services/issue-review-attention-queries.js",
  );
  return {
    ...actual,
    loadSharedAttentionLivenessFacts: mocks.loadSharedAttentionLivenessFacts,
  };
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
  budgetService: () => ({
    listOpenIncidents: mocks.listOpenIncidents,
  }),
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

import { loadAttentionSourceLanes } from "../services/attention-source-lanes.js";

function createFakeReadDb(rowsByCall: unknown[][] = []) {
  let index = 0;
  const makeBuilder = () => {
    const rows = rowsByCall[index++] ?? [];
    const promise = Promise.resolve(rows);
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
    select: () => makeBuilder(),
    selectDistinct: () => makeBuilder(),
  } as unknown as Parameters<typeof loadAttentionSourceLanes>[0]["readDb"];
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("loadAttentionSourceLanes shared liveness overlap and rejection safety", () => {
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
    mocks.loadSharedAttentionLivenessFacts.mockResolvedValue({
      activeRuns: [],
      activeWakes: [],
      livenessEscalationIssues: [],
      activeChatEndpoints: [],
    });
  });

  it("starts loadSharedAttentionLivenessFacts in parallel with phase-1 lanes instead of waiting on reviewAndInteractionPrePromise", async () => {
    const blockedGate = deferred<unknown[]>();
    const livenessGate = deferred<{
      activeRuns: [];
      activeWakes: [];
      livenessEscalationIssues: [];
      activeChatEndpoints: [];
    }>();

    mocks.loadBlockedAttentionRootsFast.mockReturnValue(blockedGate.promise);
    mocks.loadSharedAttentionLivenessFacts.mockReturnValue(livenessGate.promise);

    const runPromise = loadAttentionSourceLanes({
      readDb: createFakeReadDb(),
      companyId: "company-1",
      readCondition: sql`true`,
      dismissals: new Map(),
      timing: createAttentionReadTiming(),
      summaryOnly: false,
      countsOnly: false,
      includeQueues: false,
      includeApprovals: true,
      includeAllSources: true,
      includeJoins: true,
      openDecisionLimit: 50,
    });

    // Yield a microtask so phase-1 lanes are kicked off while blockedGate is still pending.
    await Promise.resolve();

    expect(mocks.loadSharedAttentionLivenessFacts).toHaveBeenCalledTimes(1);

    blockedGate.resolve([]);
    livenessGate.resolve({
      activeRuns: [],
      activeWakes: [],
      livenessEscalationIssues: [],
      activeChatEndpoints: [],
    });
    await runPromise;
  });

  it("does not emit unhandledRejection if loadSharedAttentionLivenessFacts rejects when no reviews or blocked roots need it", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      mocks.loadSharedAttentionLivenessFacts.mockRejectedValue(new Error("liveness query boom"));

      const result = await loadAttentionSourceLanes({
        readDb: createFakeReadDb(),
        companyId: "company-1",
        readCondition: sql`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: false,
        countsOnly: false,
        includeQueues: false,
        includeApprovals: true,
        includeAllSources: true,
        includeJoins: true,
        openDecisionLimit: 50,
      });

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(result.blockedIssues).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("propagates loadSharedAttentionLivenessFacts rejection when blocked roots require it", async () => {
    mocks.loadBlockedAttentionRootsFast.mockResolvedValue([
      {
        id: "issue-blocked-1",
        companyId: "company-1",
        identifier: "DEMO-1",
        title: "Blocked task",
        status: "blocked",
        priority: "medium",
        parentId: null,
        reviewPolicy: null,
        assigneeAgentId: null,
        assigneeUserId: null,
        createdByAgentId: null,
        createdAt: new Date("2026-12-01T00:00:00Z"),
        updatedAt: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    mocks.loadSharedAttentionLivenessFacts.mockRejectedValue(new Error("liveness query boom"));

    await expect(
      loadAttentionSourceLanes({
        readDb: createFakeReadDb(),
        companyId: "company-1",
        readCondition: sql`true`,
        dismissals: new Map(),
        timing: createAttentionReadTiming(),
        summaryOnly: false,
        countsOnly: false,
        includeQueues: false,
        includeApprovals: true,
        includeAllSources: true,
        includeJoins: true,
        openDecisionLimit: 50,
      }),
    ).rejects.toThrow("liveness query boom");
  });

  it("skips loadSharedAttentionLivenessFacts when includeAllSources is false", async () => {
    await loadAttentionSourceLanes({
      readDb: createFakeReadDb(),
      companyId: "company-1",
      readCondition: sql`true`,
      dismissals: new Map(),
      timing: createAttentionReadTiming(),
      summaryOnly: false,
      countsOnly: false,
      includeQueues: false,
      includeApprovals: true,
      includeAllSources: false,
      includeJoins: false,
      openDecisionLimit: 50,
    });

    expect(mocks.loadSharedAttentionLivenessFacts).not.toHaveBeenCalled();
  });
});
