import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { desc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  applyPendingMigrations,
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
import { tryEmptyBudgetOverviewFastPath } from "../services/budget-overview-fast-path.js";
import { listCompanyLiveRuns } from "../services/company-live-runs.js";
import { createLiveRunsReadTiming } from "../services/live-runs-timing.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";

vi.mock("../services/activity-log.js", () => ({
  logActivity: vi.fn(),
  persistActivity: vi.fn(async () => ({ activity: null, publication: null })),
}));

const support = await getEmbeddedPostgresTestSupport();

function flattenRawPlan(node: Record<string, unknown>, out: Record<string, unknown>[] = []) {
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) flattenRawPlan(child as Record<string, unknown>, out);
  }
  return out;
}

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
    await db.$client`
      INSERT INTO browser_use_sessions (
        company_id, issue_id, agent_id, connection_id, grant_id, status, error
      )
      SELECT
        ${companyId}::uuid,
        ${issue!.id}::uuid,
        ${agentIds[1]!}::uuid,
        ${connection!.id}::uuid,
        ${grant!.id}::uuid,
        'stopped',
        repeat('closed-session-', 20)
      FROM generate_series(1, 120)
    `;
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
    // Seed 250 historical settled browser_use_runs with large TOASTed JSONB payloads
    await db.$client`
      INSERT INTO browser_use_runs (
        company_id, session_id, heartbeat_run_id, invocation_id, provider_run_id,
        status, events_drained, accounted_cents, result
      )
      SELECT
        ${companyId}::uuid,
        ${session!.id}::uuid,
        ${runIds[1]!}::uuid,
        gen_random_uuid(),
        gen_random_uuid(),
        'finished',
        4,
        25,
        jsonb_build_object(
          'output', repeat('settled-browser-trace-', 750),
          'paperclipBudgetHold', jsonb_build_object('state', 'released', 'amountCents', '25')
        )
      FROM generate_series(1, 250)
    `;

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

    // Generic plan inspection: single-pass pending_runs, indexed unknown_browser_runs, pre-aggregated rolling totals, bounded buffer reads
    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      expect(captured.queries).toHaveLength(1);
      const planNodes = await explainGenericPlan(planDb, captured.queries[0]!);
      expect(planNodes.some((n) => n.index === "heartbeat_runs_cost_accounting_pending_idx")).toBe(false);
      expect(planNodes.some((n) => (n.loops ?? 0) > 0 && n.type === "Seq Scan" && n.relation === "heartbeat_runs")).toBe(false);
      expect(planNodes.some((n) => (n.loops ?? 0) > 0 && n.type === "Seq Scan" && n.relation === "browser_use_runs")).toBe(false);
      expect(planNodes.some((n) => (n.loops ?? 0) > 0 && n.type === "Seq Scan" && n.relation === "browser_use_sessions")).toBe(false);
      expect(planNodes.some((n) => (n.loops ?? 0) > 0 && n.type === "Seq Scan" && n.relation === "cost_events")).toBe(false);
      // Single-pass pending_runs on heartbeat_runs_company_cost_pending_idx (no dual UNION ALL scan)
      expect(
        planNodes.filter((n) => n.relation === "heartbeat_runs" && n.index === "heartbeat_runs_company_cost_pending_idx"),
      ).toHaveLength(1);
      expect(
        planNodes.some(
          (n) =>
            n.index === "heartbeat_runs_company_status_last_output_idx" ||
            n.index === "heartbeat_runs_company_status_process_started_idx",
        ),
      ).toBe(false);
      // Partial index on browser_use_runs avoids scanning settled browser history
      expect(planNodes.some((n) => n.index === "browser_use_runs_company_budget_unknown_idx")).toBe(true);
      expect(planNodes.some((n) => n.index === "cost_events_company_agent_occurred_idx")).toBe(true);
      expect(planNodes.some((n) => n.index === "cost_events_company_project_occurred_idx")).toBe(true);

      const planTree = await explainGenericPlanTree(planDb, captured.queries[0]!);
      const rawNodes = flattenRawPlan(planTree);
      // Raw-row rolling_events CTE must be eliminated
      expect(rawNodes.some((n) => String(n["Subplan Name"] ?? "").includes("rolling_events"))).toBe(false);
      const companyWideCostScans = rawNodes.filter((n) => n["Index Name"] === "cost_events_company_occurred_idx");
      const companyWideCostLoops = companyWideCostScans.reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      // Company-wide cost_events_company_occurred_idx runs once for MTD (company rolling is attempted_runs, not billed_cents)
      expect(companyWideCostLoops).toBeLessThanOrEqual(1);
      // Deterministic work-volume bound independent of CI runner CPU contention
      const totalBlocks = Number(planTree["Shared Hit Blocks"] ?? 0) + Number(planTree["Shared Read Blocks"] ?? 0);
      expect(totalBlocks).toBeLessThan(1500);
    } finally {
      await planDb.$client.end();
    }
  });

  it("specializes company-only vs agent/project-only MTD/rolling rollups and short-circuits zero-token unpriced rows before heartbeat_runs EXISTS", async () => {
    const fixedNow = new Date("2026-07-20T15:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);

    const companyId = randomUUID();
    const agentIds = Array.from({ length: 24 }, () => randomUUID());
    const projectIds = Array.from({ length: 10 }, () => randomUUID());
    await db.insert(companies).values({ id: companyId, name: "Specialized Rollup Co", issuePrefix: "SRC" });
    await db.insert(agents).values(
      agentIds.map((id, i) => ({ id, companyId, name: `Spec Agent ${i}`, role: "engineer", status: "active" })),
    );
    await db.insert(projects).values(
      projectIds.map((id, i) => ({ id, companyId, name: `Spec Project ${i}`, status: "in_progress" })),
    );

    const runIds = Array.from({ length: 300 }, () => randomUUID());
    await db.insert(heartbeatRuns).values(
      runIds.map((id, i) => ({
        id,
        companyId,
        agentId: agentIds[i % agentIds.length]!,
        status: "succeeded",
        costAccountingPending: false,
        costAccountedAt: fixedNow,
        startedAt: new Date(fixedNow.getTime() - (i + 2) * 60_000),
        finishedAt: new Date(fixedNow.getTime() - (i + 1) * 60_000),
        usageJson: { ok: true },
      })),
    );

    // 2,500 monthly/rolling priced events + 300 zero-token metered `:final` unpriced events
    await db.$client`
      INSERT INTO cost_events (
        company_id, agent_id, project_id, provider, biller, billing_type,
        cost_status, model, input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at
      )
      SELECT
        ${companyId}::uuid,
        (${agentIds}::uuid[])[1 + (g % ${agentIds.length})],
        (${projectIds}::uuid[])[1 + (g % ${projectIds.length})],
        'openai', 'openai', 'metered_api', 'reported', 'gpt-5', 120, 0, 60, 1 + (g % 25),
        '2026-07-20T14:00:00.000Z'::timestamptz - ((g % 280) * interval '1 hour')
      FROM generate_series(1, 2500) g
    `;
    await db.insert(costEvents).values(
      Array.from({ length: 300 }, (_, i) => ({
        companyId,
        agentId: agentIds[i % agentIds.length]!,
        projectId: projectIds[i % projectIds.length]!,
        heartbeatRunId: runIds[i]!,
        idempotencyKey: `heartbeat:${runIds[i]!}:final`,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
        costCents: 0,
        occurredAt: new Date(fixedNow.getTime() - (i + 1) * 60_000),
      })),
    );

    // Sub-scenario A: company-only MTD policy
    const [companyOnlyPolicy] = await db
      .insert(budgetPolicies)
      .values({
        companyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        amount: 100_000,
        unpricedUsagePolicy: "block",
      })
      .returning();
    await db.execute(sql`ANALYZE companies, agents, projects, heartbeat_runs, cost_events, budget_policies`);

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const companyOnlyCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const [companyOnlyRef] = await computeObservedSpends(db, [companyOnlyPolicy!]);
      expect(companyOnlyCapture.result.policies).toHaveLength(1);
      expect(companyOnlyCapture.result.policies[0]!.observedAmountExact).toBe(companyOnlyRef!.totalExact);
      expect(companyOnlyCapture.result.policies[0]!.unpricedEventCount).toBe(0);
      expect(companyOnlyCapture.result.policies[0]!.unpricedUsageBlocked).toBe(false);

      const companyOnlyRaw = flattenRawPlan(await explainGenericPlanTree(planDb, companyOnlyCapture.queries[0]!));
      // Zero-token metered `:final` rows must short-circuit BEFORE probing lost_receipt_run on heartbeat_runs
      const lostReceiptNodes = companyOnlyRaw.filter((n) => n["Alias"] === "lost_receipt_run");
      expect(lostReceiptNodes.length).toBeGreaterThan(0);
      const lostReceiptLoops = lostReceiptNodes.reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      expect(lostReceiptLoops).toBe(0);

      // Company-only MTD branch must NOT execute a MixedAggregate / GROUPING SETS node inside mtd_rollups
      const mtdCte = companyOnlyRaw.find((n) => String(n["Subplan Name"] ?? "").includes("mtd_rollups"));
      expect(mtdCte).toBeDefined();
      const activeGroupingSets = flattenRawPlan(mtdCte!).filter(
        (n) => (n["Node Type"] === "MixedAggregate" || Array.isArray(n["Grouping Sets"])) && Number(n["Actual Loops"] ?? 0) > 0 && Number(n["Actual Rows"] ?? 0) > 0,
      );
      expect(activeGroupingSets).toHaveLength(0);

      // Sub-scenario B: replace company MTD with 2 agent MTD + 1 project MTD + 1 agent rolling_24h + 1 project rolling_72h
      await db.delete(budgetPolicies);
      const scopedPolicies = await db
        .insert(budgetPolicies)
        .values([
          { companyId, scopeType: "agent", scopeId: agentIds[0]!, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5000, unpricedUsagePolicy: "allow" },
          { companyId, scopeType: "agent", scopeId: agentIds[1]!, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5000, unpricedUsagePolicy: "allow" },
          { companyId, scopeType: "project", scopeId: projectIds[0]!, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 8000, unpricedUsagePolicy: "allow" },
          { companyId, scopeType: "agent", scopeId: agentIds[0]!, metric: "billed_cents", windowKind: "rolling_24h", amount: 2000, unpricedUsagePolicy: "allow" },
          { companyId, scopeType: "project", scopeId: projectIds[1]!, metric: "billed_cents", windowKind: "rolling_72h", amount: 3000, unpricedUsagePolicy: "allow" },
        ])
        .returning();
      await db.execute(sql`ANALYZE budget_policies`);

      const scopedCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const scopedRefs = await computeObservedSpends(db, scopedPolicies);
      const actualById = new Map(scopedCapture.result.policies.map((p) => [p.policyId, p]));
      for (const [idx, pol] of scopedPolicies.entries()) {
        expect(actualById.get(pol.id)?.observedAmountExact).toBe(scopedRefs[idx]!.totalExact);
      }

      const scopedRaw = flattenRawPlan(await explainGenericPlanTree(planDb, scopedCapture.queries[0]!));
      // When no company-scoped MTD or rolling policy exists, mtd_rollups and rolling_*_totals must NOT scan cost_events_company_occurred_idx
      const nonUnpricedCompanyScans = scopedRaw.filter(
        (n) => n["Index Name"] === "cost_events_company_occurred_idx" && Number(n["Actual Rows"] ?? 0) > 0,
      );
      expect(nonUnpricedCompanyScans).toHaveLength(0);
    } finally {
      await planDb.$client.end();
    }
  });

  it("registers all three consolidated concurrent partial indexes valid/ready and selects the live-runs partial index sort-free", async () => {
    const expectedIndexes = [
      "browser_use_runs_company_budget_unknown_idx",
      "activity_log_company_attention_transferred_idx",
      "heartbeat_runs_company_active_status_created_idx",
    ] as const;

    const migrationSql = await readFile(
      new URL("../../../packages/db/src/migrations/0549_mature_corsair.sql", import.meta.url),
      "utf8",
    );
    const migrationHash = createHash("sha256").update(migrationSql).digest("hex");
    const journalTables = await db.$client<{ schema_name: string }[]>`
      SELECT n.nspname AS schema_name
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = '__drizzle_migrations' AND c.relkind = 'r'
    `;
    const schemaName = journalTables[0]!.schema_name === "public" ? "public" : "drizzle";
    const deleted = await db.$client.unsafe<{ id: number }[]>(
      `DELETE FROM "${schemaName}"."__drizzle_migrations" WHERE hash = $1 RETURNING id`,
      [migrationHash],
    );
    expect(deleted).toHaveLength(1);
    await applyPendingMigrations(database.connectionString);

    const indexRows = await db.$client<{ relname: string; indisvalid: boolean; indisready: boolean; indexdef: string }[]>`
      SELECT c.relname, i.indisvalid, i.indisready, pg_get_indexdef(i.indexrelid) AS indexdef
      FROM pg_index i
      JOIN pg_class c ON c.oid = i.indexrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public'
        AND c.relname = ANY(${[...expectedIndexes]}::text[])
      ORDER BY c.relname
    `;
    expect(indexRows).toHaveLength(expectedIndexes.length);
    for (const name of expectedIndexes) {
      expect(indexRows.find((r) => r.relname === name)).toMatchObject({
        relname: name,
        indisvalid: true,
        indisready: true,
      });
    }
    const transferredDef = indexRows.find((r) => r.relname === "activity_log_company_attention_transferred_idx")!.indexdef;
    expect(transferredDef).toContain("(company_id, entity_id, created_at DESC)");
    expect(transferredDef).toContain("entity_type = 'issue'::text");
    expect(transferredDef).toContain("action = 'attention.transferred'::text");

    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Partial Index Co", issuePrefix: "PIC" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Partial Index Agent", adapterType: "paperclip_runner" });

    // Seed 1,500 settled heartbeat_runs + 15 running + 15 queued runs (> limit 10) for production listCompanyLiveRuns
    await db.$client`
      INSERT INTO heartbeat_runs (
        company_id, agent_id, scope_kind, runtime_mode, status, cost_accounting_pending, created_at, finished_at, usage_json
      )
      SELECT
        ${companyId}::uuid, ${agentId}::uuid, 'company', 'legacy', 'succeeded', false,
        now() - ((1600 - g) * interval '1 minute'),
        now() - ((1600 - g) * interval '1 minute') + interval '5 seconds',
        jsonb_build_object('summary', repeat('settled-run-', 30))
      FROM generate_series(1, 1500) g
    `;
    const activeSeed = Array.from({ length: 30 }, (_, idx) => ({
      companyId,
      agentId,
      scopeKind: "company" as const,
      runtimeMode: "legacy" as const,
      status: idx < 15 ? ("queued" as const) : ("running" as const),
      createdAt: new Date(Date.now() - (40 - idx) * 1_000),
      startedAt: idx >= 15 ? new Date(Date.now() - (40 - idx) * 1_000) : null,
    }));
    const insertedActive = await db.insert(heartbeatRuns).values(activeSeed).returning();
    const expectedTop10Ids = [...insertedActive]
      .sort((a, b) => {
        const rankDiff = (a.status === "running" ? 0 : 1) - (b.status === "running" ? 0 : 1);
        if (rankDiff !== 0) return rankDiff;
        const timeDiff = b.createdAt.getTime() - a.createdAt.getTime();
        return timeDiff !== 0 ? timeDiff : b.id.localeCompare(a.id);
      })
      .slice(0, 10)
      .map((r) => r.id);

    await db.execute(sql`ANALYZE heartbeat_runs, agents, companies`);

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const liveCapture = await captureClientQueries(planDb, () =>
        listCompanyLiveRuns(
          {
            db: planDb,
            access: { decideReads: false } as never,
            heartbeat: {
              buildRunOutputSilences: async (rows: unknown[]) => rows.map(() => ({ silent: false, silentMs: 0, thresholdMs: 60_000 })),
              decorateActiveRunStatus: <T>(r: T) => r,
            } as never,
            runRedactions: { redactForRuns: async (_cid: string, payload: unknown[]) => payload } as never,
            executionProjectionsForRuns: (async () => new Map()) as never,
          },
          {
            companyId,
            actor: { type: "board", userId: "user-1", isInstanceAdmin: true, companyIds: [companyId] },
            viewerUserId: "user-1",
            limit: 10,
            targetRunCount: 0,
            distinctTasks: false,
            timing: createLiveRunsReadTiming(),
          },
        ),
      );
      expect((liveCapture.result as Array<{ id: string }>).map((r) => r.id)).toEqual(expectedTop10Ids);
      const mainLiveQuery = liveCapture.queries.find((q) => q.query.includes("selected_active"))!;
      expect(mainLiveQuery).toBeDefined();
      const livePlan = await explainGenericPlan(planDb, mainLiveQuery);
      expect(livePlan.some((n) => n.index === "heartbeat_runs_company_active_status_created_idx")).toBe(true);
      expect(livePlan.some((n) => n.type === "Seq Scan" && n.relation === "heartbeat_runs")).toBe(false);
      expect(
        livePlan.some((n) => (n.type === "Sort" || n.type === "Incremental Sort") && n.sortKey?.some((k) => k.includes("hr.created_at"))),
      ).toBe(false);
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

  it("prunes unrelated-scope unpriced_events and pending_runs, deduplicates lost_receipt_run probes, and skips unused MTD grouping sets", async () => {
    const fixedNow = new Date("2026-08-20T15:00:00.000Z");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(fixedNow);

    const companyId = randomUUID();
    const agentIds = Array.from({ length: 12 }, () => randomUUID());
    const projectIds = Array.from({ length: 4 }, () => randomUUID());
    await db.insert(companies).values({ id: companyId, name: "Prune Scans Co", issuePrefix: "PSC" });
    await db.insert(agents).values(
      agentIds.map((id, i) => ({ id, companyId, name: `Prune Agent ${i}`, role: "engineer", status: "active" })),
    );
    await db.insert(projects).values(
      projectIds.map((id, i) => ({ id, companyId, name: `Prune Project ${i}`, status: "in_progress" })),
    );

    // Seed 60 heartbeat_runs: 1 pending on agent[0], 30 pending on unrelated agents[2..11], plus runs for `:final` unpriced events
    const runIds = Array.from({ length: 60 }, () => randomUUID());
    await db.insert(heartbeatRuns).values(
      runIds.map((id, i) => {
        const agentId = i < 2 ? agentIds[0]! : agentIds[2 + (i % 10)]!;
        const isPending = i === 0 || (i >= 10 && i < 40);
        const isLostReceipt = i >= 40;
        return {
          id,
          companyId,
          agentId,
          status: isPending ? "running" : "succeeded",
          costAccountingPending: isPending,
          costAccountedAt: isPending ? null : fixedNow,
          startedAt: new Date(fixedNow.getTime() - (i + 2) * 60_000),
          finishedAt: isPending ? null : new Date(fixedNow.getTime() - (i + 1) * 60_000),
          usageJson: {
            ledgerScope: { projectId: projectIds[i % projectIds.length]! },
            ...(isPending ? { budgetExposure: { sourceId: `src-${i}`, sequence: 1, costCents: "5.0000000" } } : {}),
            ...(isLostReceipt ? { accountingReceiptUnavailable: true } : {}),
          },
        };
      }),
    );

    // Seed priced events + unpriced `:final` events:
    // - 1 in-window (2h ago) unpriced `:final` event on agent[0] (non-exempt)
    // - 1 out-of-window (5d ago, outside rolling_24h) unpriced `:final` event on agent[0]
    // - 20 unrelated-agent unpriced `:final` events in the current month (on agents[2..11])
    await db.insert(costEvents).values([
      {
        companyId,
        agentId: agentIds[0]!,
        projectId: projectIds[0]!,
        heartbeatRunId: runIds[0]!,
        idempotencyKey: `heartbeat:${runIds[0]!}:final`,
        provider: "openai",
        biller: "openai",
        billingType: "unknown",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        costCents: 0,
        occurredAt: new Date(fixedNow.getTime() - 2 * 60 * 60_000),
      },
      {
        companyId,
        agentId: agentIds[0]!,
        projectId: projectIds[0]!,
        heartbeatRunId: runIds[1]!,
        idempotencyKey: `heartbeat:${runIds[1]!}:final`,
        provider: "openai",
        biller: "openai",
        billingType: "unknown",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        costCents: 0,
        occurredAt: new Date(fixedNow.getTime() - 5 * 24 * 60 * 60_000),
      },
      ...Array.from({ length: 20 }, (_, i) => {
        const runId = runIds[40 + i]!;
        return {
          companyId,
          agentId: agentIds[2 + (i % 10)]!,
          projectId: projectIds[1 + (i % 3)]!,
          heartbeatRunId: runId,
          idempotencyKey: `heartbeat:${runId}:final`,
          provider: "openai",
          biller: "openai",
          billingType: "unknown",
          costStatus: "unpriced",
          model: "gpt-5",
          inputTokens: 100,
          cachedInputTokens: 0,
          outputTokens: 50,
          costCents: 0,
          occurredAt: new Date(fixedNow.getTime() - (i + 1) * 60_000),
        };
      }),
      {
        companyId,
        agentId: agentIds[1]!,
        projectId: projectIds[0]!,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 200,
        cachedInputTokens: 0,
        outputTokens: 100,
        costCents: 42,
        occurredAt: new Date(fixedNow.getTime() - 3 * 60 * 60_000),
      },
      // NULL idempotency_key linked to a lost-receipt run must preserve 3-valued parity with computeObservedSpends
      {
        companyId,
        agentId: agentIds[1]!,
        projectId: projectIds[0]!,
        heartbeatRunId: runIds[40]!,
        idempotencyKey: null,
        provider: "openai",
        biller: "openai",
        billingType: "unknown",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 0,
        outputTokens: 50,
        costCents: 0,
        occurredAt: new Date(fixedNow.getTime() - 4 * 60 * 60_000),
      },
    ]);

    // Sub-scenario 1: Agent-only non-lifetime policies (no company or project policies).
    // Agent[0] has rolling_24h (allow), Agent[1] has calendar_month_utc (block).
    const agentOnlyPolicies = await db
      .insert(budgetPolicies)
      .values([
        { companyId, scopeType: "agent", scopeId: agentIds[0]!, metric: "billed_cents", windowKind: "rolling_24h", amount: 5000, unpricedUsagePolicy: "allow" },
        { companyId, scopeType: "agent", scopeId: agentIds[1]!, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5000, unpricedUsagePolicy: "block" },
      ])
      .returning();
    await db.execute(sql`ANALYZE companies, agents, projects, heartbeat_runs, cost_events, budget_policies`);

    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const agentOnlyCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const agentOnlyRefs = await computeObservedSpends(db, agentOnlyPolicies);
      const byId = new Map(agentOnlyCapture.result.policies.map((p) => [p.policyId, p]));
      for (const [idx, pol] of agentOnlyPolicies.entries()) {
        const actual = byId.get(pol.id)!;
        const expected = agentOnlyRefs[idx]!;
        expect(actual.observedAmountExact).toBe(expected.totalExact);
        expect(actual.unpricedEventCount).toBe(expected.unpricedEventCount);
        expect(actual.pendingRunCount).toBe(expected.pendingRunCount);
        expect(actual.unpricedUsageBlocked).toBe(
          pol.unpricedUsagePolicy !== "allow" && (expected.unpricedEventCount > 0 || expected.unknownBrowserRunCount > 0),
        );
      }
      // Agent[0] has allow policy but still reports unpricedEventCount = 1 (parity with computeObservedSpends)
      expect(byId.get(agentOnlyPolicies[0]!.id)!.unpricedEventCount).toBe(1);
      expect(byId.get(agentOnlyPolicies[0]!.id)!.unpricedUsageBlocked).toBe(false);

      const agentOnlyRaw = flattenRawPlan(await explainGenericPlanTree(planDb, agentOnlyCapture.queries[0]!));
      // Must NOT probe lost_receipt_run for the 20 unrelated agents or agent[0]'s out-of-window 5-day-old event
      // (only agent[0]'s 1 in-window `:final` event + agent[1]'s 1 NULL-key lost-receipt parity event = 2 probes)
      const lostReceiptLoops = agentOnlyRaw
        .filter((n) => n["Alias"] === "lost_receipt_run")
        .reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      expect(lostReceiptLoops).toBeLessThanOrEqual(2);
      // Agent[1] has a NULL-key unpriced event on a lost-receipt run; both overview and computeObservedSpends exclude it
      expect(byId.get(agentOnlyPolicies[1]!.id)!.unpricedEventCount).toBe(0);
      expect(byId.get(agentOnlyPolicies[1]!.id)!.unpricedUsageBlocked).toBe(false);

      // pending_runs must only materialize agent[0]'s 1 pending run, not the 30 unrelated agents' pending runs
      const pendingCte = agentOnlyRaw.find((n) => String(n["Subplan Name"] ?? "").includes("pending_runs"));
      expect(pendingCte).toBeDefined();
      expect(Number(pendingCte!["Actual Rows"] ?? 0)).toBe(1);

      // Sub-scenario 2: Overlapping company MTD + agent[0] lifetime + project[0] lifetime.
      // The single in-window `:final` event on (agent[0], project[0]) must only probe lost_receipt_run once, not 3x.
      await db.delete(budgetPolicies);
      const overlapPolicies = await db
        .insert(budgetPolicies)
        .values([
          { companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 50_000, unpricedUsagePolicy: "block" },
          { companyId, scopeType: "agent", scopeId: agentIds[0]!, metric: "billed_cents", windowKind: "lifetime", amount: 5000, unpricedUsagePolicy: "block" },
          { companyId, scopeType: "project", scopeId: projectIds[0]!, metric: "billed_cents", windowKind: "lifetime", amount: 8000, unpricedUsagePolicy: "block" },
        ])
        .returning();
      await db.execute(sql`ANALYZE budget_policies`);

      const overlapCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const overlapRefs = await computeObservedSpends(db, overlapPolicies);
      const overlapById = new Map(overlapCapture.result.policies.map((p) => [p.policyId, p]));
      for (const [idx, pol] of overlapPolicies.entries()) {
        expect(overlapById.get(pol.id)!.observedAmountExact).toBe(overlapRefs[idx]!.totalExact);
        expect(overlapById.get(pol.id)!.unpricedEventCount).toBe(overlapRefs[idx]!.unpricedEventCount);
      }

      const overlapRaw = flattenRawPlan(await explainGenericPlanTree(planDb, overlapCapture.queries[0]!));
      // 23 total unique candidate unpriced events exist across the company/lifetime scopes; deduplicating before
      // lost_receipt_run ensures at most 23 probes (not 25+ from duplicate branch evaluations).
      const overlapLostReceiptLoops = overlapRaw
        .filter((n) => n["Alias"] === "lost_receipt_run")
        .reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      expect(overlapLostReceiptLoops).toBeLessThanOrEqual(23);

      // Sub-scenario 3: Company MTD + Agent MTD (NO project MTD) -> mtd_rollups must not compute a (project_id) grouping set
      await db.delete(budgetPolicies);
      const companyAgentMtdPolicies = await db
        .insert(budgetPolicies)
        .values([
          { companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 50_000, unpricedUsagePolicy: "allow" },
          { companyId, scopeType: "agent", scopeId: agentIds[1]!, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 5000, unpricedUsagePolicy: "allow" },
        ])
        .returning();
      await db.execute(sql`ANALYZE budget_policies`);

      const mtdCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const mtdRefs = await computeObservedSpends(db, companyAgentMtdPolicies);
      const mtdById = new Map(mtdCapture.result.policies.map((p) => [p.policyId, p]));
      for (const [idx, pol] of companyAgentMtdPolicies.entries()) {
        expect(mtdById.get(pol.id)!.observedAmountExact).toBe(mtdRefs[idx]!.totalExact);
        expect(mtdById.get(pol.id)!.unpricedEventCount).toBe(mtdRefs[idx]!.unpricedEventCount);
      }

      const mtdRaw = flattenRawPlan(await explainGenericPlanTree(planDb, mtdCapture.queries[0]!));
      const mtdCte = mtdRaw.find((n) => String(n["Subplan Name"] ?? "").includes("mtd_rollups"));
      expect(mtdCte).toBeDefined();
      const activeMtdGroupingNodes = flattenRawPlan(mtdCte!).filter(
        (n) => Array.isArray(n["Grouping Sets"]) && Number(n["Actual Loops"] ?? 0) > 0 && Number(n["Actual Rows"] ?? 0) > 0,
      );
      expect(activeMtdGroupingNodes).toHaveLength(1);
      const groupKeys = (activeMtdGroupingNodes[0]!["Grouping Sets"] as Array<{ "Group Keys"?: unknown[] }>).flatMap(
        (gs) => gs["Group Keys"] ?? [],
      );
      expect(groupKeys).toHaveLength(2);
      expect(JSON.stringify(groupKeys)).not.toContain("project_id");

      // Sub-scenario 3b: Company MTD + Project MTD (NO agent MTD) -> mtd_rollups must skip the (agent_id) grouping set
      // and run at most one company-wide cost_events_company_occurred_idx scan.
      await db.delete(budgetPolicies);
      const companyProjectMtdPolicies = await db
        .insert(budgetPolicies)
        .values([
          { companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 50_000, unpricedUsagePolicy: "allow" },
          { companyId, scopeType: "project", scopeId: projectIds[0]!, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 8000, unpricedUsagePolicy: "allow" },
        ])
        .returning();
      await db.execute(sql`ANALYZE budget_policies`);

      const projectMtdCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      const projectMtdRefs = await computeObservedSpends(db, companyProjectMtdPolicies);
      const projectMtdById = new Map(projectMtdCapture.result.policies.map((p) => [p.policyId, p]));
      for (const [idx, pol] of companyProjectMtdPolicies.entries()) {
        expect(projectMtdById.get(pol.id)!.observedAmountExact).toBe(projectMtdRefs[idx]!.totalExact);
        expect(projectMtdById.get(pol.id)!.unpricedEventCount).toBe(projectMtdRefs[idx]!.unpricedEventCount);
      }

      const projectMtdRaw = flattenRawPlan(await explainGenericPlanTree(planDb, projectMtdCapture.queries[0]!));
      const projectMtdCte = projectMtdRaw.find((n) => String(n["Subplan Name"] ?? "").includes("mtd_rollups"));
      expect(projectMtdCte).toBeDefined();
      const activeProjectMtdGroupingNodes = flattenRawPlan(projectMtdCte!).filter(
        (n) => Array.isArray(n["Grouping Sets"]) && Number(n["Actual Loops"] ?? 0) > 0 && Number(n["Actual Rows"] ?? 0) > 0,
      );
      expect(activeProjectMtdGroupingNodes).toHaveLength(1);
      const projectGroupKeys = (
        activeProjectMtdGroupingNodes[0]!["Grouping Sets"] as Array<{ "Group Keys"?: unknown[] }>
      ).flatMap((gs) => gs["Group Keys"] ?? []);
      expect(projectGroupKeys).toHaveLength(2);
      expect(JSON.stringify(projectGroupKeys)).not.toContain("agent_id");
      const projectMtdCompanyScans = projectMtdRaw
        .filter((n) => n["Index Name"] === "cost_events_company_occurred_idx")
        .reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      expect(projectMtdCompanyScans).toBeLessThanOrEqual(1);

      // Sub-scenario 4: attempted_runs-only policy with an open incident preserves activeIncidents and skips
      // billed_cents tables (cost_events, heartbeat_runs, browser_use_runs).
      await db.delete(budgetPolicies);
      const [runCapPolicy] = await db
        .insert(budgetPolicies)
        .values({ companyId, scopeType: "company", scopeId: companyId, metric: "attempted_runs", windowKind: "rolling_24h", amount: 50, unpricedUsagePolicy: "allow" })
        .returning();
      await db.insert(budgetIncidents).values({
        companyId,
        policyId: runCapPolicy!.id,
        scopeType: "company",
        scopeId: companyId,
        metric: "attempted_runs",
        windowKind: "rolling_24h",
        windowStart: new Date("2026-08-19T15:00:00Z"),
        windowEnd: new Date("2026-08-20T15:00:00Z"),
        thresholdType: "soft",
        amountLimit: 50,
        amountObserved: 45,
        status: "open",
        approvalId: null,
      });
      await db.execute(sql`ANALYZE budget_policies, budget_incidents`);

      const runCapOnlyCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      expect(runCapOnlyCapture.queries).toHaveLength(1);
      expect(runCapOnlyCapture.result.policies).toHaveLength(1);
      expect(runCapOnlyCapture.result.activeIncidents).toHaveLength(1);
      const runCapOnlyRaw = flattenRawPlan(await explainGenericPlanTree(planDb, runCapOnlyCapture.queries[0]!));
      const billableTableScans = runCapOnlyRaw.filter(
        (n) =>
          ["cost_events", "heartbeat_runs", "browser_use_runs"].includes(String(n["Relation Name"] ?? "")) &&
          Number(n["Actual Loops"] ?? 0) > 0,
      );
      expect(billableTableScans).toHaveLength(0);

      // Sub-scenario 5: Empty budget_policies skips all spend/run/browser/attempt table scans in 1 SQL statement.
      await db.delete(budgetIncidents);
      await db.delete(budgetPolicies);
      await db.execute(sql`ANALYZE budget_policies, budget_incidents`);

      const emptyCapture = await captureClientQueries(planDb, () => budgetService(planDb).overview(companyId));
      expect(emptyCapture.queries).toHaveLength(1);
      expect(emptyCapture.result.policies).toEqual([]);
      expect(emptyCapture.result.activeIncidents).toEqual([]);
      const emptyRaw = flattenRawPlan(await explainGenericPlanTree(planDb, emptyCapture.queries[0]!));
      const executedDataScans = emptyRaw.filter(
        (n) =>
          ["cost_events", "heartbeat_runs", "browser_use_runs", "budget_run_attempts"].includes(String(n["Relation Name"] ?? "")) &&
          Number(n["Actual Loops"] ?? 0) > 0,
      );
      expect(executedDataScans).toHaveLength(0);
    } finally {
      await planDb.$client.end();
    }
  });

  it("tryEmptyBudgetOverviewFastPath matches budgetService.overview for 0-policy companies, 404s on missing companies, and falls back when policies or open incidents exist", async () => {
    const companyId = randomUUID();
    const agentA = randomUUID();
    const agentB = randomUUID();
    const projectId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Zero Policy Fast Path Co",
      issuePrefix: "ZPF",
      budgetMonthlyCents: 25_000,
      spentMonthlyCents: 1_250,
    });
    await db.insert(agents).values([
      {
        id: agentA,
        companyId,
        name: "Paused Agent",
        role: "engineer",
        status: "paused",
        pauseReason: "budget",
        lifecycleHolds: ["budget"],
      },
      {
        id: agentB,
        companyId,
        name: "Active Agent",
        role: "engineer",
        status: "active",
      },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Paused Project",
      status: "in_progress",
      pausedAt: new Date("2026-06-01T00:00:00Z"),
      pauseReason: "budget",
    });
    await db.insert(costEvents).values({
      companyId,
      agentId: agentA,
      projectId,
      provider: "openai",
      biller: "openai",
      billingType: "metered_api",
      costStatus: "reported",
      model: "gpt-5",
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 50,
      costCents: 420,
      occurredAt: new Date("2026-06-10T00:00:00Z"),
    });

    const service = budgetService(db);

    // (a) 0-policy / 0-incident company with cost events + paused scopes + legacy company budget columns
    const planDb = createDb(database.connectionString, { maxConnections: 1 });
    try {
      const fastCapture = await captureClientQueries(planDb, () =>
        tryEmptyBudgetOverviewFastPath(planDb, companyId),
      );
      expect(fastCapture.queries).toHaveLength(1);
      const sqlText = fastCapture.queries[0]!.query.toLowerCase();
      expect(sqlText).not.toContain("cost_events");
      expect(sqlText).not.toContain("heartbeat_runs");
      expect(sqlText).not.toContain("browser_use_runs");
      expect(sqlText).not.toContain("budget_run_attempts");

      const expectedOverview = await service.overview(companyId);
      expect(fastCapture.result).toEqual(expectedOverview);
      expect(fastCapture.result).toEqual({
        companyId,
        policies: [],
        activeIncidents: [],
        pausedAgentCount: 0,
        pausedProjectCount: 0,
        pendingApprovalCount: 0,
      });

      // (b) Missing company preserves exact 404 parity
      const missingCompanyId = randomUUID();
      await expect(tryEmptyBudgetOverviewFastPath(planDb, missingCompanyId)).rejects.toMatchObject({
        status: 404,
        message: "Company not found",
      });
      await expect(service.overview(missingCompanyId)).rejects.toMatchObject({
        status: 404,
        message: "Company not found",
      });

      // (c) Inactive policy -> returns null so full overview includes it
      const [inactivePolicy] = await db
        .insert(budgetPolicies)
        .values({
          companyId,
          scopeType: "agent",
          scopeId: agentA,
          metric: "billed_cents",
          windowKind: "calendar_month_utc",
          amount: 5000,
          isActive: false,
          unpricedUsagePolicy: "allow",
        })
        .returning();
      expect(await tryEmptyBudgetOverviewFastPath(planDb, companyId)).toBeNull();
      expect(
        await tryEmptyBudgetOverviewFastPath(planDb, companyId, { scopeType: "agent", scopeId: agentA }),
      ).toBeNull();

      // Scoped query for a different agent with 0 policies still takes fast path with exact parity
      const emptyAgentFast = await tryEmptyBudgetOverviewFastPath(planDb, companyId, {
        scopeType: "agent",
        scopeId: agentB,
      });
      expect(emptyAgentFast).toEqual(
        await service.overview(companyId, { scopeType: "agent", scopeId: agentB }),
      );

      // Resolved incident with 0 matching policies still takes fast path; open incident falls back to null
      await db.insert(budgetIncidents).values({
        companyId,
        policyId: inactivePolicy!.id,
        scopeType: "agent",
        scopeId: agentB,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: new Date("2026-06-01T00:00:00Z"),
        windowEnd: new Date("2026-07-01T00:00:00Z"),
        thresholdType: "soft",
        amountLimit: 1000,
        amountObserved: 900,
        status: "resolved",
        approvalId: null,
      });
      expect(
        await tryEmptyBudgetOverviewFastPath(planDb, companyId, { scopeType: "agent", scopeId: agentB }),
      ).toEqual(await service.overview(companyId, { scopeType: "agent", scopeId: agentB }));

      await db.insert(budgetIncidents).values({
        companyId,
        policyId: inactivePolicy!.id,
        scopeType: "agent",
        scopeId: agentB,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: new Date("2026-06-01T00:00:00Z"),
        windowEnd: new Date("2026-07-01T00:00:00Z"),
        thresholdType: "hard",
        amountLimit: 1000,
        amountObserved: 1100,
        status: "open",
        approvalId: null,
      });
      expect(
        await tryEmptyBudgetOverviewFastPath(planDb, companyId, { scopeType: "agent", scopeId: agentB }),
      ).toBeNull();
    } finally {
      await planDb.$client.end();
    }
  });
});
