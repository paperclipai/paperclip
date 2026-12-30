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

function makeQueryBuilder(promise: Promise<unknown[]>) {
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
}

function createSelectReadDb(resolveSelect: (fields?: Record<string, unknown>) => Promise<unknown[]>) {
  return {
    select: (fields?: Record<string, unknown>) => makeQueryBuilder(resolveSelect(fields)),
    selectDistinct: () => makeQueryBuilder(Promise.resolve([])),
  } as unknown as Parameters<typeof loadAttentionSourceLanes>[0]["readDb"];
}

describe("loadAttentionSourceLanes external wait active-endpoint agent filter", () => {
  const companyId = "00000000-0000-4000-8000-000000000001";
  const chatAgentId = "00000000-0000-4000-8000-000000000201";
  const nonChatAgentId = "00000000-0000-4000-8000-000000000202";
  const endpoint = { id: "00000000-0000-4000-8000-000000000501", assignedAgentId: chatAgentId };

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
      strandedRecoveryIssues: [],
      undeliveredToolDeliveries: [],
      runLinkedToolWakes: [],
      deliveredToolContinuationCandidates: [],
      activeChatEndpoints: undefined,
    });
    mocks.listActiveChatEndpoints.mockResolvedValue([endpoint]);
    mocks.listExternalReviewWaits.mockResolvedValue([]);
  });

  it("skips listExternalReviewWaits when no suspect review belongs to an active chat endpoint agent and narrows IDs when mixed", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const nonChatReview = {
      id: "00000000-0000-4000-8000-000000000102",
      companyId,
      identifier: "DEMO-102",
      title: "Coding task review",
      status: "in_review",
      priority: "medium",
      reviewPolicy: null,
      assigneeAgentId: nonChatAgentId,
      assigneeUserId: null,
      createdByAgentId: null,
      lastStatusDecisionId: "00000000-0000-4000-8000-000000000302",
      executionState: null,
      executionPolicy: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    const chatReview = {
      ...nonChatReview,
      id: "00000000-0000-4000-8000-000000000101",
      identifier: "DEMO-101",
      assigneeAgentId: chatAgentId,
      lastStatusDecisionId: "00000000-0000-4000-8000-000000000301",
    };
    const agentsRows = [
      { id: chatAgentId, companyId, name: "Chat Worker", role: "engineer", reportsTo: null, status: "idle" },
      { id: nonChatAgentId, companyId, name: "Code Worker", role: "engineer", reportsTo: null, status: "idle" },
    ];

    const nonChatDb = createSelectReadDb((fields) =>
      Promise.resolve(
        fields && "reviewPolicy" in fields ? [nonChatReview] : fields && "reportsTo" in fields ? agentsRows : [],
      ),
    );
    await loadAttentionSourceLanes({
      readDb: nonChatDb,
      companyId,
      readCondition: sql<boolean>`true`,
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
      strandedRecoveryIssues: [],
      undeliveredToolDeliveries: [],
      runLinkedToolWakes: [],
      deliveredToolContinuationCandidates: [],
      activeChatEndpoints: undefined,
    });
    mocks.listActiveChatEndpoints.mockResolvedValue([endpoint]);
    mocks.listExternalReviewWaits.mockResolvedValue([]);

    const mixedDb = createSelectReadDb((fields) =>
      Promise.resolve(
        fields && "reviewPolicy" in fields
          ? [nonChatReview, chatReview]
          : fields && "reportsTo" in fields
            ? agentsRows
            : [],
      ),
    );
    await loadAttentionSourceLanes({
      readDb: mixedDb,
      companyId,
      readCondition: sql<boolean>`true`,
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
    expect(mocks.listExternalReviewWaits).toHaveBeenCalledTimes(1);
    expect(mocks.listExternalReviewWaits).toHaveBeenCalledWith(
      mixedDb,
      companyId,
      [chatReview.id],
      expect.objectContaining({ activeEndpoints: [endpoint] }),
    );
  });
});
