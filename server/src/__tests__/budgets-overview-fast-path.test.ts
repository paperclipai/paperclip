import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  approvals,
  browserUseRuns,
  browserUseSessions,
  budgetIncidents,
  budgetPolicies,
  budgetRunAttempts,
  companies,
  connectionGrants,
  costEvents,
  createDb,
  databaseStatementCount,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  projects,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { budgetService, computeObservedSpends } from "../services/budgets.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
  persistActivity: vi.fn(async () => ({ activity: null, publication: null })),
}));

const support = await getEmbeddedPostgresTestSupport();

describe.skipIf(!support.supported)("budgetService.overview single-statement fast path", () => {
  let db!: ReturnType<typeof createDb>;
  let database!: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-budgets-overview-fast-");
    db = createDb(database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    vi.useRealTimers();
    await db.delete(browserUseRuns);
    await db.delete(browserUseSessions);
    await db.delete(connectionGrants);
    await db.delete(toolConnections);
    await db.delete(toolApplications);
    await db.delete(budgetRunAttempts);
    await db.delete(budgetIncidents);
    await db.delete(approvals);
    await db.delete(budgetPolicies);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  it("matches computeObservedSpends parity in 1 SQL statement across 50+ policies and thousands of events", async () => {
    const fixedNow = new Date("2025-06-15T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);

    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Overview Parity Co",
      issuePrefix: "OVP",
    });

    const agentIds = Array.from({ length: 52 }, () => randomUUID());
    await db.insert(agents).values(
      agentIds.map((id, i) => ({
        id,
        companyId,
        name: `Agent ${i}`,
        role: "engineer",
        status: i < 4 ? "paused" : "active",
        pauseReason: i < 4 ? "budget" : null,
        lifecycleHolds: i < 4 ? ["budget"] : [],
      })),
    );

    const projectIds = Array.from({ length: 22 }, () => randomUUID());
    await db.insert(projects).values(
      projectIds.map((id, i) => ({
        id,
        companyId,
        name: `Project ${i}`,
        status: "in_progress",
        pausedAt: i < 2 ? new Date() : null,
        pauseReason: i < 2 ? "budget" : null,
      })),
    );

    const [issue] = await db
      .insert(issues)
      .values({
        companyId,
        projectId: projectIds[0],
        title: "Browser task",
      })
      .returning();

    const now = new Date();
    const runIds = Array.from({ length: 400 }, () => randomUUID());
    await db.insert(heartbeatRuns).values(
      runIds.map((id, i) => {
        const agentId = agentIds[i % agentIds.length];
        const projectId = projectIds[i % projectIds.length];
        const isRunningPending = i === 0;
        const isTerminalPending = i === 1;
        const isLateReceipt = i === 2;
        const isLostReceipt = i === 3;
        return {
          id,
          companyId,
          agentId,
          status: isRunningPending ? "running" : "succeeded",
          costAccountingPending: isRunningPending || isTerminalPending || isLateReceipt,
          costAccountedAt: isRunningPending || isTerminalPending ? null : now,
          startedAt: new Date(now.getTime() - (i + 1) * 60_000),
          finishedAt: isRunningPending ? null : new Date(now.getTime() - i * 60_000),
          usageJson: {
            ledgerScope: { projectId },
            ...(isRunningPending
              ? { budgetExposure: { sourceId: "src-1", sequence: 1, costCents: "12.5000000" } }
              : {}),
            ...(isTerminalPending ? { costUsd: 0.25 } : {}),
            ...(isLateReceipt ? { accountingLateReceiptPending: true } : {}),
            ...(isLostReceipt ? { accountingReceiptUnavailable: true } : {}),
          },
        };
      }),
    );

    const costBatch = Array.from({ length: 2000 }, (_, i) => {
      const agentId = agentIds[i % agentIds.length];
      const projectId = projectIds[i % projectIds.length];
      const daysAgo = i % 75;
      const occurredAt = new Date(now.getTime() - daysAgo * 86_400_000);
      const isLostReceiptEvent = i === 3;
      const isBlockingUnpriced = i === 4;
      const isZeroTokenMetered = i === 5;
      const isSubIncluded = i === 6;
      return {
        companyId,
        agentId,
        projectId,
        heartbeatRunId: runIds[i % runIds.length],
        idempotencyKey: isLostReceiptEvent ? `heartbeat:${runIds[3]}:final` : `ev-${i}`,
        provider: "openai",
        biller: "openai",
        billingType: isSubIncluded ? "subscription_included" : isBlockingUnpriced ? "unknown" : "metered_api",
        costStatus:
          isLostReceiptEvent || isBlockingUnpriced || isZeroTokenMetered || isSubIncluded ? "unpriced" : "reported",
        model: "gpt-5",
        inputTokens: isZeroTokenMetered ? 0 : 100,
        cachedInputTokens: 0,
        outputTokens: isZeroTokenMetered ? 0 : 50,
        costCents: isLostReceiptEvent || isBlockingUnpriced || isZeroTokenMetered || isSubIncluded ? 0 : (i % 40) + 1,
        occurredAt: isLostReceiptEvent || isBlockingUnpriced || isZeroTokenMetered || isSubIncluded ? now : occurredAt,
      };
    });
    for (let offset = 0; offset < costBatch.length; offset += 500) {
      await db.insert(costEvents).values(costBatch.slice(offset, offset + 500));
    }

    const [application] = await db
      .insert(toolApplications)
      .values({
        companyId,
        name: "Browser Use",
        type: "mcp_http",
      })
      .returning();
    const [connection] = await db
      .insert(toolConnections)
      .values({
        companyId,
        applicationId: application!.id,
        uid: randomUUID(),
        name: "Browser Connection",
        transport: "mcp_remote",
        status: "active",
      })
      .returning();
    const [grant] = await db
      .insert(connectionGrants)
      .values({
        companyId,
        connectionId: connection!.id,
        kind: "organization",
        isDefault: true,
        status: "active",
      })
      .returning();
    const [session] = await db
      .insert(browserUseSessions)
      .values({
        companyId,
        issueId: issue!.id,
        agentId: agentIds[0],
        connectionId: connection!.id,
        grantId: grant!.id,
      })
      .returning();
    const invocationId = randomUUID();
    await db.insert(browserUseRuns).values({
      companyId,
      sessionId: session!.id,
      heartbeatRunId: runIds[0],
      invocationId,
      status: "running",
      result: {
        paperclipBudgetHold: {
          invocationId,
          state: "held",
          projectId: projectIds[0],
          billingUnknown: true,
          amountCents: "0",
        },
      },
    });

    const deletedAgentId = randomUUID();
    const policyInputs = [
      {
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 50000,
        unpricedUsagePolicy: "block",
      },
      {
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "attempted_runs",
        windowKind: "rolling_72h",
        amount: 100,
        unpricedUsagePolicy: "allow",
      },
      {
        companyId,
        scopeType: "agent",
        scopeId: deletedAgentId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 1000,
        unpricedUsagePolicy: "allow",
      },
      ...agentIds.slice(0, 35).map((id, i) => ({
        companyId,
        scopeType: "agent",
        scopeId: id,
        metric: i % 6 === 0 ? "attempted_runs" : "billed_cents",
        windowKind:
          i % 6 === 0
            ? i === 0
              ? "rolling_24h"
              : i === 6
                ? "rolling_72h"
                : "rolling_7d"
            : i % 7 === 0
              ? "rolling_24h"
              : i % 7 === 1
                ? "rolling_72h"
                : i % 7 === 2
                  ? "rolling_7d"
                  : i % 3 === 0
                    ? "lifetime"
                    : "calendar_month_utc",
        amount: 2500,
        isActive: i !== 10,
        unpricedUsagePolicy: i % 2 === 0 ? "block" : "allow",
      })),
      ...projectIds.slice(0, 15).map((id, i) => ({
        companyId,
        scopeType: "project",
        scopeId: id,
        metric: i === 1 ? "attempted_runs" : "billed_cents",
        windowKind: i === 1 ? "rolling_7d" : i % 3 === 0 ? "lifetime" : "calendar_month_utc",
        amount: 4000,
        unpricedUsagePolicy: i === 0 ? "block" : "allow",
      })),
    ];
    const savedPolicies = await db.insert(budgetPolicies).values(policyInputs).returning();

    await db.insert(budgetRunAttempts).values([
      { companyId, agentId: agentIds[0], projectId: projectIds[0], triggerKind: "manual", outcome: "admitted", attemptedAt: new Date(now.getTime() - 30 * 60_000) },
      { companyId, agentId: agentIds[0], projectId: projectIds[0], triggerKind: "scheduled", outcome: "admitted", attemptedAt: new Date(now.getTime() - 20 * 60_000) },
      { companyId, agentId: agentIds[0], projectId: projectIds[0], triggerKind: "delegated", outcome: "admitted", attemptedAt: new Date(now.getTime() - 10 * 60_000) },
      { companyId, agentId: agentIds[0], projectId: projectIds[0], triggerKind: "manual", outcome: "pre_lease_failed", attemptedAt: new Date(now.getTime() - 5 * 60_000) },
      { companyId, agentId: agentIds[0], projectId: projectIds[0], triggerKind: "webhook", outcome: "blocked", attemptedAt: new Date(now.getTime() - 2 * 60_000) },
      { companyId, agentId: agentIds[6], projectId: projectIds[1], triggerKind: "retried", outcome: "admitted", attemptedAt: new Date(now.getTime() - 48 * 60 * 60_000) },
      { companyId, agentId: agentIds[12], projectId: projectIds[1], triggerKind: "webhook", outcome: "admitted", attemptedAt: new Date(now.getTime() - 5 * 24 * 60 * 60_000) },
    ]);

    const [approval] = await db
      .insert(approvals)
      .values({
        companyId,
        type: "budget_override_required",
        status: "pending",
        payload: {},
      })
      .returning();
    await db.insert(budgetIncidents).values([
      {
        companyId,
        policyId: savedPolicies[0]!.id,
        scopeType: savedPolicies[0]!.scopeType,
        scopeId: savedPolicies[0]!.scopeId,
        metric: savedPolicies[0]!.metric,
        windowKind: savedPolicies[0]!.windowKind,
        windowStart: new Date("2025-06-01T00:00:00Z"),
        windowEnd: new Date("2025-07-01T00:00:00Z"),
        thresholdType: "hard",
        amountLimit: 50000,
        amountObserved: 50100.5,
        status: "open",
        approvalId: approval!.id,
      },
      {
        companyId,
        policyId: savedPolicies[1]!.id,
        scopeType: savedPolicies[1]!.scopeType,
        scopeId: savedPolicies[1]!.scopeId,
        metric: savedPolicies[1]!.metric,
        windowKind: savedPolicies[1]!.windowKind,
        windowStart: new Date("2025-06-01T00:00:00Z"),
        windowEnd: new Date("2025-07-01T00:00:00Z"),
        thresholdType: "soft",
        amountLimit: 1000,
        amountObserved: 900,
        status: "resolved",
        approvalId: null,
      },
    ]);

    await db.execute(sql`ANALYZE`);

    const service = budgetService(db);
    await service.overview(companyId);

    const beforeStatements = databaseStatementCount();
    const overview = await service.overview(companyId);
    const statementsUsed = databaseStatementCount() - beforeStatements;

    expect(statementsUsed).toBe(1);
    expect(overview.policies).toHaveLength(policyInputs.length);
    expect(overview.activeIncidents).toHaveLength(1);
    expect(overview.pendingApprovalCount).toBe(1);
    expect(overview.pausedAgentCount).toBe(4);
    expect(overview.pausedProjectCount).toBe(2);

    const orderedPolicies = await db
      .select()
      .from(budgetPolicies)
      .where(eq(budgetPolicies.companyId, companyId))
      .orderBy(desc(budgetPolicies.updatedAt));
    const referenceSpends = await computeObservedSpends(db, orderedPolicies);
    const overviewById = new Map(overview.policies.map((p) => [p.policyId, p]));

    for (const [index, policy] of orderedPolicies.entries()) {
      const actual = overviewById.get(policy.id);
      const expected = referenceSpends[index]!;
      expect(actual).toBeDefined();
      expect(actual!.observedAmountExact).toBe(expected.totalExact);
      expect(actual!.observedAmount).toBe(expected.total);
      expect(actual!.unpricedEventCount).toBe(expected.unpricedEventCount);
      expect(actual!.pendingRunCount).toBe(expected.pendingRunCount);
      expect(actual!.unpricedUsageBlocked).toBe(
        policy.unpricedUsagePolicy !== "allow" &&
          (expected.unpricedEventCount > 0 || expected.unknownBrowserRunCount > 0),
      );
      if (policy.metric === "attempted_runs") {
        expect(actual!.attemptBreakdown).toEqual(expected.attemptBreakdown);
        expect(actual!.oldestAttemptExpiresAt?.getTime() ?? null).toBe(
          expected.oldestAttemptExpiresAt?.getTime() ?? null,
        );
      }
    }

    const companyPolicy = overview.policies.find((p) => p.scopeType === "company" && p.metric === "billed_cents");
    expect(companyPolicy?.unpricedEventCount).toBe(1);
    expect(companyPolicy?.unpricedUsageBlocked).toBe(true);
    expect(companyPolicy?.pendingRunCount).toBe(2);

    const companyRunCap = overview.policies.find((p) => p.scopeType === "company" && p.metric === "attempted_runs");
    expect(companyRunCap?.observedAmount).toBe(5);

    const project1RunCap = overview.policies.find((p) => p.scopeType === "project" && p.scopeId === projectIds[1]);
    expect(project1RunCap?.observedAmount).toBe(2);

    const project0Policy = overview.policies.find((p) => p.scopeType === "project" && p.scopeId === projectIds[0]);
    expect(project0Policy?.unpricedUsageBlocked).toBe(true);

    const deletedPolicy = overview.policies.find((p) => p.scopeId === deletedAgentId);
    expect(deletedPolicy?.scopeName).toBe("Deleted agent");

    // Scoped overview returns only the requested scope's policies and active incidents in 1 statement
    const beforeScoped = databaseStatementCount();
    const scopedAgentOverview = await service.overview(companyId, { scopeType: "agent", scopeId: agentIds[0]! });
    expect(databaseStatementCount() - beforeScoped).toBe(1);
    const expectedAgentPolicies = overview.policies.filter(
      (p) => p.scopeType === "agent" && p.scopeId === agentIds[0],
    );
    expect(scopedAgentOverview.policies).toEqual(expectedAgentPolicies);
    expect(scopedAgentOverview.activeIncidents).toEqual([]);

    const scopedCompanyOverview = await service.overview(companyId, { scopeType: "company", scopeId: companyId });
    expect(scopedCompanyOverview.policies).toEqual(
      overview.policies.filter((p) => p.scopeType === "company" && p.scopeId === companyId),
    );
    expect(scopedCompanyOverview.activeIncidents).toEqual(overview.activeIncidents);

    // Generic plan inspection: single-pass MTD scan, company-scoped pending_runs indexes, bounded unpriced_events
    const flattenRawPlan = (node: Record<string, unknown>, out: Record<string, unknown>[] = []) => {
      out.push(node);
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans) flattenRawPlan(child as Record<string, unknown>, out);
      }
      return out;
    };
    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      expect(captured.queries).toHaveLength(1);
      const planNodes = await explainGenericPlan(planDb, captured.queries[0]!);
      expect(planNodes.some((n) => n.index === "heartbeat_runs_cost_accounting_pending_idx")).toBe(false);
      expect(planNodes.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_runs")).toBe(false);
      expect(planNodes.some((n) => n.index === "heartbeat_runs_cost_data_quality_idx")).toBe(true);
      expect(
        planNodes.some(
          (n) =>
            n.index === "heartbeat_runs_company_status_last_output_idx" ||
            n.index === "heartbeat_runs_company_status_process_started_idx" ||
            n.index === "heartbeat_runs_company_live_ctx_issue_idx",
        ),
      ).toBe(true);

      const rawNodes = flattenRawPlan(await explainGenericPlanTree(planDb, captured.queries[0]!));
      const costEventScans = rawNodes.filter((n) => n["Relation Name"] === "cost_events");
      const totalCostEventLoops = costEventScans.reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      // Must stay O(1) (at most 1 scan per distinct window/scope-kind class, <= 8 total) rather than 50+ per-policy lateral loops
      expect(totalCostEventLoops).toBeLessThanOrEqual(8);
    } finally {
      await planDb.$client.end();
    }
  });

  it("does not scan historical unpriced cost_events of non-lifetime scopes when a lifetime project policy exists", async () => {
    const fixedNow = new Date("2026-06-15T12:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);

    const companyId = randomUUID();
    const agentA = randomUUID();
    const mtdProject = randomUUID();
    const lifetimeProject = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Unpriced Scope Co", issuePrefix: "USC" });
    await db.insert(agents).values({ id: agentA, companyId, name: "Agent A", role: "engineer", status: "active" });
    await db.insert(projects).values([
      { id: mtdProject, companyId, name: "MTD Project", status: "in_progress" },
      { id: lifetimeProject, companyId, name: "Lifetime Project", status: "in_progress" },
    ]);

    // 500 historical unpriced events on mtdProject (prior months), 1 historical unpriced event on lifetimeProject
    await db.execute(sql`
      insert into cost_events (
        company_id, agent_id, project_id, provider, biller, billing_type,
        cost_status, model, input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at
      )
      select
        ${companyId}::uuid,
        ${agentA}::uuid,
        ${mtdProject}::uuid,
        'openai',
        'openai',
        'unknown',
        'unpriced',
        'gpt-5',
        100,
        0,
        50,
        0,
        '2026-01-15T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval
      from generate_series(1, 500) g
    `);
    await db.insert(costEvents).values({
      companyId,
      agentId: agentA,
      projectId: lifetimeProject,
      provider: "openai",
      biller: "openai",
      billingType: "unknown",
      costStatus: "unpriced",
      model: "gpt-5",
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
      costCents: 0,
      occurredAt: new Date("2026-02-01T00:00:00.000Z"),
    });

    await db.insert(budgetPolicies).values([
      { companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10000, unpricedUsagePolicy: "block" },
      { companyId, scopeType: "agent", scopeId: agentA, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5000, unpricedUsagePolicy: "block" },
      { companyId, scopeType: "project", scopeId: lifetimeProject, metric: "billed_cents", windowKind: "lifetime", amount: 20000, unpricedUsagePolicy: "block" },
    ]);
    await db.execute(sql`analyze budget_policies, cost_events`);

    const flattenRawPlan = (node: Record<string, unknown>, out: Record<string, unknown>[] = []) => {
      out.push(node);
      if (Array.isArray(node.Plans)) {
        for (const child of node.Plans) flattenRawPlan(child as Record<string, unknown>, out);
      }
      return out;
    };

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const companySummary = captured.result.policies.find((p) => p.scopeType === "company")!;
      const agentSummary = captured.result.policies.find((p) => p.scopeType === "agent")!;
      const projectSummary = captured.result.policies.find((p) => p.scopeType === "project")!;
      expect(companySummary.unpricedEventCount).toBe(0);
      expect(agentSummary.unpricedEventCount).toBe(0);
      expect(projectSummary.unpricedEventCount).toBe(1);

      const rawNodes = flattenRawPlan(await explainGenericPlanTree(planDb, captured.queries[0]!));
      const unpricedCte = rawNodes.find(
        (n) => typeof n["Subplan Name"] === "string" && String(n["Subplan Name"]).includes("unpriced_events"),
      );
      expect(unpricedCte).toBeDefined();
      expect(Number(unpricedCte!["Actual Rows"] ?? 0)).toBe(1);
    } finally {
      await planDb.$client.end();
    }
  });

  it("handles empty companies and missing companies in 1 SQL statement", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Empty Co",
      issuePrefix: "EMP",
    });

    const service = budgetService(db);
    await service.overview(companyId);

    const beforeStatements = databaseStatementCount();
    const overview = await service.overview(companyId);
    const statementsUsed = databaseStatementCount() - beforeStatements;

    expect(statementsUsed).toBe(1);
    expect(overview).toEqual({
      companyId,
      policies: [],
      activeIncidents: [],
      pausedAgentCount: 0,
      pausedProjectCount: 0,
      pendingApprovalCount: 0,
    });

    await expect(service.overview(randomUUID())).rejects.toThrow("Company not found");
  });
});
