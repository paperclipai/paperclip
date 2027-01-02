import express from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { afterAll, afterEach, beforeAll } from "vitest";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import {
  createDb,
  companies,
  companyMemberships,
  authUsers,
  agents,
  activityLog,
  costEvents,
  financeEvents,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import { costService, createCostEventInTransaction } from "../services/costs.ts";
import { createIssueCostSummaryReadTiming } from "../services/issue-cost-summary-timing.js";
import { financeService } from "../services/finance.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { hoistModuleGraph } from "./helpers/hoist-module-graph.js";
import { captureClientQueries, captureTransactionQueries, type CapturedQuery, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";
import { seedByProjectCompanyFixture } from "./helpers/costs-by-project-fixture.js";

function makeDb(overrides: Record<string, unknown> = {}) {
  const selectChain = {
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    leftJoin: vi.fn().mockReturnThis(),
    innerJoin: vi.fn().mockReturnThis(),
    groupBy: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit: vi.fn().mockReturnThis(),
    then: vi.fn().mockResolvedValue([]),
  };

  const thenableChain = Object.assign(Promise.resolve([]), selectChain);

  return {
    select: vi.fn().mockReturnValue(thenableChain),
    insert: vi.fn().mockReturnValue({
      values: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([]) }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue([]) }),
    }),
    ...overrides,
  };
}

const mockCompanyService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));
const mockAgentService = vi.hoisted(() => ({
  getById: vi.fn(),
  update: vi.fn(),
}));
const mockIssueService = vi.hoisted(() => ({
  getById: vi.fn(),
  getByIdentifier: vi.fn(),
}));
const mockHeartbeatService = vi.hoisted(() => ({
  cancelBudgetScopeWork: vi.fn().mockResolvedValue(undefined),
}));
const mockLogActivity = vi.hoisted(() => vi.fn());
const mockFetchAllQuotaWindows = vi.hoisted(() => vi.fn());
const mockCostService = vi.hoisted(() => ({
  createEvent: vi.fn(),
  summary: vi.fn().mockResolvedValue({ spendCents: 0 }),
  byAgent: vi.fn().mockResolvedValue([]),
  byAgentModel: vi.fn().mockResolvedValue([]),
  byProvider: vi.fn().mockResolvedValue([]),
  byBiller: vi.fn().mockResolvedValue([]),
  issueTreeSummary: vi.fn().mockResolvedValue({
    issueId: "issue-1",
    issueCount: 1,
    includeDescendants: true,
    costCents: 0,
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    runCount: 0,
    runtimeMs: 0,
  }),
  windowSpend: vi.fn().mockResolvedValue([]),
  byProject: vi.fn().mockResolvedValue([]),
}));
const mockFinanceService = vi.hoisted(() => ({
  createEvent: vi.fn(),
  summary: vi.fn().mockResolvedValue({ debitCents: 0, creditCents: 0, netCents: 0, estimatedDebitCents: 0, eventCount: 0 }),
  byBiller: vi.fn().mockResolvedValue([]),
  byKind: vi.fn().mockResolvedValue([]),
  list: vi.fn().mockResolvedValue([]),
}));
const mockBudgetService = vi.hoisted(() => ({
  overview: vi.fn().mockResolvedValue({
    companyId: "company-1",
    policies: [],
    activeIncidents: [],
    pausedAgentCount: 0,
    pausedProjectCount: 0,
    pendingApprovalCount: 0,
  }),
  upsertPolicy: vi.fn(),
  resolveIncident: vi.fn(),
}));
const mockDescribeAgentUnpricedUsage = vi.hoisted(() => vi.fn());
const mockAccessService = vi.hoisted(() => ({
  decide: vi.fn(),
}));

function registerModuleMocks() {
  vi.doMock("../services/index.js", () => ({
    accessService: () => mockAccessService,
    budgetService: () => mockBudgetService,
    costService: () => mockCostService,
    financeService: () => mockFinanceService,
    companyService: () => mockCompanyService,
    agentService: () => mockAgentService,
    issueService: () => mockIssueService,
    heartbeatService: () => mockHeartbeatService,
    logActivity: mockLogActivity,
  }));

  vi.doMock("../services/budgets.js", async (importOriginal) => ({
    ...await importOriginal<typeof import("../services/budgets.js")>(),
    describeAgentUnpricedUsage: mockDescribeAgentUnpricedUsage,
  }));

  vi.doMock("../services/quota-windows.js", () => ({
    fetchAllQuotaWindows: mockFetchAllQuotaWindows,
  }));
}

/** Drops the snapshot's company check and the API-equivalent query that the cost reports also run. */
function reportQueries(queries: readonly CapturedQuery[]): CapturedQuery[] {
  return queries.filter(
    ({ query }) => !/\bfinal_receipt\b/.test(query) && !/^\s*select "id" from "companies"/i.test(query),
  );
}

describe("cost routes", () => {
  const routeModules = hoistModuleGraph(registerModuleMocks, async () => {
    const [costsRouteModule, middlewareModule] = await Promise.all([
      vi.importActual<typeof import("../routes/costs.js")>("../routes/costs.js"),
      vi.importActual<typeof import("../middleware/index.js")>("../middleware/index.js"),
    ]);
    return { ...costsRouteModule, errorHandler: middlewareModule.errorHandler };
  });

  function createApp() {
    const { costRoutes, errorHandler } = routeModules.value;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: "board-user", source: "local_implicit" };
      next();
    });
    app.use("/api", costRoutes(makeDb() as any));
    app.use(errorHandler);
    return app;
  }

  function createAppWithActor(actor: any) {
    const { costRoutes, errorHandler } = routeModules.value;
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", costRoutes(makeDb() as any));
    app.use(errorHandler);
    return app;
  }

  function loadCostParsers() {
    const { parseCostDateRange, parseCostLimit } = routeModules.value;
    return { parseCostDateRange, parseCostLimit };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockAccessService.decide.mockReset();
    mockAccessService.decide.mockResolvedValue({
      allowed: true,
      action: "company_scope:read",
      reason: "allow_test",
      explanation: "Allowed by test mock.",
    });
    mockCompanyService.update.mockResolvedValue({
      id: "company-1",
      name: "Paperclip",
      budgetMonthlyCents: 100,
      spentMonthlyCents: 0,
    });
    mockAgentService.getById.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      name: "Budget Agent",
      budgetMonthlyCents: 100,
      spentMonthlyCents: 0,
    });
    mockAgentService.update.mockResolvedValue({
      id: "agent-1",
      companyId: "company-1",
      name: "Budget Agent",
      budgetMonthlyCents: 100,
      spentMonthlyCents: 0,
    });
    mockIssueService.getById.mockResolvedValue({
      id: "issue-1",
      companyId: "company-1",
      identifier: "PC1A2-1",
    });
    mockIssueService.getByIdentifier.mockResolvedValue({
      id: "issue-1",
      companyId: "company-1",
      identifier: "PC1A2-1",
    });
    mockBudgetService.upsertPolicy.mockResolvedValue(undefined);
  });

  it("accepts valid ISO date strings", async () => {
    const { parseCostDateRange } = loadCostParsers();
    expect(parseCostDateRange({
      from: "2026-01-01T00:00:00.000Z",
      to: "2026-01-31T23:59:59.999Z",
    })).toEqual({
      from: new Date("2026-01-01T00:00:00.000Z"),
      to: new Date("2026-01-31T23:59:59.999Z"),
    });
  });

  it("requires an explicit all-time request and rejects conflicting ranges", () => {
    const { parseCostDateRange } = loadCostParsers();
    expect(parseCostDateRange({})).toBeUndefined();
    expect(parseCostDateRange({ period: "all" })).toEqual({ allTime: true });
    for (const input of [
      { from: "2026-09-02", to: "2026-09-01" },
      { from: ["2026-09-01"] },
      { from: "2026-02-30" },
      { from: "" },
      { from: "09/01/2026" },
      { period: "all", from: "2026-09-01" },
      { period: "unknown" },
    ]) expect(() => parseCostDateRange(input)).toThrow();
  });

  it("returns 400 for an invalid 'from' date string", async () => {
    const { parseCostDateRange } = loadCostParsers();
    expect(() => parseCostDateRange({ from: "not-a-date" })).toThrow(/invalid 'from' date/i);
  });

  it("returns 400 for an invalid 'to' date string", async () => {
    const { parseCostDateRange } = loadCostParsers();
    expect(() => parseCostDateRange({ to: "banana" })).toThrow(/invalid 'to' date/i);
  });

  it("returns finance summary rows for valid requests", async () => {
    const app = createApp();
    const res = await request(app)
      .get("/api/companies/company-1/costs/finance-summary")
      .query({ from: "2026-02-01T00:00:00.000Z", to: "2026-02-28T23:59:59.999Z" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      debitCents: 0,
      creditCents: 0,
      netCents: 0,
      estimatedDebitCents: 0,
      eventCount: 0,
    });
  });

  it("returns issue subtree cost summaries for issue refs", async () => {
    const app = createApp();
    const res = await request(app).get("/api/issues/pc1a2-1/cost-summary");

    expect(res.status).toBe(200);
    expect(res.headers["server-timing"]).toContain("paperclip_cost_summary");
    expect(mockIssueService.getByIdentifier).toHaveBeenCalledWith("PC1A2-1");
    expect(mockCostService.issueTreeSummary).toHaveBeenCalledWith("company-1", "issue-1", {
      excludeRoot: false,
    });
    expect(res.body).toEqual({
      issueId: "issue-1",
      issueCount: 1,
      includeDescendants: true,
      costCents: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      runCount: 0,
      runtimeMs: 0,
    });
  });

  it("returns 400 for invalid finance event list limits", async () => {
    const { parseCostLimit } = loadCostParsers();
    for (const limit of ["0", "25garbage", "1.5", ["25"], "501"]) expect(() => parseCostLimit({ limit })).toThrow(/invalid 'limit'/i);
  });

  it("accepts valid finance event list limits", async () => {
    const { parseCostLimit } = loadCostParsers();
    expect(parseCostLimit({ limit: "25" })).toBe(25);
  });

  it("rejects company budget updates for board users outside the company", async () => {
    const app = createAppWithActor({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-2"],
    });

    const res = await request(app)
      .patch("/api/companies/company-1/budgets")
      .send({ budgetMonthlyCents: 2500 });

    expect(res.status).toBe(403);
    expect(mockCompanyService.update).not.toHaveBeenCalled();
  });

  it("serves an agent's unpriced usage only to readers of its company", async () => {
    const path = "/api/companies/company-1/budgets/agents/agent-1/unpriced-usage";
    mockDescribeAgentUnpricedUsage.mockResolvedValue({ models: ["model-a"], policies: [] });

    const allowed = await request(createApp()).get(path);
    expect(allowed.status).toBe(200);
    expect(allowed.body).toEqual({ models: ["model-a"], policies: [] });
    expect(mockDescribeAgentUnpricedUsage).toHaveBeenCalledTimes(1);

    const outsider = await request(createAppWithActor({
      type: "board", userId: "board-user", source: "session", isInstanceAdmin: false, companyIds: ["company-2"],
    })).get(path);
    expect(outsider.status).toBe(403);

    mockAgentService.getById.mockResolvedValue({ id: "agent-1", companyId: "company-2" });
    const foreignAgent = await request(createApp()).get(path);
    expect(foreignAgent.status).toBe(404);
    expect(mockDescribeAgentUnpricedUsage).toHaveBeenCalledTimes(1);
  });

  it("rejects agent budget updates for board users outside the agent company", async () => {
    const app = createAppWithActor({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-2"],
    });

    const res = await request(app)
      .patch("/api/agents/agent-1/budgets")
      .send({ budgetMonthlyCents: 2500 });

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Agent not found");
    expect(mockAgentService.update).not.toHaveBeenCalled();
  });

  it("rejects agent budget updates from the target agent without changing the budget policy", async () => {
    const app = createAppWithActor({
      type: "agent",
      agentId: "agent-1",
      companyId: "company-1",
      runId: "run-1",
    });

    const res = await request(app)
      .patch("/api/agents/agent-1/budgets")
      .send({ budgetMonthlyCents: 2500 });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "User access required", code: "board_access_required" });
    expect(mockAgentService.update).not.toHaveBeenCalled();
    expect(mockBudgetService.upsertPolicy).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("rejects agent budget updates from another same-company agent without changing the budget policy", async () => {
    const app = createAppWithActor({
      type: "agent",
      agentId: "agent-2",
      companyId: "company-1",
      runId: "run-2",
    });

    const res = await request(app)
      .patch("/api/agents/agent-1/budgets")
      .send({ budgetMonthlyCents: 2500 });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ error: "User access required", code: "board_access_required" });
    expect(mockAgentService.update).not.toHaveBeenCalled();
    expect(mockBudgetService.upsertPolicy).not.toHaveBeenCalled();
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("allows authorized board users to update an agent budget and budget policy", async () => {
    mockAgentService.getById.mockResolvedValueOnce({ id: "agent-1", companyId: "company-1", name: "Budget Agent", budgetMonthlyCents: 100, spentMonthlyCents: 0 });
    mockAgentService.getById.mockResolvedValueOnce({
      id: "agent-1",
      companyId: "company-1",
      name: "Budget Agent",
      budgetMonthlyCents: 2500,
      spentMonthlyCents: 0,
    });
    const app = createAppWithActor({
      type: "board",
      userId: "board-user",
      source: "session",
      isInstanceAdmin: false,
      companyIds: ["company-1"],
      memberships: [{ companyId: "company-1", status: "active", membershipRole: "admin" }],
    });

    const res = await request(app)
      .patch("/api/agents/agent-1/budgets")
      .send({ budgetMonthlyCents: 2500 });

    expect(res.status).toBe(200);
    expect(res.body.budgetMonthlyCents).toBe(2500);
    expect(mockAgentService.update).not.toHaveBeenCalled();
    expect(mockBudgetService.upsertPolicy).toHaveBeenCalledTimes(1);
    expect(mockBudgetService.upsertPolicy).toHaveBeenCalledWith(
      "company-1",
      {
        scopeType: "agent",
        scopeId: "agent-1",
        amount: 2500,
        isActive: true,
        windowKind: "calendar_month_utc",
      },
      "board-user",
    );
    // Policy mutation owns the atomic entity update and activity log.
    expect(mockLogActivity).not.toHaveBeenCalled();
  });

  it("forwards optional scopeType and scopeId filters on budgets/overview and rejects malformed scope filters", async () => {
    const app = createApp();
    const agentScopeId = randomUUID();

    const unscoped = await request(app).get("/api/companies/company-1/budgets/overview");
    expect(unscoped.status).toBe(200);
    expect(mockBudgetService.overview).toHaveBeenLastCalledWith("company-1", undefined);

    const scoped = await request(app)
      .get("/api/companies/company-1/budgets/overview")
      .query({ scopeType: "agent", scopeId: agentScopeId });
    expect(scoped.status).toBe(200);
    expect(mockBudgetService.overview).toHaveBeenLastCalledWith("company-1", {
      scopeType: "agent",
      scopeId: agentScopeId,
    });

    for (const invalid of [
      { scopeType: "agent" },
      { scopeId: agentScopeId },
      { scopeType: "invalid", scopeId: agentScopeId },
      { scopeType: "agent", scopeId: "not-a-uuid" },
    ]) {
      const bad = await request(app)
        .get("/api/companies/company-1/budgets/overview")
        .query(invalid);
      expect(bad.status).toBe(400);
    }
  });
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("cost and finance aggregate overflow handling", () => {
  let db!: ReturnType<typeof createDb>;
  let costs!: ReturnType<typeof costService>;
  let finance!: ReturnType<typeof financeService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-service-");
    db = createDb(tempDb.connectionString);
    costs = costService(db);
    finance = financeService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(financeEvents);
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("persists unpriced token usage without inflating monthly spend", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CLI Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const event = await costs.createEvent(companyId, {
      agentId,
      provider: "openai",
      biller: "chatgpt",
      billingType: "subscription_included",
      costStatus: "unpriced",
      model: "gpt-5.6-terra",
      inputTokens: 2_732_577,
      cachedInputTokens: 2_632_998,
      outputTokens: 32_644,
      costCents: 0,
      occurredAt: new Date(),
    });

    expect(event.costStatus).toBe("unpriced");
    expect(event.inputTokens).toBe(2_732_577);
    expect(await costs.summary(companyId)).toMatchObject({ eventCount: 1, spendCents: 0, spendCentsExact: "0.0000000" });
    const [usage] = await costs.byAgent(companyId);
    expect(usage).toMatchObject({ agentId, costCents: 0, inputTokens: 2_732_577,
      cachedInputTokens: 2_632_998, outputTokens: 32_644 });
  });

  it("computes company cost summary in a single report statement with exact counts, rounding, date bounds, and 404 handling", async () => {
    const companyId = randomUUID();
    const emptyCompanyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Summary Co",
        issuePrefix: `S${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        budgetMonthlyCents: 300,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: emptyCompanyId,
        name: "Empty Co",
        issuePrefix: `E${emptyCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        budgetMonthlyCents: 0,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other Co",
        issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        budgetMonthlyCents: 500,
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Summary Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "Other Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const inWindow = new Date("2026-06-15T12:00:00.000Z");
    const outOfWindow = new Date("2026-05-15T12:00:00.000Z");

    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        costCents: 100,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "gpt-5",
        costCents: 0.3333333,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId,
        provider: "openai",
        biller: "openai",
        billingType: "unknown",
        costStatus: "unpriced",
        model: "gpt-5",
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId,
        provider: "openai",
        biller: "chatgpt",
        billingType: "subscription_included",
        costStatus: "unpriced",
        model: "gpt-5",
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        costCents: 50,
        occurredAt: outOfWindow,
      },
      {
        companyId: otherCompanyId,
        agentId: otherAgentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        costCents: 999,
        occurredAt: inWindow,
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        status: "succeeded",
        costAccountingPending: true,
        createdAt: outOfWindow,
        finishedAt: inWindow,
      },
      {
        companyId,
        agentId,
        status: "failed",
        costAccountingPending: true,
        createdAt: inWindow,
        finishedAt: null,
      },
      {
        companyId,
        agentId,
        status: "running",
        costAccountingPending: true,
        createdAt: inWindow,
        finishedAt: null,
      },
      {
        companyId,
        agentId,
        status: "succeeded",
        costAccountingPending: false,
        createdAt: inWindow,
        finishedAt: inWindow,
      },
      {
        companyId,
        agentId,
        status: "failed",
        costAccountingPending: true,
        createdAt: outOfWindow,
        finishedAt: outOfWindow,
      },
      {
        companyId: otherCompanyId,
        agentId: otherAgentId,
        status: "failed",
        costAccountingPending: true,
        createdAt: inWindow,
        finishedAt: inWindow,
      },
    ]);

    const { result: windowed, queries } = await captureTransactionQueries(db, (txDb) =>
      costService(txDb).summary(companyId, {
        from: new Date("2026-06-01T00:00:00.000Z"),
        to: new Date("2026-06-30T23:59:59.999Z"),
      }),
    );
    expect(reportQueries(queries)).toHaveLength(1);
    expect(windowed).toEqual({
      companyId,
      eventCount: 4,
      unpricedEventCount: 1,
      unknownBillingEventCount: 1,
      estimatedEventCount: 1,
      pendingRunCount: 2,
      pricingComplete: false,
      spendCents: 100.3333333,
      spendCentsExact: "100.3333333",
      budgetCents: 300,
      utilizationPercent: 33.44,
      apiEquivalent: { cents: 100.3333333, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 2, unpricedModels: [] },
    });

    const allTime = await costs.summary(companyId, { allTime: true });
    expect(allTime).toEqual({
      companyId,
      eventCount: 5,
      unpricedEventCount: 1,
      unknownBillingEventCount: 1,
      estimatedEventCount: 1,
      pendingRunCount: 3,
      pricingComplete: false,
      spendCents: 150.3333333,
      spendCentsExact: "150.3333333",
      budgetCents: 300,
      utilizationPercent: 50.11,
      apiEquivalent: { cents: 150.3333333, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 2, unpricedModels: [] },
    });

    const empty = await costs.summary(emptyCompanyId, { allTime: true });
    expect(empty).toEqual({
      companyId: emptyCompanyId,
      eventCount: 0,
      unpricedEventCount: 0,
      unknownBillingEventCount: 0,
      estimatedEventCount: 0,
      pendingRunCount: 0,
      pricingComplete: true,
      spendCents: 0,
      spendCentsExact: "0.0000000",
      budgetCents: 0,
      utilizationPercent: 0,
      apiEquivalent: { cents: 0, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
    });

    await expect(costs.summary(randomUUID(), { allTime: true })).rejects.toThrow("Company not found");
  });

  it("uses heartbeat_runs_cost_data_quality_idx for summary pendingRunCount behind thousands of settled runs", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Index Co",
      issuePrefix: `I${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      budgetMonthlyCents: 1000,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Index Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const now = new Date("2026-06-15T12:00:00.000Z");
    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, status, created_at, finished_at, cost_accounting_pending)
      select ${companyId}::uuid, ${agentId}::uuid, 'succeeded',
        ${now.toISOString()}::timestamptz - n * interval '1 second',
        ${now.toISOString()}::timestamptz - n * interval '1 second',
        (n = 1)
      from generate_series(1, 5000) n
    `);
    await db.execute(sql`analyze heartbeat_runs`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const { result: summary, queries } = await captureTransactionQueries(planDb, (txDb) =>
        costService(txDb).summary(companyId, {
          from: new Date("2026-06-01T00:00:00.000Z"),
          to: now,
        }),
      );
      expect(summary.pendingRunCount).toBe(1);
      const [summaryQuery, ...otherQueries] = reportQueries(queries);
      expect(otherQueries).toHaveLength(0);
      expect(summaryQuery!.query.toLowerCase()).not.toContain("cross join lateral");
      const planNodes = await explainGenericPlan(planDb, summaryQuery!);
      expect(planNodes.some((node) => node.index === "heartbeat_runs_cost_data_quality_idx")).toBe(true);
      expect(planNodes.some((node) => node.index === "companies_pkey")).toBe(true);
      expect(planNodes.some((node) => node.type === "Seq Scan" && node.relation === "heartbeat_runs")).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  });

  it("aggregates byAgent and byAgentModel with exact counts, distinct runs, nullable agents/runs, date bounds, and cross-company isolation", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const emptyCompanyId = randomUUID();
    const activeAgentId = randomUUID();
    const terminatedAgentId = randomUUID();
    const zeroSpendAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const mixedRunId = randomUUID();
    const apiOnlyRunId = randomUUID();
    const subOnlyRunId = randomUUID();

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Primary Co",
        issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other Co",
        issuePrefix: `O${otherCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: emptyCompanyId,
        name: "Empty Co",
        issuePrefix: `E${emptyCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values([
      {
        id: activeAgentId,
        companyId,
        name: "Active Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: terminatedAgentId,
        companyId,
        name: "Terminated Agent",
        role: "engineer",
        status: "terminated",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: zeroSpendAgentId,
        companyId,
        name: "Idle Agent",
        role: "general",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "Foreign Agent",
        role: "general",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: mixedRunId,
        companyId,
        agentId: activeAgentId,
        invocationSource: "on_demand",
        status: "succeeded",
      },
      {
        id: apiOnlyRunId,
        companyId,
        agentId: activeAgentId,
        invocationSource: "on_demand",
        status: "succeeded",
      },
      {
        id: subOnlyRunId,
        companyId,
        agentId: terminatedAgentId,
        invocationSource: "on_demand",
        status: "succeeded",
      },
    ]);

    await db.insert(costEvents).values([
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: mixedRunId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 10,
        costCents: 25,
        receiptHash: null,
        occurredAt: new Date("2026-05-10T10:00:00.000Z"),
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: mixedRunId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "gpt-5",
        inputTokens: 50,
        cachedInputTokens: 10,
        outputTokens: 5,
        costCents: 15.25,
        receiptHash: "hash-1",
        occurredAt: new Date("2026-05-10T10:05:00.000Z"),
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: mixedRunId,
        provider: "openai",
        biller: "openai",
        billingType: "subscription_included",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 60,
        cachedInputTokens: 15,
        outputTokens: 8,
        costCents: 0,
        receiptHash: null,
        occurredAt: new Date("2026-05-10T10:10:00.000Z"),
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: apiOnlyRunId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "claude-sonnet-4",
        inputTokens: 200,
        cachedInputTokens: 30,
        outputTokens: 40,
        costCents: 0,
        receiptHash: "hash-2",
        occurredAt: new Date("2026-05-11T10:00:00.000Z"),
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "openai/gpt-5",
        inputTokens: 40,
        cachedInputTokens: 10,
        outputTokens: 4,
        costCents: 10,
        receiptHash: null,
        occurredAt: new Date("2026-05-12T10:00:00.000Z"),
      },
      {
        companyId,
        agentId: terminatedAgentId,
        heartbeatRunId: subOnlyRunId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "subscription_overage",
        costStatus: "reported",
        model: "claude-sonnet-4",
        inputTokens: 300,
        cachedInputTokens: 50,
        outputTokens: 20,
        costCents: 100,
        receiptHash: "hash-3",
        occurredAt: new Date("2026-05-12T12:00:00.000Z"),
      },
      {
        companyId,
        agentId: null,
        usageKind: "decision",
        heartbeatRunId: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 80,
        cachedInputTokens: 0,
        outputTokens: 12,
        costCents: 5,
        receiptHash: "hash-4",
        occurredAt: new Date("2026-05-12T13:00:00.000Z"),
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: apiOnlyRunId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 999,
        cachedInputTokens: 0,
        outputTokens: 99,
        costCents: 500,
        receiptHash: "hash-old",
        occurredAt: new Date("2026-04-01T00:00:00.000Z"),
      },
      {
        companyId: otherCompanyId,
        agentId: otherAgentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 500,
        cachedInputTokens: 0,
        outputTokens: 50,
        costCents: 999,
        receiptHash: "hash-foreign",
        occurredAt: new Date("2026-05-10T10:00:00.000Z"),
      },
    ]);

    const mayRange = {
      from: new Date("2026-05-01T00:00:00.000Z"),
      to: new Date("2026-05-31T23:59:59.999Z"),
    };

    const agentRows = await costs.byAgent(companyId, mayRange);
    expect(agentRows.map((row) => row.agentId)).toEqual([terminatedAgentId, activeAgentId, null]);
    expect(agentRows[0]).toMatchObject({
      agentId: terminatedAgentId,
      agentName: "Terminated Agent",
      agentStatus: "terminated",
      eventCount: 1,
      estimatedEventCount: 0,
      unpricedEventCount: 0,
      costCents: 100,
      costCentsExact: "100.0000000",
      inputTokens: 300,
      cachedInputTokens: 50,
      outputTokens: 20,
      apiRunCount: 0,
      subscriptionRunCount: 1,
      subscriptionInputTokens: 300,
      subscriptionCachedInputTokens: 50,
      subscriptionOutputTokens: 20,
    });
    expect(agentRows[0]?.avatarUrl).toBeDefined();

    expect(agentRows[1]).toMatchObject({
      agentId: activeAgentId,
      agentName: "Active Agent",
      agentStatus: "active",
      eventCount: 5,
      estimatedEventCount: 1,
      unpricedEventCount: 1,
      costCents: 50.25,
      costCentsExact: "50.2500000",
      inputTokens: 415,
      cachedInputTokens: 85,
      outputTokens: 67,
      apiRunCount: 2,
      subscriptionRunCount: 1,
      subscriptionInputTokens: 45,
      subscriptionCachedInputTokens: 15,
      subscriptionOutputTokens: 8,
    });

    expect(agentRows[2]).toEqual({
      agentId: null,
      agentName: null,
      agentAppearance: null,
      avatarUrl: undefined,
      agentStatus: null,
      eventCount: 1,
      estimatedEventCount: 0,
      unpricedEventCount: 0,
      costCents: 5,
      costCentsExact: "5.0000000",
      inputTokens: 80,
      cachedInputTokens: 0,
      outputTokens: 12,
      apiRunCount: 0,
      subscriptionRunCount: 0,
      subscriptionInputTokens: 0,
      subscriptionCachedInputTokens: 0,
      subscriptionOutputTokens: 0,
      apiEquivalent: { cents: 5, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
    });

    const allTimeRows = await costs.byAgent(companyId, { allTime: true });
    expect(allTimeRows.map((row) => row.agentId)).toEqual([activeAgentId, terminatedAgentId, null]);
    expect(allTimeRows[0]).toMatchObject({
      agentId: activeAgentId,
      eventCount: 6,
      costCents: 550.25,
      costCentsExact: "550.2500000",
      apiRunCount: 2,
      subscriptionRunCount: 1,
    });

    const modelRows = await costs.byAgentModel(companyId, mayRange);
    expect(modelRows).toHaveLength(6);
    expect(modelRows.map((row) => `${row.provider}:${row.biller}:${row.billingType}:${row.model}`)).toEqual([
      "anthropic:anthropic:metered_api:claude-sonnet-4",
      "anthropic:anthropic:subscription_overage:claude-sonnet-4",
      "openai:openai:metered_api:gpt-5",
      "openai:openai:metered_api:gpt-5",
      "openai:openai:metered_api:openai/gpt-5",
      "openai:openai:subscription_included:gpt-5",
    ]);
    const activeGpt5 = modelRows.find(
      (row) => row.agentId === activeAgentId && row.model === "gpt-5" && row.billingType === "metered_api",
    );
    expect(activeGpt5).toMatchObject({
      agentName: "Active Agent",
      eventCount: 2,
      estimatedEventCount: 1,
      unpricedEventCount: 0,
      costCents: 40.25,
      costCentsExact: "40.2500000",
      inputTokens: 130,
      cachedInputTokens: 30,
      outputTokens: 15,
    });
    const nullAgentModel = modelRows.find((row) => row.agentId === null);
    expect(nullAgentModel).toEqual({
      agentId: null,
      agentName: null,
      agentAppearance: null,
      avatarUrl: undefined,
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      model: "gpt-5",
      eventCount: 1,
      estimatedEventCount: 0,
      unpricedEventCount: 0,
      costCents: 5,
      costCentsExact: "5.0000000",
      inputTokens: 80,
      cachedInputTokens: 0,
      outputTokens: 12,
    });

    expect(await costs.byAgent(emptyCompanyId, { allTime: true })).toEqual([]);
    expect(await costs.byAgentModel(emptyCompanyId, { allTime: true })).toEqual([]);
  });

  it("aggregates byAgent and byAgentModel with HashAggregate before joining agents under generic plans", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Plan Co",
      issuePrefix: `L${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    const agentIds = Array.from({ length: 20 }, () => randomUUID());
    await db.insert(agents).values(
      agentIds.map((id, idx) => ({
        id,
        companyId,
        name: `Plan Agent ${idx}`,
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      })),
    );

    const now = new Date("2026-06-15T12:00:00.000Z");
    const agentArraySql = sql`array[${sql.join(agentIds.map((id) => sql`${id}::uuid`), sql`, `)}]`;
    await db.execute(sql`
      insert into heartbeat_runs (id, company_id, agent_id, invocation_source, status, created_at, started_at, finished_at)
      select
        gen_random_uuid(),
        ${companyId}::uuid,
        (${agentArraySql})[1 + (g % ${agentIds.length})],
        'on_demand',
        'succeeded',
        ${now.toISOString()}::timestamptz - (g || ' minutes')::interval,
        ${now.toISOString()}::timestamptz - (g || ' minutes')::interval,
        ${now.toISOString()}::timestamptz - (g || ' minutes')::interval + interval '10 seconds'
      from generate_series(1, 500) g
    `);

    await db.execute(sql`
      with runs as (
        select id, agent_id, row_number() over () as rn
        from heartbeat_runs
        where company_id = ${companyId}::uuid
      )
      insert into cost_events (
        id, company_id, agent_id, usage_kind, heartbeat_run_id,
        provider, biller, billing_type, cost_status, model,
        input_tokens, cached_input_tokens, output_tokens, cost_cents,
        occurred_at
      )
      select
        gen_random_uuid(),
        ${companyId}::uuid,
        r.agent_id,
        'agent',
        r.id,
        (array['openai', 'anthropic'])[1 + (g % 2)],
        (array['openai', 'anthropic'])[1 + (g % 2)],
        (array['metered_api', 'subscription_included'])[1 + (g % 2)],
        'reported',
        (array['gpt-5', 'claude-sonnet-4'])[1 + (g % 2)],
        100,
        10,
        20,
        1.5,
        ${now.toISOString()}::timestamptz - (g || ' minutes')::interval
      from generate_series(1, 2000) g
      join runs r on r.rn = 1 + ((g - 1) % 500)
    `);
    await db.execute(sql`analyze agents, heartbeat_runs, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const allTime = { allTime: true as const };

      const byAgentCapture = await captureTransactionQueries(planDb, (txDb) => costService(txDb).byAgent(companyId, allTime));
      expect(byAgentCapture.result).toHaveLength(20);
      const byAgentQueries = reportQueries(byAgentCapture.queries);
      expect(byAgentQueries).toHaveLength(1);
      const byAgentTree = await explainGenericPlanTree(planDb, byAgentQueries[0]!);
      const byAgentRaw = flattenRawPlan(byAgentTree);
      const byAgentAggs = byAgentRaw.filter((node) => node["Node Type"] === "Aggregate");
      expect(byAgentAggs.length).toBeGreaterThanOrEqual(2);
      expect(byAgentAggs.every((node) => node["Strategy"] === "Hashed")).toBe(true);
      expect(
        byAgentRaw.some((node) =>
          Array.isArray(node["Sort Key"]) &&
          (node["Sort Key"] as string[]).some((key) => key.includes("appearance") || key.includes("heartbeat_run_id")),
        ),
      ).toBe(false);
      expect(
        byAgentAggs.some((aggNode) =>
          flattenRawPlan(aggNode).some((child) => child["Relation Name"] === "agents"),
        ),
      ).toBe(false);

      const byAgentModelCapture = await captureClientQueries(planDb, () =>
        costService(planDb).byAgentModel(companyId, allTime),
      );
      expect(byAgentModelCapture.result.length).toBeGreaterThan(0);
      expect(byAgentModelCapture.queries).toHaveLength(1);
      const byAgentModelTree = await explainGenericPlanTree(planDb, byAgentModelCapture.queries[0]!);
      const byAgentModelRaw = flattenRawPlan(byAgentModelTree);
      const byAgentModelAggs = byAgentModelRaw.filter((node) => node["Node Type"] === "Aggregate");
      expect(byAgentModelAggs.length).toBeGreaterThanOrEqual(1);
      expect(byAgentModelAggs.every((node) => node["Strategy"] === "Hashed")).toBe(true);
      expect(
        byAgentModelRaw.some((node) =>
          Array.isArray(node["Sort Key"]) &&
          (node["Sort Key"] as string[]).some((key) => key.includes("appearance")),
        ),
      ).toBe(false);
      expect(
        byAgentModelAggs.some((aggNode) =>
          flattenRawPlan(aggNode).some((child) => child["Relation Name"] === "agents"),
        ),
      ).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  });

  it("marks metered usage with no known price as unpriced in the agent, model and project reports", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Morgan", role: "engineer", status: "active",
      adapterType: "opencode_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(projects).values({ id: projectId, companyId, name: "Launch" });
    const base = { agentId, projectId, provider: "deepseek", biller: "openrouter", billingType: "metered_api" as const,
      inputTokens: 100, cachedInputTokens: 0, outputTokens: 10, occurredAt: new Date() };
    await costs.createEvent(companyId, { ...base, model: "priced-model", costStatus: "reported", costCents: 137 });
    await costs.createEvent(companyId, { ...base, model: "unpriced-model", costStatus: "unpriced", costCents: 0 });

    const [byAgentRow] = await costs.byAgent(companyId);
    expect(byAgentRow).toMatchObject({ agentId, costCents: 137, eventCount: 2, unpricedEventCount: 1 });
    const modelRows = await costs.byAgentModel(companyId);
    expect(modelRows.find(row => row.model === "unpriced-model")).toMatchObject({ costCents: 0, unpricedEventCount: 1 });
    expect(modelRows.find(row => row.model === "priced-model")).toMatchObject({ costCents: 137, unpricedEventCount: 0 });
    const [byProjectRow] = await costs.byProject(companyId);
    expect(byProjectRow).toMatchObject({ projectId, costCents: 137, eventCount: 2, unpricedEventCount: 1 });
  });

  it("aggregates cost event sums above int32 without raising Postgres integer overflow", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const projectId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Cost Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Overflow Project",
      status: "active",
    });

    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        projectId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 2_000_000_000,
        cachedInputTokens: 0,
        outputTokens: 200_000_000,
        costCents: 2_000_000_000,
        occurredAt: new Date("2026-04-10T00:00:00.000Z"),
      },
      {
        companyId,
        agentId,
        projectId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 2_000_000_000,
        cachedInputTokens: 10,
        outputTokens: 200_000_000,
        costCents: 2_000_000_000,
        costStatus: "estimated",
        occurredAt: new Date("2026-04-11T00:00:00.000Z"),
      },
    ]);

    const range = {
      from: new Date("2026-04-01T00:00:00.000Z"),
      to: new Date("2026-04-15T23:59:59.999Z"),
    };

    const [byAgentRow] = await costs.byAgent(companyId, range);
    const [byProjectRow] = await costs.byProject(companyId, range);
    const [byAgentModelRow] = await costs.byAgentModel(companyId, range);

    expect(byAgentRow?.costCents).toBe(4_000_000_000);
    // Historical OpenAI input includes these ten cached tokens.
    expect(byAgentRow?.inputTokens).toBe(3_999_999_990);
    expect(byAgentRow!.inputTokens + byAgentRow!.cachedInputTokens).toBe(4_000_000_000);
    expect(byProjectRow?.costCents).toBe(4_000_000_000);
    expect(byProjectRow).toMatchObject({ eventCount: 2, estimatedEventCount: 1 });
    const [firstDayProject] = await costs.byProject(companyId, {
      ...range, to: new Date("2026-04-10T23:59:59.999Z"),
    });
    expect(firstDayProject).toMatchObject({ eventCount: 1, estimatedEventCount: 0 });
    expect(byAgentModelRow?.costCents).toBe(4_000_000_000);
  });

  it("aggregates issue costs across recursive descendants only", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const grandchildIssueId = randomUUID();
    const harnessIssueId = randomUUID();
    const siblingIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Cost Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Root",
        status: "in_progress",
        priority: "medium",
        issueNumber: 1,
        identifier: "TST-1",
      },
      {
        id: childIssueId,
        companyId,
        parentId: rootIssueId,
        title: "Child",
        status: "done",
        priority: "medium",
        issueNumber: 2,
        identifier: "TST-2",
      },
      {
        id: grandchildIssueId,
        companyId,
        parentId: childIssueId,
        title: "Grandchild",
        status: "done",
        priority: "medium",
        issueNumber: 3,
        identifier: "TST-3",
      },
      {
        id: harnessIssueId,
        companyId,
        parentId: rootIssueId,
        title: "Hidden skill test harness",
        status: "done",
        priority: "medium",
        issueNumber: 5,
        identifier: "TST-5",
        workMode: "skill_test",
        harnessKind: "skill_test",
      },
      {
        id: siblingIssueId,
        companyId,
        title: "Sibling",
        status: "done",
        priority: "medium",
        issueNumber: 4,
        identifier: "TST-4",
      },
    ]);
    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        issueId: rootIssueId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 10,
        cachedInputTokens: 1,
        outputTokens: 2,
        costCents: 100,
        occurredAt: new Date("2026-04-10T00:00:00.000Z"),
      },
      {
        companyId,
        agentId,
        issueId: childIssueId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 20,
        cachedInputTokens: 2,
        outputTokens: 4,
        costCents: 200,
        occurredAt: new Date("2026-04-10T00:01:00.000Z"),
      },
      {
        companyId,
        agentId,
        issueId: grandchildIssueId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 30,
        cachedInputTokens: 3,
        outputTokens: 6,
        costCents: 300,
        occurredAt: new Date("2026-04-10T00:02:00.000Z"),
      },
      {
        companyId,
        agentId,
        issueId: siblingIssueId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 40,
        cachedInputTokens: 4,
        outputTokens: 8,
        costCents: 400,
        occurredAt: new Date("2026-04-10T00:03:00.000Z"),
      },
    ]);

    const summary = await costs.issueTreeSummary(companyId, rootIssueId);

    expect(summary).toEqual({
      issueId: rootIssueId,
      issueCount: 3,
      includeDescendants: true,
      costCents: 600,
      costCentsExact: "600.0000000",
      inputTokens: 54,
      cachedInputTokens: 6,
      outputTokens: 12,
      runCount: 0,
      runtimeMs: 0,
      apiEquivalent: expect.objectContaining({ cents: 600 }),
    });
  });

  it("aggregates run wall-clock duration across the recursive issue tree", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const grandchildIssueId = randomUUID();
    const harnessIssueId = randomUUID();
    const siblingIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Run Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Root",
        status: "in_progress",
        priority: "medium",
        issueNumber: 1,
        identifier: "TST-1",
      },
      {
        id: childIssueId,
        companyId,
        parentId: rootIssueId,
        title: "Child",
        status: "in_progress",
        priority: "medium",
        issueNumber: 2,
        identifier: "TST-2",
      },
      {
        id: grandchildIssueId,
        companyId,
        parentId: childIssueId,
        title: "Grandchild",
        status: "done",
        priority: "medium",
        issueNumber: 3,
        identifier: "TST-3",
      },
      {
        id: siblingIssueId,
        companyId,
        title: "Sibling",
        status: "done",
        priority: "medium",
        issueNumber: 4,
        identifier: "TST-4",
      },
      {
        id: harnessIssueId,
        companyId,
        parentId: rootIssueId,
        title: "Harness child",
        status: "done",
        priority: "medium",
        workMode: "skill_test",
        harnessKind: "skill_test",
        issueNumber: 5,
        identifier: "TST-5",
      },
    ]);

    const linkedViaContextRunId = randomUUID();
    const linkedViaActivityRunId = randomUUID();
    const grandchildRunId = randomUUID();
    const harnessRunId = randomUUID();
    const siblingRunId = randomUUID();
    const livePartialRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      // 60s run linked to root via contextSnapshot.issueId
      {
        id: linkedViaContextRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date("2026-04-10T00:00:00.000Z"),
        finishedAt: new Date("2026-04-10T00:01:00.000Z"),
        contextSnapshot: { issueId: rootIssueId },
      },
      // 120s run linked to child via activity_log
      {
        id: linkedViaActivityRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date("2026-04-10T00:05:00.000Z"),
        finishedAt: new Date("2026-04-10T00:07:00.000Z"),
      },
      // 30s run linked to grandchild
      {
        id: grandchildRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date("2026-04-10T00:10:00.000Z"),
        finishedAt: new Date("2026-04-10T00:10:30.000Z"),
        contextSnapshot: { issueId: grandchildIssueId },
      },
      // 45s harness run under root - should be excluded from visible issue tree rollups
      {
        id: harnessRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date("2026-04-10T00:15:00.000Z"),
        finishedAt: new Date("2026-04-10T00:15:45.000Z"),
        contextSnapshot: { issueId: harnessIssueId },
      },
      // sibling run NOT under root – should be excluded
      {
        id: siblingRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "completed",
        startedAt: new Date("2026-04-10T00:20:00.000Z"),
        finishedAt: new Date("2026-04-10T00:21:00.000Z"),
        contextSnapshot: { issueId: siblingIssueId },
      },
      // Still-running run on child (no finishedAt) – should contribute (now - startedAt)
      {
        id: livePartialRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        status: "running",
        startedAt: new Date(Date.now() - 5_000),
        contextSnapshot: { issueId: childIssueId },
      },
    ]);

    await db.insert(activityLog).values({
      companyId,
      runId: linkedViaActivityRunId,
      actorType: "agent",
      actorId: agentId,
      agentId,
      action: "issue.checked_out",
      entityType: "issue",
      entityId: childIssueId,
      details: {},
    });

    const summary = await costs.issueTreeSummary(companyId, rootIssueId);

    expect(summary.issueCount).toBe(3);
    // 3 finished runs in tree (root, child via activity, grandchild) + 1 live run
    expect(summary.runCount).toBe(4);
    // 60s + 120s + 30s = 210s = 210_000ms from finished runs.
    // Live run adds ~5_000ms; allow some slack so the assertion isn't flaky.
    expect(summary.runtimeMs).toBeGreaterThanOrEqual(210_000 + 4_000);
    expect(summary.runtimeMs).toBeLessThan(210_000 + 60_000);

    // excludeRoot drops the root issue's own runs (the 60s contextSnapshot run)
    // while keeping the child + grandchild runs and any live child run.
    const descendantsOnly = await costs.issueTreeSummary(companyId, rootIssueId, {
      excludeRoot: true,
    });
    expect(descendantsOnly.issueCount).toBe(2);
    expect(descendantsOnly.runCount).toBe(3);
    // 120s + 30s = 150s + ~5s live run
    expect(descendantsOnly.runtimeMs).toBeGreaterThanOrEqual(150_000 + 4_000);
    expect(descendantsOnly.runtimeMs).toBeLessThan(150_000 + 60_000);
  });

  it("aggregates finance event sums above int32 without raising Postgres integer overflow", async () => {
    const companyId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(financeEvents).values([
      {
        companyId,
        biller: "openai",
        eventKind: "invoice",
        amountCents: 2_000_000_000,
        currency: "USD",
        direction: "debit",
        estimated: false,
        occurredAt: new Date("2026-04-10T00:00:00.000Z"),
      },
      {
        companyId,
        biller: "openai",
        eventKind: "invoice",
        amountCents: 2_000_000_000,
        currency: "USD",
        direction: "debit",
        estimated: true,
        occurredAt: new Date("2026-04-11T00:00:00.000Z"),
      },
    ]);

    const range = {
      from: new Date("2026-04-01T00:00:00.000Z"),
      to: new Date("2026-04-15T23:59:59.999Z"),
    };

    const summary = await finance.summary(companyId, range);
    const [byKindRow] = await finance.byKind(companyId, range);

    expect(summary.debitCents).toBe(4_000_000_000);
    expect(summary.estimatedDebitCents).toBe(2_000_000_000);
    expect(byKindRow?.debitCents).toBe(4_000_000_000);
    expect(byKindRow?.netCents).toBe(4_000_000_000);
  });

  it("computes multi-row finance byBiller and byKind breakdowns with exact decimals, tie-break ordering, provider_cost_report exclusion, and tx write invalidation", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Finance Breakdown Co",
      issuePrefix: `F${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      budgetMonthlyCents: 1000,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Finance Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const occurredAt = new Date("2026-04-10T12:00:00.000Z");
    await db.insert(financeEvents).values([
      // openai USD: debit 500.25 (invoice) + debit 100.5 (overage, estimated) - credit 50.25 (refund) => net 550.5, 3 events, 3 kinds
      { companyId, biller: "openai", eventKind: "invoice", amountCents: 500.25, currency: "USD", direction: "debit", estimated: false, occurredAt },
      { companyId, biller: "openai", eventKind: "overage", amountCents: 100.5, currency: "USD", direction: "debit", estimated: true, occurredAt },
      { companyId, biller: "openai", eventKind: "refund", amountCents: 50.25, currency: "USD", direction: "credit", estimated: false, occurredAt },
      // anthropic USD & aws USD tie at net 200 to prove ASC tie-breaking on biller ('anthropic' before 'aws')
      { companyId, biller: "aws", eventKind: "compute", amountCents: 200, currency: "USD", direction: "debit", estimated: false, occurredAt },
      { companyId, biller: "anthropic", eventKind: "invoice", amountCents: 200, currency: "USD", direction: "debit", estimated: true, occurredAt },
      // anthropic EUR: separate currency bucket (net 300)
      { companyId, biller: "anthropic", eventKind: "compute", amountCents: 300, currency: "EUR", direction: "debit", estimated: false, occurredAt },
      // provider_cost_report must be excluded from both byBiller and byKind
      {
        companyId,
        biller: "openai",
        eventKind: "invoice",
        amountCents: 9999,
        currency: "USD",
        direction: "debit",
        estimated: false,
        metadataJson: { source: "provider_cost_report" },
        occurredAt,
      },
    ]);

    const range = {
      from: new Date("2026-04-01T00:00:00.000Z"),
      to: new Date("2026-04-15T23:59:59.999Z"),
    };

    const [byBiller, byKind] = await Promise.all([
      finance.byBiller(companyId, range),
      finance.byKind(companyId, range),
    ]);

    expect(byBiller).toEqual([
      {
        currency: "USD",
        biller: "openai",
        debitCents: 600.75,
        debitCentsExact: "600.7500000",
        creditCents: 50.25,
        creditCentsExact: "50.2500000",
        estimatedDebitCents: 100.5,
        estimatedDebitCentsExact: "100.5000000",
        eventCount: 3,
        kindCount: 3,
        netCents: 550.5,
        netCentsExact: "550.5000000",
      },
      {
        currency: "EUR",
        biller: "anthropic",
        debitCents: 300,
        debitCentsExact: "300.0000000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 0,
        estimatedDebitCentsExact: "0",
        eventCount: 1,
        kindCount: 1,
        netCents: 300,
        netCentsExact: "300.0000000",
      },
      {
        currency: "USD",
        biller: "anthropic",
        debitCents: 200,
        debitCentsExact: "200.0000000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 200,
        estimatedDebitCentsExact: "200.0000000",
        eventCount: 1,
        kindCount: 1,
        netCents: 200,
        netCentsExact: "200.0000000",
      },
      {
        currency: "USD",
        biller: "aws",
        debitCents: 200,
        debitCentsExact: "200.0000000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 0,
        estimatedDebitCentsExact: "0",
        eventCount: 1,
        kindCount: 1,
        netCents: 200,
        netCentsExact: "200.0000000",
      },
    ]);

    expect(byKind).toEqual([
      {
        currency: "USD",
        eventKind: "invoice",
        debitCents: 700.25,
        debitCentsExact: "700.2500000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 200,
        estimatedDebitCentsExact: "200.0000000",
        eventCount: 2,
        billerCount: 2,
        netCents: 700.25,
        netCentsExact: "700.2500000",
      },
      {
        currency: "EUR",
        eventKind: "compute",
        debitCents: 300,
        debitCentsExact: "300.0000000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 0,
        estimatedDebitCentsExact: "0",
        eventCount: 1,
        billerCount: 1,
        netCents: 300,
        netCentsExact: "300.0000000",
      },
      {
        currency: "USD",
        eventKind: "compute",
        debitCents: 200,
        debitCentsExact: "200.0000000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 0,
        estimatedDebitCentsExact: "0",
        eventCount: 1,
        billerCount: 1,
        netCents: 200,
        netCentsExact: "200.0000000",
      },
      {
        currency: "USD",
        eventKind: "overage",
        debitCents: 100.5,
        debitCentsExact: "100.5000000",
        creditCents: 0,
        creditCentsExact: "0",
        estimatedDebitCents: 100.5,
        estimatedDebitCentsExact: "100.5000000",
        eventCount: 1,
        billerCount: 1,
        netCents: 100.5,
        netCentsExact: "100.5000000",
      },
      {
        currency: "USD",
        eventKind: "refund",
        debitCents: 0,
        debitCentsExact: "0",
        creditCents: 50.25,
        creditCentsExact: "50.2500000",
        estimatedDebitCents: 0,
        estimatedDebitCentsExact: "0",
        eventCount: 1,
        billerCount: 1,
        netCents: -50.25,
        netCentsExact: "-50.2500000",
      },
    ]);

    // A summary read started after createCostEventInTransaction executes inside tx—but before tx commits—
    // must never cause a post-commit summary read to observe pre-commit totals.
    let notifyInserted!: () => void;
    const insertedInTx = new Promise<void>((resolve) => {
      notifyInserted = resolve;
    });
    let releaseCommit!: () => void;
    const allowCommit = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });

    const txPromise = db.transaction(async (tx) => {
      await createCostEventInTransaction(tx as unknown as typeof db, companyId, {
        agentId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 42,
        occurredAt,
      });
      notifyInserted();
      await allowCommit;
    });

    await insertedInTx;
    const beforeCommitResult = await costs.summary(companyId, range);
    releaseCommit();
    await txPromise;

    const afterCommit = await costs.summary(companyId, range);
    expect(beforeCommitResult.spendCents).toBe(0);
    expect(afterCommit.spendCents).toBe(42);
    expect(afterCommit.eventCount).toBe(1);
  });

  it("skips historical activity_log scans in byProject when window receipts are modern and resolves legacy fallback via run_id + issues_pkey", async () => {
    const { companyId, agentId, projectA, projectB, issueA, issueB } = await seedByProjectCompanyFixture(db, {
      label: "ByProject Plan",
    });
    const legacySingleProjectRunId = randomUUID();
    const legacyMultiProjectRunId = randomUUID();
    const modernNullProjectRunId = randomUUID();
    const modernDirectProjectRunId = randomUUID();
    await db.execute(sql`
      insert into issues (company_id, project_id, title, issue_number, identifier)
      select
        ${companyId}::uuid,
        ${projectA}::uuid,
        'Filler issue ' || g::text,
        g + 10,
        'BPP-' || (g + 10)::text
      from generate_series(1, 500) g
    `);
    await db.insert(heartbeatRuns).values([
      { id: legacySingleProjectRunId, companyId, agentId, status: "succeeded" },
      { id: legacyMultiProjectRunId, companyId, agentId, status: "succeeded" },
      { id: modernNullProjectRunId, companyId, agentId, status: "succeeded" },
      { id: modernDirectProjectRunId, companyId, agentId, status: "succeeded" },
    ]);

    // 4,000 historical issue activity rows (including non-UUID entity_ids) to penalize full activity_log scans
    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, created_at)
      select
        ${companyId}::uuid,
        'agent',
        ${agentId},
        'issue.updated',
        'issue',
        case when g % 20 = 0 then 'non-uuid-legacy-ref-' || g::text else ${issueA}::text end,
        case when g <= 3 then ${modernNullProjectRunId}::uuid else null end,
        '2026-01-01T00:00:00.000Z'::timestamptz + (g || ' seconds')::interval
      from generate_series(1, 4000) g
    `);
    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueA,
        runId: legacySingleProjectRunId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: "non-uuid-entity-id",
        runId: legacySingleProjectRunId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueA,
        runId: legacyMultiProjectRunId,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueB,
        runId: legacyMultiProjectRunId,
      },
    ]);

    // Modern June window: 600 events, all with receipt_hash IS NOT NULL (0 legacy fallback needed)
    await db.execute(sql`
      insert into cost_events (
        company_id, agent_id, project_id, heartbeat_run_id, receipt_hash,
        provider, biller, billing_type, cost_status, model,
        input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at
      )
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        case when g % 3 = 0 then null else ${projectA}::uuid end,
        case when g % 3 = 0 then ${modernNullProjectRunId}::uuid else ${modernDirectProjectRunId}::uuid end,
        'modern-hash-' || g::text,
        'openai',
        'openai',
        'metered_api',
        case when g % 5 = 0 then 'estimated' else 'reported' end,
        'gpt-5',
        100,
        10,
        20,
        10,
        '2026-06-10T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval
      from generate_series(1, 600) g
    `);

    // Legacy May window: events without receipt_hash & project_id requiring run_project_links fallback
    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        projectId: null,
        heartbeatRunId: legacySingleProjectRunId,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        costCents: 250,
        occurredAt: new Date("2026-05-10T12:00:00.000Z"),
      },
      {
        companyId,
        agentId,
        projectId: null,
        heartbeatRunId: legacyMultiProjectRunId,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 50,
        cachedInputTokens: 0,
        outputTokens: 10,
        costCents: 0,
        occurredAt: new Date("2026-05-10T12:05:00.000Z"),
      },
      {
        companyId,
        agentId,
        projectId: projectB,
        heartbeatRunId: legacyMultiProjectRunId,
        receiptHash: null,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "claude-sonnet-4",
        inputTokens: 40,
        cachedInputTokens: 5,
        outputTokens: 15,
        costCents: 75,
        occurredAt: new Date("2026-05-10T12:10:00.000Z"),
      },
    ]);

    await db.execute(sql`analyze projects, issues, activity_log, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const modernCapture = await captureTransactionQueries(planDb, (txDb) =>
        costService(txDb).byProject(companyId, {
          from: new Date("2026-06-01T00:00:00.000Z"),
          to: new Date("2026-06-30T23:59:59.999Z"),
        }),
      );
      const modernQueries = reportQueries(modernCapture.queries);
      expect(modernQueries).toHaveLength(1);
      expect(modernCapture.result).toEqual([
        {
          projectId: projectA,
          projectName: "Alpha Project",
          eventCount: 400,
          estimatedEventCount: 80,
          unpricedEventCount: 0,
          costCents: 4000,
          costCentsExact: "4000.0000000",
          inputTokens: 40000,
          cachedInputTokens: 4000,
          outputTokens: 8000,
          apiEquivalent: { cents: 4000, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
        },
        {
          projectId: null,
          projectName: null,
          eventCount: 200,
          estimatedEventCount: 40,
          unpricedEventCount: 0,
          costCents: 2000,
          costCentsExact: "2000.0000000",
          inputTokens: 20000,
          cachedInputTokens: 2000,
          outputTokens: 4000,
          apiEquivalent: { cents: 2000, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
        },
      ]);

      const modernTree = await explainGenericPlanTree(planDb, modernQueries[0]!);
      const modernNodes = flattenRawPlan(modernTree);
      const activityNodes = modernNodes.filter((n) => n["Relation Name"] === "activity_log");
      expect(activityNodes.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);
      const issueNodes = modernNodes.filter((n) => n["Relation Name"] === "issues");
      expect(issueNodes.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);

      const legacyCapture = await captureTransactionQueries(planDb, (txDb) =>
        costService(txDb).byProject(companyId, {
          from: new Date("2026-05-01T00:00:00.000Z"),
          to: new Date("2026-05-31T23:59:59.999Z"),
        }),
      );
      const legacyQueries = reportQueries(legacyCapture.queries);
      expect(legacyQueries).toHaveLength(1);
      expect(legacyCapture.result).toEqual([
        {
          projectId: projectA,
          projectName: "Alpha Project",
          eventCount: 1,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 250,
          costCentsExact: "250.0000000",
          inputTokens: 80,
          cachedInputTokens: 20,
          outputTokens: 30,
          apiEquivalent: { cents: 250, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
        },
        {
          projectId: projectB,
          projectName: "Beta Project",
          eventCount: 1,
          estimatedEventCount: 1,
          unpricedEventCount: 0,
          costCents: 75,
          costCentsExact: "75.0000000",
          inputTokens: 40,
          cachedInputTokens: 5,
          outputTokens: 15,
          apiEquivalent: { cents: 75, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
        },
        {
          projectId: null,
          projectName: null,
          eventCount: 1,
          estimatedEventCount: 0,
          unpricedEventCount: 1,
          costCents: 0,
          costCentsExact: "0.0000000",
          inputTokens: 50,
          cachedInputTokens: 0,
          outputTokens: 10,
          apiEquivalent: { cents: 0, reportedCents: 0, listPriceCents: 0, unpricedTokens: 60, unpricedEvents: 0, unpricedModels: ["gpt-5"] },
        },
      ]);

      const legacyNodes = await explainGenericPlan(planDb, legacyQueries[0]!);
      expect(legacyNodes.some((n) => n.index === "activity_log_run_id_idx")).toBe(true);
      expect(
        legacyNodes.some((n) => n.index === "issues_pkey" || n.index === "issues_company_id_uq"),
      ).toBe(true);
      expect(legacyNodes.some((n) => n.type === "Seq Scan" && n.relation === "issues")).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  });

  it("computes byUser in a single MVCC CTE statement and pre-aggregates cost_events before probing the covering heartbeat_runs index", async () => {
    const companyId = randomUUID();
    const foreignCompanyId = randomUUID();
    const agentId = randomUUID();
    const foreignAgentId = randomUUID();
    const now = new Date("2026-06-15T12:00:00.000Z");

    await db.insert(companies).values([
      {
        id: companyId,
        name: "ByUser Co",
        issuePrefix: `U${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: foreignCompanyId,
        name: "Foreign Co",
        issuePrefix: `F${foreignCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await db.insert(authUsers).values([
      { id: "alice", name: "Alice", email: "alice@example.com", image: "https://img/alice.png", createdAt: now, updatedAt: now },
      { id: "bob", name: "Bob", email: "bob@example.com", image: null, createdAt: now, updatedAt: now },
      { id: "carol", name: "Carol", email: "carol@example.com", image: "https://img/carol.png", createdAt: now, updatedAt: now },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: "alice", status: "active" },
      { companyId, principalType: "user", principalId: "bob", status: "active" },
      { companyId, principalType: "user", principalId: "carol", status: "suspended" },
      { companyId, principalType: "user", principalId: "deleted-profile-user", status: "suspended" },
      { companyId, principalType: "user", principalId: "local-board", status: "active" },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "User Attribution Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: foreignAgentId,
        companyId: foreignCompanyId,
        name: "Foreign Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    const aliceRun1 = randomUUID();
    const aliceRun2 = randomUUID();
    const carolRun = randomUUID();
    const deletedUserRun = randomUUID();
    const boardRun = randomUUID();

    // Seed 2,500 historical runs so a full scan of heartbeat_runs would be expensive
    await db.execute(sql`
      insert into heartbeat_runs (company_id, agent_id, status, responsible_user_id, created_at, finished_at)
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'succeeded',
        'alice',
        '2026-01-01T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval,
        '2026-01-01T00:01:00.000Z'::timestamptz + (g || ' minutes')::interval
      from generate_series(1, 2500) g
    `);
    await db.insert(heartbeatRuns).values([
      { id: aliceRun1, companyId, agentId, status: "succeeded", responsibleUserId: "alice" },
      { id: aliceRun2, companyId, agentId, status: "succeeded", responsibleUserId: "alice" },
      { id: carolRun, companyId, agentId, status: "succeeded", responsibleUserId: "carol" },
      { id: deletedUserRun, companyId, agentId, status: "succeeded", responsibleUserId: "deleted-profile-user" },
      { id: boardRun, companyId, agentId, status: "succeeded", responsibleUserId: "local-board" },
    ]);

    await db.insert(costEvents).values([
      // Multiple agent events on aliceRun1 + decision event on aliceRun1 with alice + decision event on aliceRun1 with null user
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: aliceRun1,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 10,
        outputTokens: 20,
        costCents: 40,
        receiptHash: "h1",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: aliceRun1,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "gpt-5",
        inputTokens: 50,
        cachedInputTokens: 5,
        outputTokens: 10,
        costCents: 60,
        receiptHash: "h2",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "decision",
        responsibleUserId: "alice",
        heartbeatRunId: aliceRun1,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 30,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 10,
        receiptHash: "h3",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "decision",
        responsibleUserId: null,
        heartbeatRunId: aliceRun1,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 15,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 5,
        receiptHash: "h4",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "responsibility_summary",
        responsibleUserId: "bob",
        heartbeatRunId: aliceRun2,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 20,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 15,
        receiptHash: "h5",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: carolRun,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "claude-sonnet-4",
        inputTokens: 25,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 20,
        receiptHash: "h6",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: deletedUserRun,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "reported",
        model: "claude-sonnet-4",
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 2,
        costCents: 8,
        receiptHash: "h7",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: boardRun,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 12,
        cachedInputTokens: 0,
        outputTokens: 3,
        costCents: 7,
        receiptHash: "h8",
        occurredAt: now,
      },
    ]);

    await db.execute(sql`analyze companies, company_memberships, heartbeat_runs, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      await expect(costService(planDb).byUser(randomUUID(), { allTime: true })).rejects.toThrow("Company not found");

      const capture = await captureClientQueries(planDb, () =>
        costService(planDb).byUser(companyId, {
          from: new Date("2026-06-01T00:00:00.000Z"),
          to: new Date("2026-06-30T23:59:59.999Z"),
        }),
      );
      expect(capture.queries).toHaveLength(1);
      expect(capture.result).toEqual({
        activeUserCount: 2,
        rows: [
          {
            userId: "alice",
            userName: "Alice",
            userImage: "https://img/alice.png",
            eventCount: 4,
            estimatedEventCount: 1,
            unpricedEventCount: 0,
            costCents: 125,
            costCentsExact: "125.0000000",
            inputTokens: 200,
            cachedInputTokens: 15,
            outputTokens: 40,
            runCount: 2,
          },
          {
            userId: "carol",
            userName: "Carol",
            userImage: "https://img/carol.png",
            eventCount: 1,
            estimatedEventCount: 0,
            unpricedEventCount: 1,
            costCents: 20,
            costCentsExact: "20.0000000",
            inputTokens: 25,
            cachedInputTokens: 0,
            outputTokens: 5,
            runCount: 1,
          },
          {
            userId: null,
            userName: null,
            userImage: null,
            eventCount: 2,
            estimatedEventCount: 0,
            unpricedEventCount: 0,
            costCents: 12,
            costCentsExact: "12.0000000",
            inputTokens: 27,
            cachedInputTokens: 0,
            outputTokens: 8,
            runCount: 2,
          },
          {
            userId: "deleted-profile-user",
            userName: "Former user",
            userImage: null,
            eventCount: 1,
            estimatedEventCount: 0,
            unpricedEventCount: 0,
            costCents: 8,
            costCentsExact: "8.0000000",
            inputTokens: 10,
            cachedInputTokens: 0,
            outputTokens: 2,
            runCount: 1,
          },
          {
            userId: "bob",
            userName: "Bob",
            userImage: null,
            eventCount: 0,
            estimatedEventCount: 0,
            unpricedEventCount: 0,
            costCents: 0,
            costCentsExact: "0.0000000",
            inputTokens: 0,
            cachedInputTokens: 0,
            outputTokens: 0,
            runCount: 0,
          },
        ],
      });

      const planNodes = await explainGenericPlan(planDb, capture.queries[0]!);
      expect(planNodes.some((n) => n.index === "heartbeat_runs_company_id_agent_responsible_user_idx")).toBe(true);
      expect(planNodes.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_runs")).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  });

  it("joins heartbeat_runs without a lateral LIMIT 1 subquery on all-time byUser and preserves attribution parity", async () => {
    const companyId = randomUUID();
    const foreignCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const foreignAgentId = randomUUID();
    const now = new Date("2026-06-15T12:00:00.000Z");

    await db.insert(companies).values([
      {
        id: companyId,
        name: "AllTime ByUser Co",
        issuePrefix: `A${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: foreignCompanyId,
        name: "AllTime Foreign Co",
        issuePrefix: `X${foreignCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);
    await db.insert(authUsers).values([
      { id: "alltime-alice", name: "Alice", email: "alltime-alice@example.com", image: null, createdAt: now, updatedAt: now },
      { id: "alltime-bob", name: "Bob", email: "alltime-bob@example.com", image: null, createdAt: now, updatedAt: now },
    ]);
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: "alltime-alice", status: "active" },
      { companyId, principalType: "user", principalId: "alltime-bob", status: "active" },
    ]);
    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "Primary Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId,
        name: "Secondary Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: foreignAgentId,
        companyId: foreignCompanyId,
        name: "Foreign Agent",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.execute(sql`
      with seeded_runs as (
        insert into heartbeat_runs (company_id, agent_id, status, responsible_user_id, created_at, finished_at)
        select
          ${companyId}::uuid,
          ${agentId}::uuid,
          'succeeded',
          'alltime-alice',
          '2026-01-01T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval,
          '2026-01-01T00:01:00.000Z'::timestamptz + (g || ' minutes')::interval
        from generate_series(1, 1500) g
        returning id, created_at
      )
      insert into cost_events (
        company_id,
        agent_id,
        usage_kind,
        heartbeat_run_id,
        provider,
        biller,
        billing_type,
        cost_status,
        model,
        input_tokens,
        cached_input_tokens,
        output_tokens,
        cost_cents,
        receipt_hash,
        occurred_at
      )
      select
        ${companyId}::uuid,
        ${agentId}::uuid,
        'agent',
        r.id,
        'openai',
        'openai',
        'metered_api',
        'reported',
        'gpt-5',
        10,
        0,
        5,
        1,
        'bulk-' || r.id::text,
        r.created_at
      from seeded_runs r
    `);

    const aliceRun = randomUUID();
    const foreignRun = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: aliceRun, companyId, agentId, status: "succeeded", responsibleUserId: "alltime-alice" },
      { id: foreignRun, companyId: foreignCompanyId, agentId: foreignAgentId, status: "succeeded", responsibleUserId: "alltime-bob" },
    ]);

    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        usageKind: "decision",
        responsibleUserId: "alltime-bob",
        heartbeatRunId: aliceRun,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 20,
        costCents: 25,
        receiptHash: "parity-decision",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 40,
        cachedInputTokens: 0,
        outputTokens: 10,
        costCents: 11,
        receiptHash: "parity-null-run",
        occurredAt: now,
      },
      {
        companyId,
        agentId: otherAgentId,
        usageKind: "agent",
        heartbeatRunId: aliceRun,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 30,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 13,
        receiptHash: "parity-wrong-agent",
        occurredAt: now,
      },
      {
        companyId,
        agentId,
        usageKind: "agent",
        heartbeatRunId: foreignRun,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 20,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 17,
        receiptHash: "parity-wrong-company",
        occurredAt: now,
      },
    ]);

    await db.execute(sql`analyze companies, company_memberships, heartbeat_runs, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const capture = await captureClientQueries(planDb, () =>
        costService(planDb).byUser(companyId, { allTime: true }),
      );
      expect(capture.queries).toHaveLength(1);
      expect(capture.result).toEqual({
        activeUserCount: 2,
        rows: [
          {
            userId: "alltime-alice",
            userName: "Alice",
            userImage: null,
            eventCount: 1500,
            estimatedEventCount: 0,
            unpricedEventCount: 0,
            costCents: 1500,
            costCentsExact: "1500.0000000",
            inputTokens: 15000,
            cachedInputTokens: 0,
            outputTokens: 7500,
            runCount: 1500,
          },
          {
            userId: null,
            userName: null,
            userImage: null,
            eventCount: 3,
            estimatedEventCount: 0,
            unpricedEventCount: 0,
            costCents: 41,
            costCentsExact: "41.0000000",
            inputTokens: 90,
            cachedInputTokens: 0,
            outputTokens: 20,
            runCount: 0,
          },
          {
            userId: "alltime-bob",
            userName: "Bob",
            userImage: null,
            eventCount: 1,
            estimatedEventCount: 0,
            unpricedEventCount: 0,
            costCents: 25,
            costCentsExact: "25.0000000",
            inputTokens: 100,
            cachedInputTokens: 0,
            outputTokens: 20,
            runCount: 1,
          },
        ],
      });

      const planNodes = await explainGenericPlan(planDb, capture.queries[0]!);
      expect(planNodes.some((n) => n.type === "Limit")).toBe(false);
      expect(planNodes.some((n) => n.type === "Subquery Scan")).toBe(false);
      expect(planNodes.some((n) => n.type === "Hash Join" || n.type === "Merge Join")).toBe(true);
    } finally {
      await planDb.$client.end();
    }
  });

  it("uses indexed issue-tree and run-link plans without company-wide heartbeat_runs scans under auto and generic plans", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();
    const childIssueId = randomUUID();
    const grandchildIssueId = randomUUID();
    const hiddenChildId = randomUUID();
    const harnessChildId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Tree Plan Co",
      issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Tree Plan Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Root task",
        status: "in_progress",
        priority: "medium",
        issueNumber: 1,
        identifier: "TPC-1",
      },
      {
        id: childIssueId,
        companyId,
        parentId: rootIssueId,
        title: "Child task",
        status: "in_progress",
        priority: "medium",
        issueNumber: 2,
        identifier: "TPC-2",
      },
      {
        id: grandchildIssueId,
        companyId,
        parentId: childIssueId,
        title: "Grandchild task",
        status: "done",
        priority: "medium",
        issueNumber: 3,
        identifier: "TPC-3",
      },
      {
        id: hiddenChildId,
        companyId,
        parentId: rootIssueId,
        title: "Hidden child",
        status: "done",
        priority: "low",
        hiddenAt: new Date("2026-06-01T00:00:00.000Z"),
        issueNumber: 4,
        identifier: "TPC-4",
      },
      {
        id: harnessChildId,
        companyId,
        parentId: rootIssueId,
        title: "Harness child",
        status: "done",
        priority: "low",
        workMode: "skill_test",
        harnessKind: "skill_test",
        issueNumber: 5,
        identifier: "TPC-5",
      },
    ]);

    // Seed realistic multi-page company background data with genuinely
    // incompressible JSONB payloads (distinct MD5 blocks per row/segment) so
    // PostgreSQL stores context_snapshot out-of-line in pg_toast rather than
    // compressing repeated substrings inline.
    const incompressiblePayload = (seed: string) =>
      Array.from({ length: 260 }, (_, idx) => `${seed}-${idx.toString(36)}-${((idx * 2654435761) >>> 0).toString(16).padStart(8, "0")}`).join("|");

    await db.execute(sql`
      with bg_issues as (
        insert into issues (id, company_id, title, description, status, priority, issue_number, identifier)
        select
          gen_random_uuid(),
          ${companyId}::uuid,
          'Background ' || g,
          (select string_agg(md5(g::text || ':desc:' || b::text), '') from generate_series(1, 12) as b),
          'done',
          'low',
          100 + g,
          'TPC-BG-' || g
        from generate_series(1, 1200) as g
        returning id
      ),
      numbered_issues as (
        select id, row_number() over () as rn from bg_issues
      ),
      bg_runs as (
        insert into heartbeat_runs (
          id, company_id, agent_id, invocation_source, status, started_at, finished_at, stdout_excerpt, context_snapshot
        )
        select
          gen_random_uuid(),
          ${companyId}::uuid,
          ${agentId}::uuid,
          'on_demand',
          'succeeded',
          timestamptz '2026-06-01T00:00:00Z' + (g || ' seconds')::interval,
          timestamptz '2026-06-01T00:00:10Z' + (g || ' seconds')::interval,
          (select string_agg(md5(g::text || ':out:' || b::text), '') from generate_series(1, 12) as b),
          jsonb_build_object(
            'issueId', ni.id::text,
            'paddedPrompt', (select string_agg(md5(g::text || ':ctx:' || b::text), '') from generate_series(1, 320) as b)
          )
        from generate_series(1, 1200) as g
        join numbered_issues ni on ni.rn = ((g - 1) % 1200) + 1
        returning id, (context_snapshot ->> 'issueId') as issue_id_text
      )
      insert into activity_log (company_id, run_id, actor_type, actor_id, agent_id, action, entity_type, entity_id, details)
      select
        ${companyId}::uuid,
        br.id,
        'agent',
        ${agentId},
        ${agentId}::uuid,
        'issue.updated',
        'issue',
        br.issue_id_text,
        jsonb_build_object('digest', md5(br.id::text))
      from bg_runs br
    `);

    const rootRunId = randomUUID();
    const childActivityOnlyRunId = randomUUID();
    const childDualRunId = randomUUID();
    const grandchildRunId = randomUUID();
    const hiddenRunId = randomUUID();
    const harnessRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      {
        id: rootRunId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date("2026-06-10T00:00:00.000Z"),
        finishedAt: new Date("2026-06-10T00:01:00.000Z"), // 60_000 ms
        contextSnapshot: { issueId: rootIssueId, padded: incompressiblePayload(rootRunId) },
      },
      {
        id: childActivityOnlyRunId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date("2026-06-10T00:02:00.000Z"),
        finishedAt: new Date("2026-06-10T00:04:00.000Z"), // 120_000 ms
        contextSnapshot: { padded: incompressiblePayload(childActivityOnlyRunId) },
      },
      {
        id: childDualRunId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date("2026-06-10T00:05:00.000Z"),
        finishedAt: new Date("2026-06-10T00:05:45.000Z"), // 45_000 ms (must count once!)
        contextSnapshot: { issueId: childIssueId, padded: incompressiblePayload(childDualRunId) },
      },
      {
        id: grandchildRunId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date("2026-06-10T00:06:00.000Z"),
        finishedAt: new Date("2026-06-10T00:06:30.000Z"), // 30_000 ms
        contextSnapshot: { issueId: grandchildIssueId, padded: incompressiblePayload(grandchildRunId) },
      },
      {
        id: hiddenRunId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date("2026-06-10T00:07:00.000Z"),
        finishedAt: new Date("2026-06-10T00:08:00.000Z"),
        contextSnapshot: { issueId: hiddenChildId },
      },
      {
        id: harnessRunId,
        companyId,
        agentId,
        status: "succeeded",
        startedAt: new Date("2026-06-10T00:09:00.000Z"),
        finishedAt: new Date("2026-06-10T00:10:00.000Z"),
        contextSnapshot: { issueId: harnessChildId },
      },
    ]);

    await db.insert(activityLog).values([
      {
        companyId,
        runId: childActivityOnlyRunId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: childIssueId,
        details: {},
      },
      {
        companyId,
        runId: childDualRunId,
        actorType: "agent",
        actorId: agentId,
        agentId,
        action: "issue.comment_added",
        entityType: "issue",
        entityId: childIssueId,
        details: {},
      },
    ]);

    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
        issueId: rootIssueId,
        heartbeatRunId: rootRunId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        costCents: 50,
        occurredAt: new Date("2026-06-10T00:01:00.000Z"),
      },
      {
        companyId,
        agentId,
        issueId: childIssueId,
        heartbeatRunId: childDualRunId,
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        model: "claude-sonnet-4-5",
        inputTokens: 200,
        cachedInputTokens: 50,
        outputTokens: 40,
        costCents: 125.5,
        receiptHash: "receipt-child",
        occurredAt: new Date("2026-06-10T00:05:45.000Z"),
      },
      {
        companyId,
        agentId,
        issueId: hiddenChildId,
        heartbeatRunId: hiddenRunId,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        model: "gpt-5",
        inputTokens: 999,
        cachedInputTokens: 0,
        outputTokens: 999,
        costCents: 999,
        occurredAt: new Date("2026-06-10T00:08:00.000Z"),
      },
    ]);

    await db.execute(sql`analyze companies, issues, heartbeat_runs, activity_log, cost_events`);

    // Confirm context_snapshot values exceed TOAST_TUPLE_THRESHOLD (2 KiB) after
    // compression and are genuinely stored out-of-line in heartbeat_runs's pg_toast table.
    const toastCheckRows = await db.execute<{ oversized_rows: number; toast_bytes: string }>(sql`
      select
        count(*) filter (where pg_column_size(context_snapshot) > 2048)::int as oversized_rows,
        pg_relation_size((select reltoastrelid from pg_class where oid = 'heartbeat_runs'::regclass))::text as toast_bytes
      from heartbeat_runs
      where company_id = ${companyId}::uuid
    `);
    const toastCheck = Array.from(toastCheckRows)[0]!;
    expect(toastCheck.oversized_rows).toBeGreaterThanOrEqual(1200);
    expect(Number(toastCheck.toast_bytes)).toBeGreaterThan(5_000_000);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const readTiming = createIssueCostSummaryReadTiming({ "cost_summary.exclude_root": false });
      const fullCapture = await captureTransactionQueries(planDb, (txDb) =>
        readTiming.run(() => costService(txDb).issueTreeSummary(companyId, rootIssueId)),
      );
      const timingHeader = readTiming.header();
      expect(timingHeader).toContain("paperclip_cost_summary;dur=");
      expect(timingHeader).toContain("cost_summary_tree;dur=");
      expect(timingHeader).toContain("cost_summary_events;dur=");
      expect(timingHeader).toContain("cost_summary_runs;dur=");
      expect(fullCapture.result).toEqual({
        issueId: rootIssueId,
        issueCount: 3,
        includeDescendants: true,
        costCents: 175.5,
        costCentsExact: "175.5000000",
        // Pre-receipt openai root row subtracts cachedInputTokens (100 - 20 = 80); receipted child keeps 200.
        inputTokens: 280,
        cachedInputTokens: 70,
        outputTokens: 70,
        runCount: 4,
        runtimeMs: 255_000,
        apiEquivalent: { cents: 175.5, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
      });

      const descendantsOnly = await costService(planDb).issueTreeSummary(companyId, rootIssueId, {
        excludeRoot: true,
      });
      expect(descendantsOnly).toEqual({
        issueId: rootIssueId,
        issueCount: 2,
        includeDescendants: true,
        costCents: 125.5,
        costCentsExact: "125.5000000",
        inputTokens: 200,
        cachedInputTokens: 50,
        outputTokens: 40,
        runCount: 3,
        runtimeMs: 195_000,
        apiEquivalent: { cents: 125.5, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] },
      });

      const treeQuery = reportQueries(fullCapture.queries).find((q) => q.query.includes("issue_tree"));
      const runQuery = reportQueries(fullCapture.queries).find((q) => q.query.includes("heartbeat_runs"));
      expect(treeQuery).toBeDefined();
      expect(runQuery).toBeDefined();

      // Verify recursive issue_tree CTE uses issues_company_parent_idx under generic plan
      const treeNodes = await explainGenericPlan(planDb, treeQuery!);
      const treeSummary = `treeNodes: ${JSON.stringify(treeNodes)}`;
      expect(treeNodes.some((n) => n.index === "issues_company_parent_idx"), treeSummary).toBe(true);

      // Verify generic plan (SET plan_cache_mode = force_generic_plan) avoids full-company heartbeat_runs scans
      const genericNodes = await explainGenericPlan(planDb, runQuery!);
      const genericSummary = `genericNodes: ${JSON.stringify(genericNodes)}`;
      expect(genericNodes.some((n) => n.index === "heartbeat_runs_company_ctx_issue_created_idx"), genericSummary).toBe(true);
      expect(
        genericNodes.some(
          (n) =>
            n.index === "activity_log_entity_type_id_idx" ||
            n.index === "activity_log_company_entity_created_idx",
        ),
        genericSummary,
      ).toBe(true);
      expect(genericNodes.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_runs"), genericSummary).toBe(false);
      expect(genericNodes.some((n) => n.type === "Seq Scan" && n.relation === "activity_log"), genericSummary).toBe(false);
      const hrRemovedGeneric = genericNodes
        .filter((n) => n.relation === "heartbeat_runs" || n.index?.startsWith("heartbeat_runs"))
        .reduce((acc, n) => acc + n.removed, 0);
      expect(hrRemovedGeneric).toBeLessThan(20);

      // Also verify auto plan (plan_cache_mode = auto)
      const [autoExplained] = await planDb.$client.unsafe(
        `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${runQuery!.query}`,
        runQuery!.params as never[],
      );
      const autoRoot = (autoExplained["QUERY PLAN"] as Array<{ Plan: Record<string, unknown>; "Execution Time"?: number }>)[0]!;
      const flattenAuto = (node: Record<string, unknown>, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> => {
        out.push(node);
        if (Array.isArray(node.Plans)) {
          for (const child of node.Plans) flattenAuto(child as Record<string, unknown>, out);
        }
        return out;
      };
      const rawAutoNodes = flattenAuto(autoRoot.Plan);
      expect(rawAutoNodes.some((n) => n["Index Name"] === "heartbeat_runs_company_ctx_issue_created_idx")).toBe(true);
      expect(
        rawAutoNodes.some(
          (n) =>
            n["Index Name"] === "activity_log_entity_type_id_idx" ||
            n["Index Name"] === "activity_log_company_entity_created_idx",
        ),
      ).toBe(true);
      expect(
        rawAutoNodes.some((n) => n["Node Type"] === "Seq Scan" && n["Relation Name"] === "heartbeat_runs"),
      ).toBe(false);
    } finally {
      await planDb.$client.end();
    }
  });
});
