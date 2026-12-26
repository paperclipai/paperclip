import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  budgetIncidents,
  budgetPolicies,
  companies,
  costEvents,
  createDb,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";
import { budgetService } from "../services/budgets.ts";
import { dashboardService, getUtcMonthStart } from "../services/dashboard.ts";
import { selectDashboardRunIds } from "../services/dashboard-run-selection.ts";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres dashboard service tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

function utcDay(offsetDays: number): Date {
  const now = new Date();
  const day = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, 12);
  return new Date(day);
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

describe("getUtcMonthStart", () => {
  it("anchors the monthly spend window to UTC month boundaries", () => {
    expect(getUtcMonthStart(new Date("2026-03-31T20:30:00.000-05:00")).toISOString()).toBe(
      "2026-04-01T00:00:00.000Z",
    );
    expect(getUtcMonthStart(new Date("2026-04-01T00:30:00.000+14:00")).toISOString()).toBe(
      "2026-03-01T00:00:00.000Z",
    );
  });
});

describeEmbeddedPostgres("dashboard service", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-dashboard-service-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(budgetIncidents);
    await db.delete(budgetPolicies);
    await db.delete(costEvents);
    await db.delete(approvals);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("selects distinct task cards before limiting and keeps taskless runs separate", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const repeatedIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const activeRunId = randomUUID();
    const otherTaskRunId = randomUUID();
    const tasklessRunId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Dashboard cards", issuePrefix: "CARDS" },
      { id: otherCompanyId, name: "Other company", issuePrefix: "OTHER" },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: otherAgentId, companyId: otherCompanyId, name: "Other", role: "engineer", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);
    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 6 }, (_, index) => ({
        id: randomUUID(), companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: repeatedIssueId },
        createdAt: new Date(`2026-04-10T10:0${index}:00.000Z`),
      })),
      { id: activeRunId, companyId, agentId, status: "running", contextSnapshot: { issueId: repeatedIssueId }, createdAt: new Date("2026-04-10T08:00:00.000Z") },
      { id: otherTaskRunId, companyId, agentId, status: "succeeded", contextSnapshot: { issueId: otherIssueId }, createdAt: new Date("2026-04-10T09:04:00.000Z") },
      { id: tasklessRunId, companyId, agentId, status: "succeeded", createdAt: new Date("2026-04-10T09:03:00.000Z") },
      { id: randomUUID(), companyId: otherCompanyId, agentId: otherAgentId, status: "running", contextSnapshot: { issueId: otherIssueId }, createdAt: new Date("2026-04-10T11:00:00.000Z") },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 3)).toEqual([
      activeRunId, otherTaskRunId, tasklessRunId,
    ]);
  });

  it("collapses task cards on native issue id before context issue or task id", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const nativeIssueId = randomUUID();
    const staleContextIssueId = randomUUID();
    const taskId = randomUUID();
    const otherIssueId = randomUUID();
    const activeNativeRunId = randomUUID();
    const newerNativeRunId = randomUUID();
    const newerTaskRunId = randomUUID();
    const olderTaskRunId = randomUUID();
    const otherIssueRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Native cards", issuePrefix: "NAT" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(heartbeatRuns).values([
      {
        id: activeNativeRunId, companyId, agentId, status: "running", nativeIssueId,
        contextSnapshot: { taskId: randomUUID() },
        createdAt: new Date("2026-04-10T08:00:00.000Z"),
      },
      {
        // Sorts ahead of the distinct issue. Without nativeIssueId this occupies a slot.
        id: newerNativeRunId, companyId, agentId, status: "succeeded", nativeIssueId,
        contextSnapshot: { issueId: staleContextIssueId },
        createdAt: new Date("2026-04-10T09:40:00.000Z"),
      },
      {
        // Sorts ahead of the older run for the same task. Without taskId both are kept.
        id: newerTaskRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { taskId },
        createdAt: new Date("2026-04-10T09:35:00.000Z"),
      },
      {
        id: olderTaskRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { taskId },
        createdAt: new Date("2026-04-10T09:20:00.000Z"),
      },
      {
        id: otherIssueRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date("2026-04-10T09:10:00.000Z"),
      },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 3)).toEqual([
      activeNativeRunId, newerTaskRunId, otherIssueRunId,
    ]);
  });

  it("collapses task cards on the bound issue id before context ids", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const boundIssueId = randomUUID();
    const otherIssueId = randomUUID();
    const boundRunId = randomUUID();
    const contextRunId = randomUUID();
    const otherIssueRunId = randomUUID();

    await db.insert(companies).values({ id: companyId, name: "Bound cards", issuePrefix: "BND" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await db.insert(issues).values({ id: boundIssueId, companyId, title: "Bound task" });
    await db.insert(heartbeatRuns).values([
      {
        // Bound to the issue, with a stale context id. Without issueId this occupies two slots.
        id: boundRunId, companyId, agentId, status: "succeeded", scopeKind: "issue", issueId: boundIssueId,
        contextSnapshot: { issueId: randomUUID() },
        createdAt: new Date("2026-04-10T09:40:00.000Z"),
      },
      {
        id: contextRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: boundIssueId },
        createdAt: new Date("2026-04-10T09:30:00.000Z"),
      },
      {
        id: otherIssueRunId, companyId, agentId, status: "succeeded",
        contextSnapshot: { issueId: otherIssueId },
        createdAt: new Date("2026-04-10T09:10:00.000Z"),
      },
    ]);

    expect(await selectDashboardRunIds(db, companyId, 2)).toEqual([boundRunId, otherIssueRunId]);
  });

  it("short-circuits recent history in 1 CTE query when active runs satisfy limit and falls back cleanly on dense repeats under force_generic_plan", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const repeatedIssueId = randomUUID();
    const olderIssueOne = randomUUID();
    const olderIssueTwo = randomUUID();
    const activeIds = [randomUUID(), randomUUID(), randomUUID()];

    await db.insert(companies).values({ id: companyId, name: "Fast dashboard selection", issuePrefix: "FDS" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "Builder", role: "engineer", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });

    const t0 = new Date("2026-04-10T06:00:00.000Z").getTime();
    let newestRepeatedId = "";
    const olderOneRunId = randomUUID();
    const olderTwoRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: olderTwoRunId,
        companyId,
        agentId,
        status: "succeeded",
        nativeIssueId: olderIssueTwo,
        createdAt: new Date(t0),
      },
      {
        id: olderOneRunId,
        companyId,
        agentId,
        status: "succeeded",
        nativeIssueId: olderIssueOne,
        createdAt: new Date(t0 + 1_000),
      },
      ...Array.from({ length: 130 }, (_, idx) => {
        const id = randomUUID();
        if (idx === 129) newestRepeatedId = id;
        return {
          id,
          companyId,
          agentId,
          status: "succeeded",
          nativeIssueId: repeatedIssueId,
          contextSnapshot: { issueId: repeatedIssueId, largeField: "x".repeat(512) },
          createdAt: new Date(t0 + 2_000 + idx * 1_000),
        };
      }),
      ...activeIds.map((id, idx) => ({
        id,
        companyId,
        agentId,
        status: idx === 0 ? "running" : "queued",
        nativeIssueId: randomUUID(),
        createdAt: new Date(t0 + 200_000 + idx * 1_000),
      })),
    ]);
    await db.execute(sql`analyze heartbeat_runs;`);

    const activeSatisfied = await captureClientQueries(db, () => selectDashboardRunIds(db, companyId, 3));
    expect(activeSatisfied.result).toEqual([activeIds[2], activeIds[1], activeIds[0]]);
    expect(activeSatisfied.queries).toHaveLength(1);
    expect(activeSatisfied.queries[0]!.query).toContain("'queued', 'running'");

    const genericNodes = await explainGenericPlan(db, activeSatisfied.queries[0]!);
    // The recent-history branch short-circuits (0 loops) when active runs already reach `limit`.
    expect(genericNodes.some((node) => node.loops === 0)).toBe(true);

    // When limit=6 exceeds the 3 active tasks and the initial adaptive window (100) only sees 1 repeated task,
    // fallback widens to MAX_CANDIDATES_PER_POOL (1000) to find the older distinct tasks.
    const fallbackResult = await selectDashboardRunIds(db, companyId, 6);
    expect(fallbackResult).toEqual([
      activeIds[2],
      activeIds[1],
      activeIds[0],
      newestRepeatedId,
      olderOneRunId,
      olderTwoRunId,
    ]);
  });

  it("aggregates the full 14-day run activity window without recent-run truncation", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();
    const today = utcDay(0);
    const weekAgo = utcDay(-7);

    await db.insert(companies).values([
      {
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: otherCompanyId,
        name: "Other",
        issuePrefix: `T${otherCompanyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
    ]);

    await db.insert(agents).values([
      {
        id: agentId,
        companyId,
        name: "CodexCoder",
        role: "engineer",
        status: "running",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: otherAgentId,
        companyId: otherCompanyId,
        name: "OtherAgent",
        role: "engineer",
        status: "running",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 105 }, () => ({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: today,
      })),
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "failed",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "timed_out",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "cancelled",
        createdAt: weekAgo,
      },
      {
        id: randomUUID(),
        companyId: otherCompanyId,
        agentId: otherAgentId,
        invocationSource: "assignment",
        status: "succeeded",
        createdAt: weekAgo,
      },
    ]);

    const summary = await dashboardService(db).summary(companyId);

    expect(summary.runActivity).toHaveLength(14);
    const todayBucket = summary.runActivity.find((bucket) => bucket.date === utcDateKey(today));
    const weekAgoBucket = summary.runActivity.find((bucket) => bucket.date === utcDateKey(weekAgo));

    expect(todayBucket).toMatchObject({
      succeeded: 105,
      failed: 0,
      recovered: 0,
      other: 0,
      total: 105,
      failedByErrorCode: {},
    });
    expect(weekAgoBucket).toMatchObject({
      succeeded: 0,
      failed: 2,
      recovered: 0,
      other: 1,
      total: 3,
      // failed + timed_out with no error code both bucket under "unknown"
      failedByErrorCode: { unknown: 2 },
    });
  });

  it("separates recovered restart kills from true failures and breaks failures down by error code", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-2);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const base = {
      companyId,
      agentId,
      invocationSource: "assignment",
      createdAt: day,
    };

    // Direct recovery: a process-loss kill whose retry succeeded.
    const original = randomUUID();
    const retry = randomUUID();
    // Chained recovery: kill -> failed retry -> succeeded retry (both kills recovered).
    const chainedOriginal = randomUUID();
    const chainedRetry = randomUUID();
    const chainedRetrySuccess = randomUUID();
    // A genuine, unrecovered failure that should remain in the failed count.
    const trueFailure = randomUUID();

    await db.insert(heartbeatRuns).values([
      { ...base, id: original, status: "failed", errorCode: "process_lost" },
      { ...base, id: retry, status: "succeeded", retryOfRunId: original },
      { ...base, id: chainedOriginal, status: "failed", errorCode: "process_lost" },
      { ...base, id: chainedRetry, status: "failed", errorCode: "process_lost", retryOfRunId: chainedOriginal },
      { ...base, id: chainedRetrySuccess, status: "succeeded", retryOfRunId: chainedRetry },
      { ...base, id: trueFailure, status: "failed", errorCode: "provider_quota" },
    ]);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let summary!: Awaited<ReturnType<ReturnType<typeof dashboardService>["summary"]>>;
    try {
      const captured = await captureClientQueries(planDb, () => dashboardService(planDb).summary(companyId));
      summary = captured.result;

      const companyQuery = captured.queries.find((entry) => entry.query.includes('from "companies"'));
      expect(companyQuery?.query).toContain('"budget_monthly_cents"');
      expect(companyQuery?.query).not.toContain('"issue_prefix"');

      const runActivityQuery = captured.queries.find((entry) => entry.query.includes("recovered_runs"));
      expect(runActivityQuery).toBeDefined();

      const planTree = await explainGenericPlanTree(planDb, runActivityQuery!);
      const recursiveUnion = flattenRawPlan(planTree).find((node) => node["Node Type"] === "Recursive Union");
      expect(recursiveUnion).toBeDefined();

      const scannedCtes = flattenRawPlan(recursiveUnion!)
        .filter((node) => node["Node Type"] === "CTE Scan")
        .map((node) => String(node["CTE Name"] ?? ""));
      expect(scannedCtes).toContain("retry_edges");
      expect(scannedCtes).not.toContain("window_runs");
    } finally {
      await planDb.$client.end();
    }
    const bucket = summary.runActivity.find((b) => b.date === utcDateKey(day));

    expect(bucket).toMatchObject({
      succeeded: 2,
      // original + chainedOriginal + chainedRetry all recovered via a later success
      recovered: 3,
      failed: 1,
      other: 0,
      total: 6,
      failedByErrorCode: { provider_quota: 1 },
    });
    // process_lost kills that recovered must not leak into the failed breakdown.
    expect(bucket?.failedByErrorCode.process_lost).toBeUndefined();
  });

  it("counts a recovered shutdown interrupt toward recovered, not other", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-1);
    const shutdown = randomUUID();
    const shutdownRetry = randomUUID();
    const stranded = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const base = {
      companyId,
      agentId,
      invocationSource: "assignment" as const,
      createdAt: day,
    };
    await db.insert(heartbeatRuns).values([
      { ...base, id: shutdown, status: "interrupted", errorCode: "server_shutdown_interrupted" },
      { ...base, id: shutdownRetry, status: "succeeded", retryOfRunId: shutdown },
      { ...base, id: stranded, status: "interrupted", errorCode: "server_shutdown_interrupted" },
    ]);

    const summary = await dashboardService(db).summary(companyId);
    const bucket = summary.runActivity.find((entry) => entry.date === utcDateKey(day));
    expect(bucket).toMatchObject({
      succeeded: 1,
      recovered: 1,
      failed: 0,
      other: 1,
      total: 3,
      failedByErrorCode: {},
    });
  });

  it("reports queued, retrying and running runs as pending", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-1);

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "running",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(heartbeatRuns).values(
      ["succeeded", "queued", "scheduled_retry", "running", "cancelled"].map((status) => ({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment",
        status,
        createdAt: day,
      })),
    );

    const summary = await dashboardService(db).summary(companyId);
    const bucket = summary.runActivity.find((entry) => entry.date === utcDateKey(day));
    expect(bucket).toMatchObject({ succeeded: 1, other: 4, pending: 3, total: 5 });
  });

  it("throws 404 when the company does not exist", async () => {
    await expect(dashboardService(db).summary(randomUUID())).rejects.toMatchObject({ status: 404 });
  });

  it("matches budgets.overview counts across incidents, approvals, paused scopes, and companies", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const pausedAgentWithTwoPolicies = randomUUID();
    const pausedAgentWithInactivePolicy = randomUUID();
    const pausedAgentWithoutPolicy = randomUUID();
    const activeAgentWithPolicy = randomUUID();
    const deletedAgentId = randomUUID();
    const otherCompanyPausedAgent = randomUUID();
    const pausedProjectWithPolicy = randomUUID();
    const pausedProjectWithInactivePolicy = randomUUID();
    const pausedProjectWithoutPolicy = randomUUID();
    const activeProjectWithPolicy = randomUUID();
    const deletedProjectId = randomUUID();
    const otherCompanyPausedProject = randomUUID();
    const pendingApprovalId = randomUUID();
    const approvedApprovalId = randomUUID();
    const otherCompanyPendingApprovalId = randomUUID();
    const now = new Date();
    const monthStart = getUtcMonthStart(now);
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    await db.insert(companies).values([
      { id: companyId, name: "BudgetCo", issuePrefix: "BUD", budgetMonthlyCents: 50_000 },
      { id: otherCompanyId, name: "OtherCo", issuePrefix: "OTH", budgetMonthlyCents: 50_000 },
    ]);

    await db.insert(agents).values([
      { id: pausedAgentWithTwoPolicies, companyId, name: "A1", role: "engineer", status: "paused", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: pausedAgentWithInactivePolicy, companyId, name: "A2", role: "engineer", status: "paused", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: pausedAgentWithoutPolicy, companyId, name: "A3", role: "engineer", status: "paused", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: activeAgentWithPolicy, companyId, name: "A4", role: "engineer", status: "idle", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
      { id: otherCompanyPausedAgent, companyId: otherCompanyId, name: "OA1", role: "engineer", status: "paused", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} },
    ]);

    await db.insert(projects).values([
      { id: pausedProjectWithPolicy, companyId, name: "P1", pausedAt: now, pauseReason: "budget" },
      { id: pausedProjectWithInactivePolicy, companyId, name: "P2", pausedAt: now, pauseReason: "manual" },
      { id: pausedProjectWithoutPolicy, companyId, name: "P3", pausedAt: now, pauseReason: "manual" },
      { id: activeProjectWithPolicy, companyId, name: "P4", pausedAt: null, pauseReason: null },
      { id: otherCompanyPausedProject, companyId: otherCompanyId, name: "OP1", pausedAt: now, pauseReason: "budget" },
    ]);

    await db.insert(approvals).values([
      { id: pendingApprovalId, companyId, type: "budget_override_required", status: "pending", payload: {} },
      { id: approvedApprovalId, companyId, type: "budget_override_required", status: "approved", payload: {} },
      { id: otherCompanyPendingApprovalId, companyId: otherCompanyId, type: "budget_override_required", status: "pending", payload: {} },
    ]);

    const companyPolicyId = randomUUID();
    const otherCompanyPolicyId = randomUUID();
    const agentPolicyMonthId = randomUUID();
    const agentPolicyLifetimeId = randomUUID();
    await db.insert(budgetPolicies).values([
      { id: companyPolicyId, companyId, scopeType: "company", scopeId: companyId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 50_000, isActive: true },
      { id: agentPolicyMonthId, companyId, scopeType: "agent", scopeId: pausedAgentWithTwoPolicies, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, isActive: true },
      { id: agentPolicyLifetimeId, companyId, scopeType: "agent", scopeId: pausedAgentWithTwoPolicies, metric: "billed_cents", windowKind: "lifetime", amount: 20_000, isActive: true },
      { id: randomUUID(), companyId, scopeType: "agent", scopeId: pausedAgentWithInactivePolicy, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, isActive: false },
      { id: randomUUID(), companyId, scopeType: "agent", scopeId: activeAgentWithPolicy, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, isActive: true },
      { id: randomUUID(), companyId, scopeType: "agent", scopeId: deletedAgentId, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, isActive: true },
      { id: randomUUID(), companyId, scopeType: "project", scopeId: pausedProjectWithPolicy, metric: "billed_cents", windowKind: "lifetime", amount: 10_000, isActive: true },
      { id: randomUUID(), companyId, scopeType: "project", scopeId: pausedProjectWithInactivePolicy, metric: "billed_cents", windowKind: "lifetime", amount: 10_000, isActive: false },
      { id: randomUUID(), companyId, scopeType: "project", scopeId: activeProjectWithPolicy, metric: "billed_cents", windowKind: "lifetime", amount: 10_000, isActive: true },
      { id: randomUUID(), companyId, scopeType: "project", scopeId: deletedProjectId, metric: "billed_cents", windowKind: "lifetime", amount: 10_000, isActive: true },
      { id: otherCompanyPolicyId, companyId: otherCompanyId, scopeType: "agent", scopeId: otherCompanyPausedAgent, metric: "billed_cents", windowKind: "calendar_month_utc", amount: 10_000, isActive: true },
      { id: randomUUID(), companyId: otherCompanyId, scopeType: "project", scopeId: otherCompanyPausedProject, metric: "billed_cents", windowKind: "lifetime", amount: 10_000, isActive: true },
    ]);

    await db.insert(budgetIncidents).values([
      {
        id: randomUUID(),
        companyId,
        policyId: companyPolicyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: monthStart,
        windowEnd: monthEnd,
        thresholdType: "hard",
        amountLimit: 50_000,
        amountObserved: 55_000,
        status: "open",
        approvalId: pendingApprovalId,
      },
      {
        id: randomUUID(),
        companyId,
        policyId: agentPolicyMonthId,
        scopeType: "agent",
        scopeId: pausedAgentWithTwoPolicies,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: monthStart,
        windowEnd: monthEnd,
        thresholdType: "hard",
        amountLimit: 10_000,
        amountObserved: 12_000,
        status: "open",
        approvalId: approvedApprovalId,
      },
      {
        id: randomUUID(),
        companyId,
        policyId: agentPolicyLifetimeId,
        scopeType: "agent",
        scopeId: pausedAgentWithTwoPolicies,
        metric: "billed_cents",
        windowKind: "lifetime",
        windowStart: monthStart,
        windowEnd: monthEnd,
        thresholdType: "soft",
        amountLimit: 20_000,
        amountObserved: 18_000,
        status: "open",
        approvalId: null,
      },
      {
        id: randomUUID(),
        companyId,
        policyId: companyPolicyId,
        scopeType: "company",
        scopeId: companyId,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: monthStart,
        windowEnd: monthEnd,
        thresholdType: "soft",
        amountLimit: 50_000,
        amountObserved: 45_000,
        status: "resolved",
        approvalId: null,
      },
      {
        id: randomUUID(),
        companyId: otherCompanyId,
        policyId: otherCompanyPolicyId,
        scopeType: "agent",
        scopeId: otherCompanyPausedAgent,
        metric: "billed_cents",
        windowKind: "calendar_month_utc",
        windowStart: monthStart,
        windowEnd: monthEnd,
        thresholdType: "hard",
        amountLimit: 10_000,
        amountObserved: 15_000,
        status: "open",
        approvalId: otherCompanyPendingApprovalId,
      },
    ]);

    await db.insert(costEvents).values([
      {
        id: randomUUID(),
        companyId,
        agentId: activeAgentWithPolicy,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 50,
        costCents: 12_500,
        occurredAt: now,
      },
    ]);

    await db.insert(issues).values([
      { id: randomUUID(), companyId, title: "Open task", status: "todo" },
      { id: randomUUID(), companyId, title: "Running task", status: "in_progress" },
      { id: randomUUID(), companyId, title: "Blocked task", status: "blocked" },
      { id: randomUUID(), companyId, title: "Done task", status: "done" },
      { id: randomUUID(), companyId, title: "Cancelled task", status: "cancelled" },
    ]);

    const budgets = budgetService(db);
    const [overview, counts, summary] = await Promise.all([
      budgets.overview(companyId),
      budgets.dashboardCounts(companyId),
      dashboardService(db).summary(companyId),
    ]);

    expect(counts).toEqual({
      activeIncidents: overview.activeIncidents.length,
      pendingApprovalCount: overview.pendingApprovalCount,
      pausedAgentCount: overview.pausedAgentCount,
      pausedProjectCount: overview.pausedProjectCount,
    });
    expect(counts).toEqual({
      activeIncidents: 3,
      pendingApprovalCount: 1,
      pausedAgentCount: 2,
      pausedProjectCount: 2,
    });
    expect(summary).toMatchObject({
      companyId,
      agents: { active: 1, running: 0, paused: 3, error: 0 },
      tasks: { open: 3, inProgress: 1, blocked: 1, done: 1 },
      costs: { monthSpendCents: 12_500, monthBudgetCents: 50_000, monthUtilizationPercent: 25 },
      pendingApprovals: 1,
      budgets: {
        activeIncidents: 3,
        pendingApprovals: 1,
        pausedAgents: 2,
        pausedProjects: 2,
      },
    });
  });
});
