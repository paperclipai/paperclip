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

function createReviewReadDb(reviewRows: unknown[], agentRows: unknown[]) {
  const makeBuilder = (rows: unknown[]) => {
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
    select: (fields?: Record<string, unknown>) =>
      makeBuilder(
        fields && "reviewPolicy" in fields
          ? reviewRows
          : fields && "reportsTo" in fields
            ? agentRows
            : [],
      ),
    selectDistinct: () => makeBuilder([]),
  } as unknown as Parameters<typeof loadAttentionSourceLanes>[0]["readDb"];
}

const suspectReviewWithDecision = {
  id: "00000000-0000-4000-8000-000000000101",
  companyId: "00000000-0000-4000-8000-000000000001",
  identifier: "DEMO-101",
  title: "Review awaiting external response",
  status: "in_review",
  priority: "medium",
  reviewPolicy: null,
  assigneeAgentId: "00000000-0000-4000-8000-000000000201",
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

const activeWorkerAgent = {
  id: "00000000-0000-4000-8000-000000000201",
  companyId: "00000000-0000-4000-8000-000000000001",
  name: "Worker",
  role: "engineer",
  reportsTo: null,
  status: "idle",
};

const activeEndpointRow = {
  id: "00000000-0000-4000-8000-000000000501",
  assignedAgentId: activeWorkerAgent.id,
};

const blockedRootRow = {
  id: "00000000-0000-4000-8000-000000000401",
  companyId: suspectReviewWithDecision.companyId,
  identifier: "DEMO-401",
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
};

const emptySharedFacts = {
  activeRuns: [],
  activeWakes: [],
  livenessEscalationIssues: [],
  strandedRecoveryIssues: [],
  undeliveredToolDeliveries: [],
  runLinkedToolWakes: [],
  deliveredToolContinuationCandidates: [],
  activeChatEndpoints: undefined,
};

describe("attention external review waits overlap", () => {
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
    mocks.listActiveChatEndpoints.mockResolvedValue([activeEndpointRow]);
    mocks.listExternalReviewWaits.mockResolvedValue([]);
    mocks.loadSharedAttentionLivenessFacts.mockResolvedValue(emptySharedFacts);
  });

  it("starts listExternalReviewWaits in parallel with loadSharedAttentionLivenessFacts inside lane_review_liveness timing", async () => {
    const sharedGate = deferred<typeof emptySharedFacts>();
    const waitRow = {
      id: "00000000-0000-4000-8000-000000000301",
      companyId: suspectReviewWithDecision.companyId,
      issueId: suspectReviewWithDecision.id,
      status: "waiting",
      createdAt: new Date("2026-12-01T00:00:00Z"),
    };
    let fakeNow = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    const waitsGate = deferred<Array<typeof waitRow>>();
    mocks.loadSharedAttentionLivenessFacts.mockReturnValue(sharedGate.promise);
    mocks.listExternalReviewWaits.mockReturnValue(waitsGate.promise);

    const timing = createAttentionReadTiming();
    const readDb = createReviewReadDb([suspectReviewWithDecision], [activeWorkerAgent]);
    try {
      const runPromise = loadAttentionSourceLanes({
        readDb,
        companyId: suspectReviewWithDecision.companyId,
        readCondition: sql`true`,
        dismissals: new Map(),
        timing,
        summaryOnly: true,
        countsOnly: true,
        includeQueues: false,
        includeApprovals: true,
        includeAllSources: true,
        includeJoins: true,
        openDecisionLimit: 50,
      });

      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(mocks.loadSharedAttentionLivenessFacts).toHaveBeenCalledWith(
        readDb,
        suspectReviewWithDecision.companyId,
        { loadActiveChatEndpoints: false, loadReviewFacts: true },
      );
      expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
      expect(mocks.listExternalReviewWaits).toHaveBeenCalledTimes(1);
      expect(mocks.listExternalReviewWaits).toHaveBeenCalledWith(
        readDb,
        suspectReviewWithDecision.companyId,
        [suspectReviewWithDecision.id],
        expect.objectContaining({
          traceSubPhase: expect.any(Function),
          activeEndpoints: [activeEndpointRow],
        }),
      );

      fakeNow += 42.5;
      waitsGate.resolve([waitRow]);
      sharedGate.resolve(emptySharedFacts);
      await runPromise;

      expect(timing.header()).toContain("attention_lane_review_liveness;dur=42.5");
      const callOptions = mocks.listReviewAttention.mock.calls[0]?.[3];
      expect(callOptions?.preloaded?.activeChatEndpoints).toEqual([activeEndpointRow]);
      expect(typeof callOptions?.readExternalReviewWaits).toBe("function");
      expect(await callOptions.readExternalReviewWaits([suspectReviewWithDecision.id])).toEqual([waitRow]);
      expect(await callOptions.readExternalReviewWaits(["00000000-0000-4000-8000-000000000999"])).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("queries chat_endpoints strictly once and overlaps listExternalReviewWaits when blocked roots start shared facts first", async () => {
    const sharedGate = deferred<typeof emptySharedFacts>();
    const idleChatGate = deferred<readonly string[]>();
    mocks.loadIdleExternalChatIssueIds.mockReturnValue(idleChatGate.promise);
    mocks.loadBlockedAttentionRootsFast.mockResolvedValue([blockedRootRow]);
    mocks.loadSharedAttentionLivenessFacts.mockReturnValue(sharedGate.promise);

    const readDb = createReviewReadDb([suspectReviewWithDecision], [activeWorkerAgent]);
    const runPromise = loadAttentionSourceLanes({
      readDb,
      companyId: suspectReviewWithDecision.companyId,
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
    expect(mocks.loadSharedAttentionLivenessFacts).toHaveBeenCalledWith(
      readDb,
      suspectReviewWithDecision.companyId,
      { loadActiveChatEndpoints: false, loadReviewFacts: true },
    );
    expect(mocks.listActiveChatEndpoints).not.toHaveBeenCalled();

    idleChatGate.resolve([]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.listExternalReviewWaits).toHaveBeenCalledTimes(1);
    expect(mocks.listExternalReviewWaits).toHaveBeenCalledWith(
      readDb,
      suspectReviewWithDecision.companyId,
      [suspectReviewWithDecision.id],
      expect.objectContaining({ activeEndpoints: [activeEndpointRow] }),
    );

    sharedGate.resolve(emptySharedFacts);
    await runPromise;

    const callOptions = mocks.listReviewAttention.mock.calls[0]?.[3];
    expect(callOptions?.preloaded?.activeChatEndpoints).toEqual([activeEndpointRow]);
  });

  it("skips listExternalReviewWaits when listActiveChatEndpoints returns empty", async () => {
    mocks.listActiveChatEndpoints.mockResolvedValue([]);

    const readDb = createReviewReadDb([suspectReviewWithDecision], [activeWorkerAgent]);
    await loadAttentionSourceLanes({
      readDb,
      companyId: suspectReviewWithDecision.companyId,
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

    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.listExternalReviewWaits).not.toHaveBeenCalled();
    const callOptions = mocks.listReviewAttention.mock.calls[0]?.[3];
    expect(callOptions?.preloaded?.activeChatEndpoints).toEqual([]);
    expect(await callOptions?.readExternalReviewWaits([suspectReviewWithDecision.id])).toEqual([]);
  });

  it("does not emit unhandledRejection when both loadSharedAttentionLivenessFacts and listExternalReviewWaits reject", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      mocks.loadSharedAttentionLivenessFacts.mockRejectedValue(new Error("shared boom"));
      mocks.listExternalReviewWaits.mockRejectedValue(new Error("waits boom"));

      const readDb = createReviewReadDb([suspectReviewWithDecision], [activeWorkerAgent]);
      await expect(
        loadAttentionSourceLanes({
          readDb,
          companyId: suspectReviewWithDecision.companyId,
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
        }),
      ).rejects.toThrow(/shared boom|waits boom/);

      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
