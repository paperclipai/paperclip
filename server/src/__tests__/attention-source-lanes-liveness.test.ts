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

function createFakeReadDb(rowsByCall: unknown[][] = []) {
  let index = 0;
  return createSelectReadDb(() => Promise.resolve(rowsByCall[index++] ?? []));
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
      activeChatEndpoints: [],
    });
  });

  it("starts loadSharedAttentionLivenessFacts as soon as blocked roots arrive without waiting on reviewAndInteractionPrePromise", async () => {
    const idleChatGate = deferred<readonly string[]>();
    const livenessGate = deferred<{
      activeRuns: [];
      activeWakes: [];
      livenessEscalationIssues: [];
      activeChatEndpoints: [];
    }>();

    mocks.loadIdleExternalChatIssueIds.mockReturnValue(idleChatGate.promise);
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

    // Yield microtasks so fastBlockedRoots resolves while idleChatGate (and thus reviews & pre-lane) is still pending.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mocks.loadSharedAttentionLivenessFacts).toHaveBeenCalledTimes(1);

    idleChatGate.resolve([]);
    livenessGate.resolve({
      activeRuns: [],
      activeWakes: [],
      livenessEscalationIssues: [],
      activeChatEndpoints: [],
    });
    await runPromise;
  });

  it("skips loadSharedAttentionLivenessFacts when both reviews and blocked roots are empty", async () => {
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

    expect(result.blockedIssues).toEqual([]);
    expect(mocks.loadSharedAttentionLivenessFacts).not.toHaveBeenCalled();
  });

  it("skips loadSharedAttentionLivenessFacts when in_review rows are all non-suspect and there are no blocked roots", async () => {
    const nonSuspectReview = {
      id: "issue-review-1",
      companyId: "company-1",
      identifier: "DEMO-2",
      title: "Active human review",
      status: "in_review",
      priority: "medium",
      reviewPolicy: null,
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      createdByAgentId: null,
      lastStatusDecisionId: null,
      executionState: null,
      executionPolicy: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const readDb = createSelectReadDb((fields) =>
      Promise.resolve(fields && "reviewPolicy" in fields ? [nonSuspectReview] : []),
    );

    const result = await loadAttentionSourceLanes({
      readDb,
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

    expect(result.pre.reviewRows).toHaveLength(1);
    expect(result.pre.suspectReviewRows).toHaveLength(0);
    expect(mocks.loadSharedAttentionLivenessFacts).not.toHaveBeenCalled();
  });

  it("does not emit unhandledRejection if loadSharedAttentionLivenessFacts rejects while another lane rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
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
      mocks.loadIdleExternalChatIssueIds.mockRejectedValue(new Error("idle chat lane failed"));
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
      ).rejects.toThrow("idle chat lane failed");

      await new Promise((resolve) => setTimeout(resolve, 10));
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

  it("overlaps loadNewestSettledConfirmationAt with companyAgentRows for agent-addressed confirmations", async () => {
    const agentsGate = deferred<Array<Record<string, unknown>>>();
    const agentAddressedConfirmation = {
      id: "interaction-1",
      issueId: "issue-confirm-1",
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "blocking",
      sourceRunId: null,
      title: "Confirm",
      summary: "Confirm action",
      changeContent: "",
      payload: { version: 1, prompt: "Approve?" },
      addresseeAgentId: "agent-paused-1",
      addresseeUserId: null,
      createdByAgentId: null,
      createdByUserId: null,
      requestedResolverPolicy: null,
      effectiveResolverPolicy: null,
      resolverPolicyProvenance: null,
      effectiveResolverPolicySource: null,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
      active: true,
      required: true,
      isDashboardIssue: false,
    };

    const readDb = createSelectReadDb((fields) =>
      fields && "isDashboardIssue" in fields
        ? Promise.resolve([agentAddressedConfirmation])
        : fields && "reportsTo" in fields
          ? agentsGate.promise
          : Promise.resolve([]),
    );

    const runPromise = loadAttentionSourceLanes({
      readDb,
      companyId: "company-1",
      readCondition: sql`true`,
      dismissals: new Map(),
      timing: createAttentionReadTiming(),
      summaryOnly: true,
      countsOnly: true,
      includeQueues: false,
      includeApprovals: false,
      includeAllSources: false,
      includeJoins: false,
      openDecisionLimit: 50,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    // Must start in parallel with companyAgentRows rather than waiting for agents to resolve.
    expect(mocks.loadNewestSettledConfirmationAt).toHaveBeenCalledTimes(1);
    expect(mocks.loadNewestSettledConfirmationAt).toHaveBeenCalledWith(
      readDb,
      "company-1",
      ["issue-confirm-1"],
    );

    agentsGate.resolve([
      { id: "agent-paused-1", companyId: "company-1", name: "Paused", role: "engineer", reportsTo: null, status: "paused" },
    ]);
    await runPromise;
    expect(mocks.loadNewestSettledConfirmationAt).toHaveBeenCalledTimes(1);
  });

  it("forwards strandedRecoveryIssues, undeliveredToolDeliveries, runLinkedToolWakes, and skipUserNames to listReviewAttention", async () => {
    const suspectReview = {
      id: "issue-suspect-1",
      companyId: "company-1",
      identifier: "DEMO-9",
      title: "Suspect agent review",
      status: "in_review",
      priority: "medium",
      reviewPolicy: null,
      assigneeAgentId: "agent-1",
      assigneeUserId: null,
      createdByAgentId: null,
      lastStatusDecisionId: null,
      executionState: null,
      executionPolicy: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const strandedRow = {
      id: "rec-1",
      companyId: "company-1",
      originKind: "stranded_issue_recovery",
      originId: "issue-suspect-1",
      status: "todo",
      createdAt: new Date("2026-12-01T00:00:00Z"),
    };
    const deliveryRow = {
      id: "req-1",
      companyId: "company-1",
      issueId: "issue-suspect-1",
      agentId: "agent-1",
      createdAt: new Date("2026-12-01T00:00:00Z"),
    };
    const runLinkedWakeRow = {
      id: "wake-1",
      runId: "run-1",
      idempotencyKey: "tool-action-response:00000000-0000-0000-0000-000000000001",
      issueId: "issue-suspect-1",
    };
    mocks.loadSharedAttentionLivenessFacts.mockResolvedValue({
      activeRuns: [],
      activeWakes: [],
      livenessEscalationIssues: [],
      strandedRecoveryIssues: [strandedRow],
      undeliveredToolDeliveries: [deliveryRow],
      runLinkedToolWakes: [runLinkedWakeRow],
      deliveredToolContinuationCandidates: [deliveryRow],
      activeChatEndpoints: [],
    });

    const readDb = createSelectReadDb((fields) =>
      Promise.resolve(
        fields && "reviewPolicy" in fields
          ? [suspectReview]
          : fields && "reportsTo" in fields
            ? [{ id: "agent-1", companyId: "company-1", name: "Worker", role: "engineer", reportsTo: null, status: "idle" }]
            : [],
      ),
    );

    await loadAttentionSourceLanes({
      readDb,
      companyId: "company-1",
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

    expect(mocks.listReviewAttention).toHaveBeenCalledTimes(1);
    const callOptions = mocks.listReviewAttention.mock.calls[0]?.[3];
    expect(callOptions?.preloaded?.strandedRecoveryIssues).toEqual([strandedRow]);
    expect(callOptions?.preloaded?.undeliveredToolDeliveries).toEqual([deliveryRow]);
    expect(callOptions?.preloaded?.runLinkedToolWakes).toEqual([runLinkedWakeRow]);
    expect(callOptions?.preloaded?.deliveredToolContinuationCandidates).toEqual([deliveryRow]);
    expect(callOptions?.preloaded?.skipUserNames).toBe(true);
  });

  it("sets loadReviewFacts false for blocked-only reads when reviews resolve empty before blocked roots", async () => {
    const blockedGate = deferred<Array<Record<string, unknown>>>();
    mocks.loadBlockedAttentionRootsFast.mockReturnValue(blockedGate.promise);

    const runPromise = loadAttentionSourceLanes({
      readDb: createFakeReadDb(),
      companyId: "company-1",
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
    blockedGate.resolve([
      {
        id: "issue-blocked-only-1",
        companyId: "company-1",
        identifier: "DEMO-10",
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
    await runPromise;

    expect(mocks.loadSharedAttentionLivenessFacts).toHaveBeenCalledWith(
      expect.anything(),
      "company-1",
      { loadActiveChatEndpoints: false, loadReviewFacts: false },
    );
  });

  it("overlaps company agents and pending/revision approvals as soon as blocked roots resolve before reviews settle", async () => {
    const idleChatGate = deferred<readonly string[]>();
    const interactionsGate = deferred<Array<Record<string, unknown>>>();
    const recoveryGate = deferred<Array<Record<string, unknown>>>();
    let agentsQueryStarted = false;
    let approvalsQueryStarted = false;

    mocks.loadIdleExternalChatIssueIds.mockReturnValue(idleChatGate.promise);
    mocks.loadBlockedAttentionRootsFast.mockResolvedValue([
      {
        id: "issue-blocked-overlap-1",
        companyId: "company-1",
        identifier: "DEMO-11",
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

    const readDb = createSelectReadDb((fields) => {
      if (fields && "isDashboardIssue" in fields) return interactionsGate.promise;
      if (fields && "sourceIssueId" in fields) return recoveryGate.promise;
      if (fields && "reportsTo" in fields) agentsQueryStarted = true;
      else if (fields && "approvalId" in fields && "issueId" in fields && "status" in fields) approvalsQueryStarted = true;
      return Promise.resolve([]);
    });

    const runPromise = loadAttentionSourceLanes({
      readDb,
      companyId: "company-1",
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

    expect(agentsQueryStarted).toBe(true);
    expect(approvalsQueryStarted).toBe(true);

    idleChatGate.resolve([]);
    interactionsGate.resolve([]);
    recoveryGate.resolve([]);
    await runPromise;
  });

  it("bounds overlapping readDb statements to ATTENTION_READ_CONCURRENCY", async () => {
    const { ATTENTION_READ_CONCURRENCY, createStatementLimitedDb } = await import(
      "../services/attention-summary-enrichment.js"
    );
    let activeStatements = 0;
    let maxActiveStatements = 0;
    let totalStatements = 0;

    const baseSession = {
      prepareQuery: () => ({
        execute: async () => {
          totalStatements += 1;
          activeStatements += 1;
          maxActiveStatements = Math.max(maxActiveStatements, activeStatements);
          await new Promise((resolve) => setTimeout(resolve, 5));
          activeStatements -= 1;
          return [];
        },
      }),
    };

    const makeBuilder = (session: typeof baseSession) => {
      const exec = () => session.prepareQuery().execute();
      const builder: Record<string, unknown> = {
        from: () => builder,
        innerJoin: () => builder,
        leftJoin: () => builder,
        where: () => builder,
        orderBy: () => builder,
        limit: () => builder,
        then: (onFulfilled?: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          exec().then(onFulfilled, onRejected),
      };
      return builder;
    };

    const rawDb = {
      session: baseSession,
      select: function (this: { session: typeof baseSession }) {
        return makeBuilder(this.session);
      },
      selectDistinct: function (this: { session: typeof baseSession }) {
        return makeBuilder(this.session);
      },
    } as unknown as Parameters<typeof loadAttentionSourceLanes>[0]["readDb"];

    const limitedDb = createStatementLimitedDb(rawDb, ATTENTION_READ_CONCURRENCY);
    await loadAttentionSourceLanes({
      readDb: limitedDb,
      companyId: "company-1",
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

    expect(totalStatements).toBeGreaterThan(ATTENTION_READ_CONCURRENCY);
    expect(maxActiveStatements).toBeLessThanOrEqual(ATTENTION_READ_CONCURRENCY);
  });

  it("skips company agent queries when all lanes are empty and skips pending/revision approvals when includeAllSources is false", async () => {
    let agentsQueryStarted = false;
    let approvalsQueryStarted = false;

    const readDb = createSelectReadDb((fields) => {
      if (fields && "reportsTo" in fields) agentsQueryStarted = true;
      else if (fields && "approvalId" in fields && "issueId" in fields && "status" in fields) approvalsQueryStarted = true;
      return Promise.resolve([]);
    });

    await loadAttentionSourceLanes({
      readDb,
      companyId: "company-1",
      readCondition: sql`true`,
      dismissals: new Map(),
      timing: createAttentionReadTiming(),
      summaryOnly: true,
      countsOnly: true,
      includeQueues: false,
      includeApprovals: true,
      includeAllSources: false,
      includeJoins: false,
      openDecisionLimit: 50,
    });

    expect(agentsQueryStarted).toBe(false);
    expect(approvalsQueryStarted).toBe(false);
  });

  it("starts company pending/revision approvals eagerly in Wave 1 before blocked roots or reviews resolve", async () => {
    const blockedGate = deferred<Array<Record<string, unknown>>>();
    const idleChatGate = deferred<readonly string[]>();
    mocks.loadBlockedAttentionRootsFast.mockReturnValue(blockedGate.promise);
    mocks.loadIdleExternalChatIssueIds.mockReturnValue(idleChatGate.promise);

    const reviewRow = {
      id: "00000000-0000-4000-8000-000000000101",
      companyId: "company-1",
      identifier: "DEMO-21",
      title: "Review first",
      status: "in_review",
      priority: "medium",
      reviewPolicy: null,
      assigneeAgentId: null,
      assigneeUserId: "user-1",
      createdByAgentId: null,
      lastStatusDecisionId: null,
      executionState: null,
      executionPolicy: null,
      monitorNextCheckAt: null,
      monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"),
      updatedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const blockedApprovalRow = {
      issueId: "00000000-0000-4000-8000-000000000202",
      approvalId: "00000000-0000-4000-8000-000000000303",
      status: "pending",
      createdAt: new Date("2026-12-01T00:00:00Z"),
    };
    let approvalsStartedInWave1 = false;
    let approvalCalls = 0;

    const readDb = createSelectReadDb((fields) => {
      if (fields && "reviewPolicy" in fields) return Promise.resolve([reviewRow]);
      if (fields && "approvalId" in fields && "issueId" in fields && "status" in fields) {
        approvalCalls += 1;
        approvalsStartedInWave1 = true;
        return Promise.resolve([blockedApprovalRow]);
      }
      return Promise.resolve([]);
    });

    const runPromise = loadAttentionSourceLanes({
      readDb,
      companyId: "company-1",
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
    expect(approvalsStartedInWave1).toBe(true);
    expect(approvalCalls).toBe(1);

    idleChatGate.resolve([]);
    blockedGate.resolve([{
      id: "00000000-0000-4000-8000-000000000202", companyId: "company-1", identifier: "DEMO-22", title: "Blocked after review",
      status: "blocked", priority: "medium", parentId: null, reviewPolicy: null, assigneeAgentId: null,
      assigneeUserId: null, createdByAgentId: null, createdAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"),
    }]);
    const result = await runPromise;

    expect(approvalCalls).toBe(1);
    expect(result.pre.pendingOrRevisionApprovalFacts).toEqual([
      {
        id: blockedApprovalRow.approvalId,
        companyId: "company-1",
        issueId: blockedApprovalRow.issueId,
        status: "pending",
        createdAt: blockedApprovalRow.createdAt,
      },
    ]);
  });

  it("does not emit unhandledRejection if Wave-1 pending/revision approvals reject after a sibling Wave-1 lane rejects", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const approvalsGate = deferred<unknown[]>();
      mocks.loadBlockedAttentionRootsFast.mockRejectedValue(new Error("blocked lane boom"));

      const readDb = createSelectReadDb((fields) =>
        fields && "approvalId" in fields && "issueId" in fields && "status" in fields
          ? approvalsGate.promise
          : Promise.resolve([]),
      );

      await expect(
        loadAttentionSourceLanes({
          readDb,
          companyId: "company-1",
          readCondition: sql`true`,
          dismissals: new Map(),
          timing: createAttentionReadTiming(),
          summaryOnly: true,
          countsOnly: true,
          includeQueues: false,
          includeApprovals: true,
          includeAllSources: true,
          includeJoins: false,
          openDecisionLimit: 50,
        }),
      ).rejects.toThrow("blocked lane boom");

      approvalsGate.reject(new Error("approvals wave-1 boom"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("overlaps listExternalReviewWaits with loadSharedAttentionLivenessFacts inside lane_review_liveness timing and scans chat_endpoints once", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000201";
    const review = {
      id: "00000000-0000-4000-8000-000000000101", companyId, identifier: "DEMO-101", title: "Review awaiting external response",
      status: "in_review", priority: "medium", reviewPolicy: null, assigneeAgentId: agentId, assigneeUserId: null,
      createdByAgentId: null, lastStatusDecisionId: "00000000-0000-4000-8000-000000000301", executionState: null,
      executionPolicy: null, monitorNextCheckAt: null, monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const endpoint = { id: "00000000-0000-4000-8000-000000000501", assignedAgentId: agentId };
    const waitRow = { id: review.lastStatusDecisionId, companyId, issueId: review.id, status: "waiting", createdAt: review.createdAt };
    const sharedFacts = {
      activeRuns: [], activeWakes: [], livenessEscalationIssues: [], strandedRecoveryIssues: [],
      undeliveredToolDeliveries: [], runLinkedToolWakes: [], deliveredToolContinuationCandidates: [], activeChatEndpoints: undefined,
    };
    const sharedGate = deferred<typeof sharedFacts>();
    const waitsGate = deferred<Array<typeof waitRow>>();
    const idleChatGate = deferred<readonly string[]>();
    let fakeNow = 1_000;
    const nowSpy = vi.spyOn(performance, "now").mockImplementation(() => fakeNow);
    mocks.loadIdleExternalChatIssueIds.mockReturnValue(idleChatGate.promise);
    mocks.loadBlockedAttentionRootsFast.mockResolvedValue([{
      id: "00000000-0000-4000-8000-000000000401", companyId, identifier: "DEMO-401", title: "Blocked task",
      status: "blocked", priority: "medium", parentId: null, reviewPolicy: null, assigneeAgentId: null,
      assigneeUserId: null, createdByAgentId: null, createdAt: review.createdAt, updatedAt: review.createdAt,
    }]);
    mocks.loadSharedAttentionLivenessFacts.mockReturnValue(sharedGate.promise);
    let lazyExecutions = 0;
    const { listActiveChatEndpoints: realListActiveChatEndpoints } = await vi.importActual<
      typeof import("../services/native-runtime/external-review-wait.js")
    >("../services/native-runtime/external-review-wait.js");
    const lazyDb = {
      select: () => {
        const b: Record<string, unknown> = {
          from: () => b, where: () => b,
          then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { lazyExecutions += 1; return Promise.resolve([endpoint]).then(res, rej); },
        };
        return b;
      },
    } as unknown as Parameters<typeof loadAttentionSourceLanes>[0]["readDb"];
    mocks.listActiveChatEndpoints.mockImplementation(() => realListActiveChatEndpoints(lazyDb, companyId));
    mocks.listExternalReviewWaits.mockReturnValue(waitsGate.promise);

    const timing = createAttentionReadTiming();
    const readDb = createSelectReadDb((fields) => Promise.resolve(
      fields && "reviewPolicy" in fields ? [review]
        : fields && "reportsTo" in fields ? [{ id: agentId, companyId, name: "Worker", role: "engineer", reportsTo: null, status: "idle" }] : [],
    ));
    try {
      const runPromise = loadAttentionSourceLanes({
        readDb, companyId, readCondition: sql`true`, dismissals: new Map(), timing,
        summaryOnly: true, countsOnly: true, includeQueues: false, includeApprovals: true,
        includeAllSources: true, includeJoins: true, openDecisionLimit: 50,
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.loadSharedAttentionLivenessFacts).toHaveBeenCalledWith(readDb, companyId, { loadActiveChatEndpoints: false, loadReviewFacts: true });
      expect(mocks.listActiveChatEndpoints).not.toHaveBeenCalled();

      idleChatGate.resolve([]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
      expect(lazyExecutions).toBe(1);
      expect(mocks.listExternalReviewWaits).toHaveBeenCalledTimes(1);
      expect(mocks.listExternalReviewWaits).toHaveBeenCalledWith(
        readDb, companyId, [review.id], expect.objectContaining({ traceSubPhase: expect.any(Function), activeEndpoints: [endpoint] }),
      );

      fakeNow += 42.5;
      waitsGate.resolve([waitRow]);
      sharedGate.resolve(sharedFacts);
      await runPromise;

      expect(lazyExecutions).toBe(1);
      expect(timing.header()).toContain("attention_lane_review_liveness;dur=42.5");
      const callOptions = mocks.listReviewAttention.mock.calls[0]?.[3];
      expect(callOptions?.preloaded?.activeChatEndpoints).toEqual([endpoint]);
      expect(await callOptions?.readExternalReviewWaits([review.id])).toEqual([waitRow]);
      expect(await callOptions?.readExternalReviewWaits(["00000000-0000-4000-8000-000000000999"])).toEqual([]);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("skips listExternalReviewWaits when active endpoints are empty and avoids unhandledRejection on dual failure", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000201";
    const review = {
      id: "00000000-0000-4000-8000-000000000101", companyId, identifier: "DEMO-101", title: "Review awaiting external response",
      status: "in_review", priority: "medium", reviewPolicy: null, assigneeAgentId: agentId, assigneeUserId: null,
      createdByAgentId: null, lastStatusDecisionId: "00000000-0000-4000-8000-000000000301", executionState: null,
      executionPolicy: null, monitorNextCheckAt: null, monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"),
    };
    const readDb = createSelectReadDb((fields) => Promise.resolve(
      fields && "reviewPolicy" in fields ? [review]
        : fields && "reportsTo" in fields ? [{ id: agentId, companyId, name: "Worker", role: "engineer", reportsTo: null, status: "idle" }] : [],
    ));
    const opts = () => ({
      readDb, companyId, readCondition: sql<boolean>`true`, dismissals: new Map(), timing: createAttentionReadTiming(),
      summaryOnly: true, countsOnly: true, includeQueues: false, includeApprovals: true,
      includeAllSources: true, includeJoins: true, openDecisionLimit: 50,
    });
    await loadAttentionSourceLanes(opts());
    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
    expect(mocks.listExternalReviewWaits).not.toHaveBeenCalled();
    expect(mocks.listReviewAttention.mock.calls[0]?.[3]?.preloaded?.activeChatEndpoints).toEqual([]);

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      mocks.listActiveChatEndpoints.mockResolvedValue([{ id: "00000000-0000-4000-8000-000000000501", assignedAgentId: agentId }]);
      mocks.loadSharedAttentionLivenessFacts.mockRejectedValue(new Error("shared boom"));
      mocks.listExternalReviewWaits.mockRejectedValue(new Error("waits boom"));
      await expect(loadAttentionSourceLanes(opts())).rejects.toThrow(/shared boom|waits boom/);
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("starts listActiveChatEndpoints as soon as reviewsPromise yields an external-wait-eligible review, overlapping with interactions and prefilter", async () => {
    const companyId = "00000000-0000-4000-8000-000000000001";
    const agentId = "00000000-0000-4000-8000-000000000201";
    const review = {
      id: "00000000-0000-4000-8000-000000000101", companyId, identifier: "DEMO-101", title: "Review awaiting external response",
      status: "in_review", priority: "medium", reviewPolicy: null, assigneeAgentId: agentId, assigneeUserId: null,
      createdByAgentId: null, lastStatusDecisionId: "00000000-0000-4000-8000-000000000301", executionState: null,
      executionPolicy: null, monitorNextCheckAt: null, monitorAttemptCount: 0,
      createdAt: new Date("2026-12-01T00:00:00Z"), updatedAt: new Date("2026-12-01T00:00:00Z"),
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
      readDb, companyId, readCondition: sql`true`, dismissals: new Map(), timing: createAttentionReadTiming(),
      summaryOnly: true, countsOnly: true, includeQueues: false, includeApprovals: true,
      includeAllSources: true, includeJoins: true, openDecisionLimit: 50,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    // Even while interactionsPromise is still pending (so lane_review_prefilter hasn't started yet),
    // listActiveChatEndpoints has ALREADY kicked off in parallel!
    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);

    interactionsGate.resolve([]);
    await runPromise;
    expect(mocks.listActiveChatEndpoints).toHaveBeenCalledTimes(1);
  });
});
