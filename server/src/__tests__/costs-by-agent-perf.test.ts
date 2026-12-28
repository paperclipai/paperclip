import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  agentWakeupRequests,
  issues,
  companies,
  costEvents,
  createDb,
  heartbeatRuns,
} from "@paperclipai/db";
import { runEfficiencyReport } from "../services/run-efficiency.js";
import { costService } from "../services/costs.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlanTree,
  flattenRawPlan,
} from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("costService.byAgent parity and aggregation plan", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-by-agent-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(issues);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (db) await db.$client.end();
    await tempDb?.cleanup();
  });

  it("groups visible receipts once per run and isolates repeated wakes by task, reason and time", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID();
    const other = randomUUID(), otherAgent = randomUUID();
    await db.insert(companies).values([{ id: companyId, name: "Main", issuePrefix: "MAIN" },
      { id: other, name: "Elsewhere", issuePrefix: "OTHER" }]);
    await db.insert(agents).values([{ companyId, id: agentId, name: "Builder", adapterType: "process" },
      { companyId: other, id: otherAgent, name: "Other", adapterType: "process" }]);
    await db.insert(issues).values({ companyId, id: issueId, title: "Private work" });
    const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 0, minute));
    const base = { companyId, agentId, issueId, scopeKind: "issue" as const, status: "succeeded" };
    const [wake, comment, retryWake] = await db.insert(agentWakeupRequests).values([
      { companyId, agentId, source: "automation", reason: "issue_assigned" },
      { companyId, agentId, source: "automation", reason: "issue_commented" },
      { companyId, agentId, source: "on_demand", reason: "task_retry" },
    ]).returning();
    const [first] = await db.insert(heartbeatRuns).values({ ...base, createdAt: at(0),
      invocationSource: "automation", wakeupRequestId: wake.id, sessionIdAfter: "private-session" }).returning();
    const runs = await db.insert(heartbeatRuns).values([
      { ...base, createdAt: at(5), invocationSource: "assignment", sessionIdBefore: "private-session" },
      { ...base, createdAt: at(11), invocationSource: "assignment" },
      { ...base, createdAt: at(12), retryOfRunId: first.id },
      { ...base, createdAt: at(72), wakeupRequestId: retryWake.id },
      { ...base, createdAt: at(133), retryOfRunId: first.id },
      { ...base, createdAt: at(73), invocationSource: "automation", wakeupRequestId: comment.id },
      ...Array.from({ length: 7 }, (_, i) => ({ companyId, agentId, createdAt: at(i), invocationSource: "timer" })),
      { companyId: other, agentId: otherAgent, invocationSource: "timer" },
    ]).returning();
    const event = { companyId, agentId, occurredAt: at(1), provider: "openai", model: "gpt-5",
      inputTokens: 100, cachedInputTokens: 20, outputTokens: 5, costCents: 10, billingType: "metered_api" };
    await db.insert(costEvents).values([
      ...[first, ...runs].map(run => ({ ...event, companyId: run.companyId, agentId: run.agentId, heartbeatRunId: run.id })),
      { ...event, heartbeatRunId: runs[0].id, receiptHash: "new", billingType: "subscription_included",
        costStatus: "unpriced", costCents: 0 },
      { ...event, heartbeatRunId: runs[0].id, occurredAt: at(2), costCents: 500 },
      { ...event, heartbeatRunId: runs[3].id, costStatus: "unpriced", costCents: 0 },
      { ...event, heartbeatRunId: null },
    ]);
    const range = { from: at(1), to: at(1) };
    const { result, queries } = await captureClientQueries(db, () =>
      runEfficiencyReport(db, companyId, sql<boolean>`true`, range));
    expect(queries).toHaveLength(1);
    expect(result).toHaveLength(4);
    expect(result.find(row => row.reason === "comment")).toMatchObject({ runCount: 1, repeatedRuns: 0, costCents: 10 });
    expect(result.find(row => row.reason === "assignment")).toMatchObject({
      runCount: 3, repeatedRuns: 1, costCents: 30, repeatedMeteredCents: 10, unpricedEventCount: 0,
      priorSessionRuns: 1, sessionKnownRuns: 2, inputTokens: 340, cachedInputTokens: 80, outputTokens: 20,
    });
    const retry = result.find(row => row.reason === "retry");
    expect(retry).toMatchObject({ runCount: 3, repeatedRuns: 1, repeatedMeteredCents: 10, unpricedEventCount: 1 });
    expect(retry?.runs[0]).toMatchObject({ runId: runs[3].id, repeated: true, tokens: 210, agentName: "Builder" });
    expect(JSON.stringify(result)).not.toContain("private-session");
    const hidden = await runEfficiencyReport(db, companyId, sql<boolean>`false`, range);
    expect(hidden).toMatchObject([{ reason: "timer", runCount: 7, repeatedRuns: 0, costCents: 70 }]);
    expect(hidden[0].runs).toHaveLength(5);
    expect(await runEfficiencyReport(db, companyId, sql<boolean>`true`, { to: at(0) })).toEqual([]);
  });

  it("preserves exact parity across null runs, mixed billing types, zero-cent events, windows, and agent statuses", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const activeAgentId = randomUUID();
    const nullOnlyAgentId = randomUUID();
    const terminatedAgentId = randomUUID();
    const otherAgentId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Primary Co", issuePrefix: "PRM", budgetMonthlyCents: 100000 },
      { id: otherCompanyId, name: "Foreign Co", issuePrefix: "FRN", budgetMonthlyCents: 100000 },
    ]);

    await db.insert(agents).values([
      { id: activeAgentId, companyId, name: "Active Agent", role: "engineer", adapterType: "process", status: "active" },
      { id: nullOnlyAgentId, companyId, name: "Null Run Agent", role: "engineer", adapterType: "process", status: "active" },
      { id: terminatedAgentId, companyId, name: "Terminated Agent", role: "engineer", adapterType: "process", status: "terminated" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Foreign Agent", role: "engineer", adapterType: "process", status: "active" },
    ]);

    const mixedRunId = randomUUID();
    const apiMultiEventRunId = randomUUID();
    const subOnlyRunId = randomUUID();
    const unknownOnlyRunId = randomUUID();
    const terminatedRunId = randomUUID();
    const foreignRunId = randomUUID();

    await db.insert(heartbeatRuns).values([
      { id: mixedRunId, companyId, agentId: activeAgentId, status: "succeeded" },
      { id: apiMultiEventRunId, companyId, agentId: activeAgentId, status: "succeeded" },
      { id: subOnlyRunId, companyId, agentId: activeAgentId, status: "succeeded" },
      { id: unknownOnlyRunId, companyId, agentId: activeAgentId, status: "succeeded" },
      { id: terminatedRunId, companyId, agentId: terminatedAgentId, status: "succeeded" },
      { id: foreignRunId, companyId: otherCompanyId, agentId: otherAgentId, status: "succeeded" },
    ]);

    const inWindow = new Date("2026-06-15T12:00:00.000Z");
    const outOfWindow = new Date("2026-05-01T12:00:00.000Z");

    await db.insert(costEvents).values([
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: mixedRunId,
        receiptHash: "rcpt-1",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 30,
        costCents: 15,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: mixedRunId,
        receiptHash: "rcpt-2",
        provider: "openai",
        biller: "openai",
        billingType: "subscription_included",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 200,
        cachedInputTokens: 40,
        outputTokens: 50,
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: mixedRunId,
        receiptHash: "rcpt-3",
        provider: "openai",
        biller: "openai",
        billingType: "subscription_overage",
        costStatus: "estimated",
        model: "gpt-5",
        inputTokens: 80,
        cachedInputTokens: 10,
        outputTokens: 20,
        costCents: 7,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: apiMultiEventRunId,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 150,
        cachedInputTokens: 50,
        outputTokens: 10,
        costCents: 10,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: apiMultiEventRunId,
        receiptHash: "rcpt-4",
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "claude-sonnet",
        inputTokens: 60,
        cachedInputTokens: 0,
        outputTokens: 15,
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: subOnlyRunId,
        receiptHash: "rcpt-5",
        provider: "anthropic",
        biller: "anthropic",
        billingType: "subscription_included",
        costStatus: "reported",
        model: "claude-sonnet",
        inputTokens: 90,
        cachedInputTokens: 15,
        outputTokens: 25,
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: unknownOnlyRunId,
        receiptHash: "rcpt-6",
        provider: "openai",
        biller: "unknown",
        billingType: "unknown",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 40,
        cachedInputTokens: 5,
        outputTokens: 5,
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: null,
        receiptHash: "rcpt-7",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 50,
        cachedInputTokens: 5,
        outputTokens: 10,
        costCents: 5,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: activeAgentId,
        heartbeatRunId: apiMultiEventRunId,
        receiptHash: "rcpt-old",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 999,
        cachedInputTokens: 99,
        outputTokens: 99,
        costCents: 500,
        occurredAt: outOfWindow,
      },
      {
        companyId,
        agentId: nullOnlyAgentId,
        heartbeatRunId: null,
        receiptHash: "rcpt-null-1",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "gpt-5",
        inputTokens: 70,
        cachedInputTokens: 10,
        outputTokens: 20,
        costCents: 12,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: nullOnlyAgentId,
        heartbeatRunId: null,
        receiptHash: "rcpt-null-2",
        provider: "openai",
        biller: "openai",
        billingType: "subscription_included",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 30,
        cachedInputTokens: 5,
        outputTokens: 10,
        costCents: 0,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: terminatedAgentId,
        heartbeatRunId: terminatedRunId,
        receiptHash: "rcpt-term",
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "reported",
        model: "claude-sonnet",
        inputTokens: 25,
        cachedInputTokens: 0,
        outputTokens: 10,
        costCents: 4,
        occurredAt: inWindow,
      },
      {
        companyId,
        agentId: null,
        usageKind: "decision",
        heartbeatRunId: null,
        receiptHash: "rcpt-svc",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 20,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 2,
        occurredAt: inWindow,
      },
      {
        companyId: otherCompanyId,
        agentId: otherAgentId,
        heartbeatRunId: foreignRunId,
        receiptHash: "rcpt-foreign",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 500,
        cachedInputTokens: 0,
        outputTokens: 100,
        costCents: 999,
        occurredAt: inWindow,
      },
    ]);

    const rows = await costService(db).byAgent(companyId, {
      from: new Date("2026-06-01T00:00:00.000Z"),
      to: new Date("2026-06-30T23:59:59.999Z"),
    });

    expect(rows).toHaveLength(4);
    expect(rows.map((r) => r.agentId)).toEqual([
      activeAgentId,
      nullOnlyAgentId,
      terminatedAgentId,
      null,
    ]);

    expect(rows[0]).toMatchObject({
      agentId: activeAgentId,
      agentName: "Active Agent",
      agentStatus: "active",
      eventCount: 8,
      estimatedEventCount: 1,
      unpricedEventCount: 2,
      costCents: 37,
      costCentsExact: "37.0000000",
      inputTokens: 720,
      cachedInputTokens: 145,
      outputTokens: 165,
      apiRunCount: 2,
      subscriptionRunCount: 2,
      subscriptionCachedInputTokens: 65,
      subscriptionInputTokens: 370,
      subscriptionOutputTokens: 95,
    });

    expect(rows[1]).toMatchObject({
      agentId: nullOnlyAgentId,
      agentName: "Null Run Agent",
      agentStatus: "active",
      eventCount: 2,
      estimatedEventCount: 1,
      unpricedEventCount: 0,
      costCents: 12,
      costCentsExact: "12.0000000",
      inputTokens: 100,
      cachedInputTokens: 15,
      outputTokens: 30,
      apiRunCount: 0,
      subscriptionRunCount: 0,
      subscriptionCachedInputTokens: 5,
      subscriptionInputTokens: 30,
      subscriptionOutputTokens: 10,
    });

    expect(rows[2]).toMatchObject({
      agentId: terminatedAgentId,
      agentName: "Terminated Agent",
      agentStatus: "terminated",
      eventCount: 1,
      estimatedEventCount: 0,
      unpricedEventCount: 0,
      costCents: 4,
      costCentsExact: "4.0000000",
      inputTokens: 25,
      cachedInputTokens: 0,
      outputTokens: 10,
      apiRunCount: 1,
      subscriptionRunCount: 0,
      subscriptionCachedInputTokens: 0,
      subscriptionInputTokens: 0,
      subscriptionOutputTokens: 0,
    });

    expect(rows[3]).toMatchObject({
      agentId: null,
      agentName: null,
      agentStatus: null,
      agentAppearance: null,
      avatarUrl: undefined,
      eventCount: 1,
      estimatedEventCount: 0,
      unpricedEventCount: 0,
      costCents: 2,
      costCentsExact: "2.0000000",
      inputTokens: 20,
      cachedInputTokens: 0,
      outputTokens: 5,
      apiRunCount: 0,
      subscriptionRunCount: 0,
    });
  });

  it("avoids HashAggregate disk spills and wide per-run accumulators on high-run workloads", async () => {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Scale Co",
      issuePrefix: "SCL",
      budgetMonthlyCents: 500000,
    });

    const agentIds = Array.from({ length: 30 }, () => randomUUID());
    await db.insert(agents).values(
      agentIds.map((id, i) => ({
        id,
        companyId,
        name: `Scale Agent ${i + 1}`,
        role: "engineer",
        adapterType: "process",
        status: "active",
      })),
    );

    await db.execute(sql`
      WITH agent_list AS (
        SELECT id, row_number() OVER () - 1 AS idx
        FROM agents
        WHERE company_id = ${companyId}
      )
      INSERT INTO heartbeat_runs (id, company_id, agent_id, status, created_at, finished_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        a.id,
        'succeeded',
        now() - ((g % 30) || ' days')::interval,
        now() - ((g % 30) || ' days')::interval + interval '1 minute'
      FROM generate_series(1, 5000) AS g
      JOIN agent_list a ON a.idx = (g % 30)
    `);

    await db.execute(sql`
      WITH run_list AS (
        SELECT id, agent_id, row_number() OVER () - 1 AS ridx
        FROM heartbeat_runs
        WHERE company_id = ${companyId}
      )
      INSERT INTO cost_events (
        id, company_id, agent_id, heartbeat_run_id,
        provider, biller, billing_type, cost_status, model,
        input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        r.agent_id,
        r.id,
        CASE WHEN g % 3 = 0 THEN 'openai' ELSE 'anthropic' END,
        CASE WHEN g % 3 = 0 THEN 'openai' ELSE 'anthropic' END,
        CASE
          WHEN g % 5 = 0 THEN 'subscription_included'
          WHEN g % 7 = 0 THEN 'subscription_overage'
          ELSE 'metered_api'
        END,
        CASE WHEN g % 11 = 0 THEN 'estimated' ELSE 'reported' END,
        'gpt-5',
        1000,
        200,
        300,
        ((g % 50) + 1)::numeric(24, 7),
        now() - ((g % 25) || ' days')::interval
      FROM generate_series(1, 10000) AS g
      JOIN run_list r ON r.ridx = (g % 5000)
    `);

    await db.execute(sql`ANALYZE cost_events`);
    await db.execute(sql`ANALYZE agents`);

    const range = {
      from: new Date(Date.now() - 29 * 24 * 60 * 60 * 1000),
      to: new Date(Date.now() + 24 * 60 * 60 * 1000),
    };

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let rawPlan: Record<string, unknown>;
    try {
      const { result, queries } = await captureClientQueries(planDb, () =>
        costService(planDb).byAgent(companyId, range),
      );

      const efficiency = await runEfficiencyReport(planDb, companyId, sql<boolean>`true`, range);
      expect(efficiency).toMatchObject([{ runCount: 5000, outputTokens: 3000000, repeatedRuns: 0 }]);
      expect(efficiency[0].runs).toHaveLength(5);
      expect(result).toHaveLength(30);
      expect(queries).toHaveLength(1);

      await planDb.$client.unsafe("SET work_mem = '2MB'");
      try {
        rawPlan = await explainGenericPlanTree(planDb, queries[0]!);
      } finally {
        await planDb.$client.unsafe("RESET work_mem").catch(() => {});
      }
    } finally {
      await planDb.$client.end();
    }
    const nodes = flattenRawPlan(rawPlan);

    const aggNodes = nodes.filter(
      (n) => n["Node Type"] === "Aggregate" && n["Strategy"] === "Hashed",
    );
    expect(aggNodes.length).toBeGreaterThanOrEqual(3);

    for (const node of aggNodes) {
      expect(Number(node["Hash Batches"] ?? 1)).toBe(1);
      expect(Number(node["Temp Written Blocks"] ?? 0)).toBe(0);
    }

    const perRunAgg = aggNodes.find(
      (n) =>
        Array.isArray(n["Group Key"]) &&
        (n["Group Key"] as string[]).some((k) => k.includes("heartbeat_run_id")),
    );
    expect(perRunAgg).toBeDefined();
    expect(Number(perRunAgg!["Plan Width"] ?? 999)).toBeLessThan(64);
  }, 60_000);
});
