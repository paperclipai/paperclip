import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  activityLog,
  agents,
  budgetEvaluationWork,
  companies,
  costEvents,
  createDb,
  projects,
  type Db,
} from "@paperclipai/db";
import { agentRecordQueries } from "../lib/agent-records.js";
import { computeObservedSpends, type SpendPolicy } from "../services/budget-exposure.js";
import {
  attachCacheInvalidationPeerTransport,
  cacheInvalidationBus,
  type PeerCacheInvalidationEnvelope,
} from "../services/cache-invalidation-bus.js";
import {
  invalidateCostSpendReadCache,
  readCachedCompanyMonthlySpend,
  readCachedMonthlySpendByAgentIds,
} from "../services/cost-spend-read-cache.js";
import { costService } from "../services/costs.js";
import { dashboardService, getUtcMonthStart } from "../services/dashboard.js";
import {
  meterDatabaseStatements,
  type MeteredStatement,
} from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";

const support = await getEmbeddedPostgresTestSupport();
const describeDatabase = support.supported ? describe : describe.skip;

function countCostEventsStatements(statements: readonly MeteredStatement[]): number {
  return statements.filter((entry) => /\bcost_events\b/i.test(entry.sql)).length;
}

describeDatabase("cost_events spend read cache", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-cost-spend-cache-");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
  }, 30_000);

  afterEach(async () => {
    vi.restoreAllMocks();
    cacheInvalidationBus.resetForTests();
    invalidateCostSpendReadCache();
    await db.delete(activityLog);
    await db.delete(budgetEvaluationWork);
    await db.delete(costEvents);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 0 });
    await database?.cleanup();
  });

  async function measureWave<T>(fn: () => Promise<T>): Promise<{
    result: T;
    statements: number;
    waits: number;
    log: MeteredStatement[];
  }> {
    const before = meter.read();
    meter.startLog();
    try {
      const result = await fn();
      const log = meter.stopLog();
      const after = meter.read();
      return {
        result,
        statements: after.statements - before.statements,
        waits: after.waits - before.waits,
        log,
      };
    } catch (error) {
      meter.stopLog();
      throw error;
    }
  }

  async function seedCompanyFixture(label: string) {
    const companyId = randomUUID();
    const agentA = randomUUID();
    const agentB = randomUUID();
    const projectId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: `Spend Cache ${label} ${companyId.slice(0, 6)}`,
      issuePrefix: `C${companyId.replaceAll("-", "").slice(0, 7).toUpperCase()}`,
      budgetMonthlyCents: 100_000,
    });
    await db.insert(agents).values([
      {
        id: agentA,
        companyId,
        name: `Agent A ${label}`,
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        status: "idle",
      },
      {
        id: agentB,
        companyId,
        name: `Agent B ${label}`,
        role: "engineer",
        adapterType: "process",
        adapterConfig: {},
        runtimeConfig: {},
        status: "idle",
      },
    ]);
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: `Project ${label}`,
      status: "in_progress",
    });
    return { companyId, agentA, agentB, projectId };
  }

  it("caches computeObservedSpends, dashboard.summary, and hydrateAgentSpend with 0 cost_events queries on warm cache and invalidates per-company on writes & peer events", async () => {
    const f1 = await seedCompanyFixture("one");
    const f2 = await seedCompanyFixture("two");
    const now = new Date();

    await db.insert(costEvents).values([
      {
        id: randomUUID(),
        companyId: f1.companyId,
        agentId: f1.agentA,
        projectId: f1.projectId,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 50,
        costCents: 1200,
        occurredAt: now,
      },
      {
        id: randomUUID(),
        companyId: f2.companyId,
        agentId: f2.agentA,
        projectId: f2.projectId,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 50,
        costCents: 3400,
        occurredAt: now,
      },
    ]);

    const f1Policies: SpendPolicy[] = [
      { companyId: f1.companyId, scopeType: "company", scopeId: f1.companyId, windowKind: "calendar_month_utc", metric: "billed_cents" },
      { companyId: f1.companyId, scopeType: "agent", scopeId: f1.agentA, windowKind: "calendar_month_utc", metric: "billed_cents" },
      { companyId: f1.companyId, scopeType: "project", scopeId: f1.projectId, windowKind: "lifetime", metric: "billed_cents" },
    ];
    const f2Policies: SpendPolicy[] = [
      { companyId: f2.companyId, scopeType: "company", scopeId: f2.companyId, windowKind: "calendar_month_utc", metric: "billed_cents" },
    ];

    const dashboard = dashboardService(db);
    const records = agentRecordQueries(db);

    // Cold reads warm all three caches for both companies.
    const coldObs1 = await computeObservedSpends(db, f1Policies, now);
    expect(coldObs1.map((o) => o.total)).toEqual([1200, 1200, 1200]);
    const coldObs2 = await computeObservedSpends(db, f2Policies, now);
    expect(coldObs2.map((o) => o.total)).toEqual([3400]);

    const coldDash1 = await dashboard.summary(f1.companyId);
    expect(coldDash1.costs.monthSpendCents).toBe(1200);
    const coldDash2 = await dashboard.summary(f2.companyId);
    expect(coldDash2.costs.monthSpendCents).toBe(3400);

    const coldAgents1 = await records.hydrateAgentSpend([
      { id: f1.agentA, companyId: f1.companyId, spentMonthlyCents: 0 },
      { id: f1.agentB, companyId: f1.companyId, spentMonthlyCents: 0 },
    ]);
    expect(coldAgents1.map((a) => a.spentMonthlyCents)).toEqual([1200, 0]);
    const coldAgents2 = await records.hydrateAgentSpend([
      { id: f2.agentA, companyId: f2.companyId, spentMonthlyCents: 0 },
    ]);
    expect(coldAgents2.map((a) => a.spentMonthlyCents)).toEqual([3400]);

    // Warm reads MUST execute 0 statements touching cost_events and eliminate
    // extra waits for dashboard/agent spend!
    const warmWave = await measureWave(async () => {
      for (let i = 0; i < 5; i += 1) {
        const obs = await computeObservedSpends(db, f1Policies, now);
        expect(obs.map((o) => o.total)).toEqual([1200, 1200, 1200]);

        const summary = await dashboard.summary(f1.companyId);
        expect(summary.costs.monthSpendCents).toBe(1200);

        const hydrated = await records.hydrateAgentSpend([
          { id: f1.agentA, companyId: f1.companyId, spentMonthlyCents: 0 },
          { id: f1.agentB, companyId: f1.companyId, spentMonthlyCents: 0 },
        ]);
        expect(hydrated.map((a) => a.spentMonthlyCents)).toEqual([1200, 0]);
      }
    });
    expect(countCostEventsStatements(warmWave.log)).toBe(0);
    // Warm hydrateAgentSpend alone should execute 0 DB statements and 0 waits.
    const warmAgentWave = await measureWave(() =>
      records.hydrateAgentSpend([
        { id: f1.agentA, companyId: f1.companyId, spentMonthlyCents: 0 },
        { id: f1.agentB, companyId: f1.companyId, spentMonthlyCents: 0 },
      ]),
    );
    expect(warmAgentWave.statements).toBe(0);
    expect(warmAgentWave.waits).toBe(0);

    // Local insert into company 1 immediately invalidates company 1 and publishes peer invalidation,
    // while leaving company 2 warm!
    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    const detach = attachCacheInvalidationPeerTransport({
      localBootId: "boot-local-1",
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });

    const newEventId = randomUUID();
    await db.insert(costEvents).values({
      id: newEventId,
      companyId: f1.companyId,
      agentId: f1.agentB,
      projectId: f1.projectId,
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 500,
      occurredAt: now,
    });
    detach();

    expect(broadcasted.some((e) => e.scope === "cost_events" && e.companyId === f1.companyId)).toBe(true);

    // Company 1 sees the new spend immediately across all three surfaces.
    const afterInsertObs1 = await computeObservedSpends(db, f1Policies, now);
    expect(afterInsertObs1.map((o) => o.total)).toEqual([1700, 1200, 1700]);
    const afterInsertDash1 = await dashboard.summary(f1.companyId);
    expect(afterInsertDash1.costs.monthSpendCents).toBe(1700);
    const afterInsertAgents1 = await records.hydrateAgentSpend([
      { id: f1.agentA, companyId: f1.companyId, spentMonthlyCents: 0 },
      { id: f1.agentB, companyId: f1.companyId, spentMonthlyCents: 0 },
    ]);
    expect(afterInsertAgents1.map((a) => a.spentMonthlyCents)).toEqual([1200, 500]);

    // Company 2 remained warm (0 cost_events statements!).
    const f2StillWarmWave = await measureWave(async () => {
      const obs2 = await computeObservedSpends(db, f2Policies, now);
      expect(obs2.map((o) => o.total)).toEqual([3400]);
      const dash2 = await dashboard.summary(f2.companyId);
      expect(dash2.costs.monthSpendCents).toBe(3400);
      const agents2 = await records.hydrateAgentSpend([
        { id: f2.agentA, companyId: f2.companyId, spentMonthlyCents: 0 },
      ]);
      expect(agents2.map((a) => a.spentMonthlyCents)).toEqual([3400]);
    });
    expect(countCostEventsStatements(f2StillWarmWave.log)).toBe(0);

    // Local update on cost_events immediately invalidates and reflects new spend.
    await db
      .update(costEvents)
      .set({ costCents: 900 })
      .where(eq(costEvents.id, newEventId));
    const afterUpdateObs1 = await computeObservedSpends(db, f1Policies, now);
    expect(afterUpdateObs1.map((o) => o.total)).toEqual([2100, 1200, 2100]);

    // Re-warm company 2, then send a company-1-only peer invalidation.
    await computeObservedSpends(db, f2Policies, now);
    cacheInvalidationBus.receivePeerInvalidation({
      version: 1,
      originBootId: `peer-${randomUUID()}`,
      originSeq: 1,
      emittedAtMs: Date.now(),
      scope: "cost_events",
      companyId: f1.companyId,
    });

    const peerCheckWave = await measureWave(async () => {
      // Company 2 must still be cached.
      await computeObservedSpends(db, f2Policies, now);
    });
    expect(countCostEventsStatements(peerCheckWave.log)).toBe(0);
    expect(peerCheckWave.statements).toBe(1);
    expect(peerCheckWave.waits).toBe(1);

    const peerRefetchWave = await measureWave(async () => {
      // Company 1 must re-query cost_events.
      await computeObservedSpends(db, f1Policies, now);
    });
    expect(countCostEventsStatements(peerRefetchWave.log)).toBe(1);
    expect(peerRefetchWave.statements).toBe(2);
    expect(peerRefetchWave.waits).toBe(1);
  });

  it("invalidates root-db spend caches immediately when costService.createEvent writes via accountingDb(db)", async () => {
    const f = await seedCompanyFixture("accounting-pool");
    const now = new Date();
    const dashboard = dashboardService(db);
    const records = agentRecordQueries(db);
    const costs = costService(db);

    const policy: SpendPolicy = {
      companyId: f.companyId,
      scopeType: "company",
      scopeId: f.companyId,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };

    // Warm all three caches on the main root `db` handle at 0 cents.
    expect((await computeObservedSpends(db, [policy], now))[0]?.total).toBe(0);
    expect((await dashboard.summary(f.companyId)).costs.monthSpendCents).toBe(0);
    expect(
      (await records.hydrateAgentSpend([{ id: f.agentA, companyId: f.companyId, spentMonthlyCents: 0 }]))[0]?.spentMonthlyCents,
    ).toBe(0);

    const broadcasted: PeerCacheInvalidationEnvelope[] = [];
    const detach = attachCacheInvalidationPeerTransport({
      localBootId: "boot-accounting-1",
      broadcast: (envelope) => {
        broadcasted.push(envelope);
      },
    });

    try {
      // costService.createEvent writes through withOperationAccountingTransaction -> accountingDb(db).
      await costs.createEvent(f.companyId, {
        agentId: f.agentA,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 120,
        outputTokens: 60,
        costCents: 850,
        occurredAt: now,
      });
    } finally {
      detach();
    }

    expect(broadcasted.some((e) => e.scope === "cost_events" && e.companyId === f.companyId)).toBe(true);
    expect((await computeObservedSpends(db, [policy], now))[0]?.total).toBe(850);
    expect((await dashboard.summary(f.companyId)).costs.monthSpendCents).toBe(850);
    expect(
      (await records.hydrateAgentSpend([{ id: f.agentA, companyId: f.companyId, spentMonthlyCents: 0 }]))[0]?.spentMonthlyCents,
    ).toBe(850);
  });

  it("coalesces concurrent in-flight misses across budget ledger, dashboard monthly spend, and agent monthly spend", async () => {
    const f = await seedCompanyFixture("coalesce");
    const now = new Date();
    const monthStart = getUtcMonthStart(now);
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    await db.insert(costEvents).values({
      id: randomUUID(),
      companyId: f.companyId,
      agentId: f.agentA,
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 2500,
      occurredAt: now,
    });

    const policy: SpendPolicy = {
      companyId: f.companyId,
      scopeType: "company",
      scopeId: f.companyId,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };

    const ledgerWave = await measureWave(async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => computeObservedSpends(db, [policy], now)),
      );
      for (const obs of results) {
        expect(obs[0]?.total).toBe(2500);
      }
    });
    expect(countCostEventsStatements(ledgerWave.log)).toBe(1);
    expect(ledgerWave.waits).toBe(1);

    const companyMonthWave = await measureWave(async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () => readCachedCompanyMonthlySpend(db, f.companyId, monthStart, now)),
      );
      expect(results).toEqual(Array(8).fill(2500));
    });
    expect(countCostEventsStatements(companyMonthWave.log)).toBe(1);
    expect(companyMonthWave.statements).toBe(1);
    expect(companyMonthWave.waits).toBe(1);

    const agentMonthWave = await measureWave(async () => {
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          readCachedMonthlySpendByAgentIds(db, f.companyId, [f.agentA, f.agentB], {
            start: monthStart,
            end: monthEnd,
          }),
        ),
      );
      for (const map of results) {
        expect(map.get(f.agentA)).toBe(2500);
        expect(map.get(f.agentB)).toBe(0);
      }
    });
    expect(countCostEventsStatements(agentMonthWave.log)).toBe(1);
    expect(agentMonthWave.statements).toBe(1);
    expect(agentMonthWave.waits).toBe(1);
  });

  it("bypasses cache inside db.transaction so uncommitted writes are visible immediately and rollbacks do not pollute root cache", async () => {
    const f = await seedCompanyFixture("tx-bypass");
    const now = new Date();
    const monthStart = getUtcMonthStart(now);
    const monthEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

    await db.insert(costEvents).values({
      id: randomUUID(),
      companyId: f.companyId,
      agentId: f.agentA,
      provider: "openai",
      biller: "openai",
      model: "gpt-5",
      inputTokens: 100,
      outputTokens: 50,
      costCents: 1000,
      occurredAt: now,
    });

    const policy: SpendPolicy = {
      companyId: f.companyId,
      scopeType: "company",
      scopeId: f.companyId,
      windowKind: "calendar_month_utc",
      metric: "billed_cents",
    };

    // Warm root cache with 1000 cents.
    expect((await computeObservedSpends(db, [policy], now))[0]?.total).toBe(1000);
    expect(await readCachedCompanyMonthlySpend(db, f.companyId, monthStart, now)).toBe(1000);
    expect(
      (await readCachedMonthlySpendByAgentIds(db, f.companyId, [f.agentA], { start: monthStart, end: monthEnd })).get(f.agentA),
    ).toBe(1000);

    // Inside a transaction that inserts +750 and then rolls back:
    // 1. All reads inside tx MUST see 1750 immediately (never the cached 1000).
    // 2. After rollback, root db reads MUST see 1000 (not 1750).
    await expect(
      db.transaction(async (tx) => {
        await tx.insert(costEvents).values({
          id: randomUUID(),
          companyId: f.companyId,
          agentId: f.agentA,
          provider: "openai",
          biller: "openai",
          model: "gpt-5",
          inputTokens: 50,
          outputTokens: 25,
          costCents: 750,
          occurredAt: now,
        });

        const txObs = await computeObservedSpends(tx as unknown as Db, [policy], now);
        expect(txObs[0]?.total).toBe(1750);

        const txMonthSpend = await readCachedCompanyMonthlySpend(tx, f.companyId, monthStart, now);
        expect(txMonthSpend).toBe(1750);

        const txAgentSpend = await readCachedMonthlySpendByAgentIds(tx, f.companyId, [f.agentA], {
          start: monthStart,
          end: monthEnd,
        });
        expect(txAgentSpend.get(f.agentA)).toBe(1750);

        throw new Error("force_rollback");
      }),
    ).rejects.toThrow("force_rollback");

    expect((await computeObservedSpends(db, [policy], now))[0]?.total).toBe(1000);

    // Inside a transaction that commits +750:
    // After commit, root db MUST be invalidated and immediately observe 1750.
    await db.transaction(async (tx) => {
      await tx.insert(costEvents).values({
        id: randomUUID(),
        companyId: f.companyId,
        agentId: f.agentA,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 50,
        outputTokens: 25,
        costCents: 750,
        occurredAt: now,
      });
    });

    expect((await computeObservedSpends(db, [policy], now))[0]?.total).toBe(1750);
    expect(await readCachedCompanyMonthlySpend(db, f.companyId, monthStart, now)).toBe(1750);
    expect(
      (await readCachedMonthlySpendByAgentIds(db, f.companyId, [f.agentA], { start: monthStart, end: monthEnd })).get(f.agentA),
    ).toBe(1750);
  });

  it("subsumes redundant agent/project WHERE predicates when a company policy covers the same window", async () => {
    const f = await seedCompanyFixture("subsumption");
    const now = new Date();

    await db.insert(costEvents).values([
      {
        id: randomUUID(),
        companyId: f.companyId,
        agentId: f.agentA,
        projectId: f.projectId,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 50,
        costCents: 600,
        occurredAt: now,
      },
      {
        id: randomUUID(),
        companyId: f.companyId,
        agentId: f.agentB,
        projectId: null,
        provider: "openai",
        biller: "openai",
        model: "gpt-5",
        inputTokens: 100,
        outputTokens: 50,
        costCents: 400,
        occurredAt: now,
      },
    ]);

    const policies: SpendPolicy[] = [
      { companyId: f.companyId, scopeType: "company", scopeId: f.companyId, windowKind: "calendar_month_utc", metric: "billed_cents" },
      { companyId: f.companyId, scopeType: "agent", scopeId: f.agentA, windowKind: "calendar_month_utc", metric: "billed_cents" },
      { companyId: f.companyId, scopeType: "project", scopeId: f.projectId, windowKind: "calendar_month_utc", metric: "billed_cents" },
    ];

    const { queries } = await captureClientQueries(db, async () => {
      const obs = await computeObservedSpends(db, policies, now);
      expect(obs.map((o) => o.total)).toEqual([1000, 600, 600]);
    });

    const costQueries = queries.filter((q) => /\bcost_events\b/i.test(q.query));
    expect(costQueries).toHaveLength(1);
    // Extract the WHERE clause of the cost_events subquery — it should NOT contain
    // redundant `or` branches for agent_id / project_id since the company predicate covers them.
    const whereMatch = costQueries[0]!.query.match(/from "cost_events" where ([^)]+)/i);
    expect(whereMatch).toBeTruthy();
    expect(whereMatch![1]).not.toMatch(/\bor\b/i);
  });
});
