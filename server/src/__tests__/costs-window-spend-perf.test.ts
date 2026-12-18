import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, costEvents, createDb } from "@paperclipai/db";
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

describeEmbeddedPostgres("costService.windowSpend single-scan aggregation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-window-spend-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (db) await db.$client.end();
    await tempDb?.cleanup();
  });

  it("preserves exact parity across 5h/24h/7d windows, biller mixing, zero-cent rows, and legacy tokens", async () => {
    const companyId = randomUUID();
    const otherCompanyId = randomUUID();
    const agentId = randomUUID();
    const otherAgentId = randomUUID();

    await db.insert(companies).values([
      { id: companyId, name: "Window Co", issuePrefix: "WND", budgetMonthlyCents: 100000 },
      { id: otherCompanyId, name: "Foreign Co", issuePrefix: "FRN", budgetMonthlyCents: 100000 },
    ]);

    await db.insert(agents).values([
      { id: agentId, companyId, name: "Agent A", role: "engineer", adapterType: "process", status: "active" },
      { id: otherAgentId, companyId: otherCompanyId, name: "Agent B", role: "engineer", adapterType: "process", status: "active" },
    ]);

    const nowMs = Date.now();
    const hoursAgo = (h: number) => new Date(nowMs - h * 60 * 60 * 1000);
    const ev = (
      overrides: Partial<typeof costEvents.$inferInsert> & {
        provider: string;
        biller: string;
        model: string;
        costCents: number;
        occurredAt: Date;
      },
    ): typeof costEvents.$inferInsert => ({
      companyId,
      agentId,
      billingType: "metered_api",
      costStatus: "reported",
      inputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      ...overrides,
    });

    await db.insert(costEvents).values([
      ev({ receiptHash: null, provider: "openai", biller: "openai", model: "gpt-5", inputTokens: 150, cachedInputTokens: 50, outputTokens: 20, costCents: 10, occurredAt: hoursAgo(1) }),
      ev({ receiptHash: "rcpt-openai-10h", provider: "openai", biller: "openrouter", model: "gpt-5", inputTokens: 200, cachedInputTokens: 30, outputTokens: 40, costCents: 25, occurredAt: hoursAgo(10) }),
      ev({ receiptHash: "rcpt-anthropic-2h", provider: "anthropic", biller: "anthropic", billingType: "subscription_included", model: "claude-sonnet", inputTokens: 80, cachedInputTokens: 10, outputTokens: 15, costCents: 0, occurredAt: hoursAgo(2) }),
      ev({ receiptHash: "rcpt-anthropic-3d", provider: "anthropic", biller: "anthropic", model: "claude-sonnet", inputTokens: 300, cachedInputTokens: 20, outputTokens: 60, costCents: 50, occurredAt: hoursAgo(72) }),
      ev({ receiptHash: "rcpt-google-4d", provider: "google", biller: "google", model: "gemini-2.5-pro", inputTokens: 400, cachedInputTokens: 0, outputTokens: 100, costCents: 40, occurredAt: hoursAgo(96) }),
      ev({ receiptHash: "rcpt-old-10d", provider: "openai", biller: "openai", model: "gpt-5", inputTokens: 999, cachedInputTokens: 99, outputTokens: 99, costCents: 999, occurredAt: hoursAgo(240) }),
      ev({ receiptHash: "rcpt-future", provider: "google", biller: "google", model: "gemini-2.5-pro", inputTokens: 500, cachedInputTokens: 0, outputTokens: 50, costCents: 500, occurredAt: hoursAgo(-24) }),
      ev({ companyId: otherCompanyId, agentId: otherAgentId, receiptHash: "rcpt-foreign", provider: "openai", biller: "openai", model: "gpt-5", inputTokens: 500, cachedInputTokens: 0, outputTokens: 50, costCents: 777, occurredAt: hoursAgo(1) }),
    ]);

    const rows = await costService(db).windowSpend(companyId);

    expect(rows).toEqual([
      { provider: "openai", biller: "openai", window: "5h", windowHours: 5, costCents: 10, costCentsExact: "10.0000000", inputTokens: 100, cachedInputTokens: 50, outputTokens: 20 },
      { provider: "anthropic", biller: "anthropic", window: "5h", windowHours: 5, costCents: 0, costCentsExact: "0.0000000", inputTokens: 80, cachedInputTokens: 10, outputTokens: 15 },
      { provider: "openai", biller: "mixed", window: "24h", windowHours: 24, costCents: 35, costCentsExact: "35.0000000", inputTokens: 300, cachedInputTokens: 80, outputTokens: 60 },
      { provider: "anthropic", biller: "anthropic", window: "24h", windowHours: 24, costCents: 0, costCentsExact: "0.0000000", inputTokens: 80, cachedInputTokens: 10, outputTokens: 15 },
      { provider: "anthropic", biller: "anthropic", window: "7d", windowHours: 168, costCents: 50, costCentsExact: "50.0000000", inputTokens: 380, cachedInputTokens: 30, outputTokens: 75 },
      { provider: "google", biller: "google", window: "7d", windowHours: 168, costCents: 40, costCentsExact: "40.0000000", inputTokens: 400, cachedInputTokens: 0, outputTokens: 100 },
      { provider: "openai", biller: "mixed", window: "7d", windowHours: 168, costCents: 35, costCentsExact: "35.0000000", inputTokens: 300, cachedInputTokens: 80, outputTokens: 60 },
    ]);
  });

  it("executes a single query with one cost_events scan and no count(distinct)", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Plan Co",
      issuePrefix: "PLN",
      budgetMonthlyCents: 500000,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plan Agent",
      role: "engineer",
      adapterType: "process",
      status: "active",
    });

    await db.execute(sql`
      INSERT INTO cost_events (
        id, company_id, agent_id, provider, biller, billing_type, cost_status,
        model, input_tokens, cached_input_tokens, output_tokens, cost_cents, occurred_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${agentId}::uuid,
        CASE WHEN g % 3 = 0 THEN 'openai' WHEN g % 3 = 1 THEN 'anthropic' ELSE 'google' END,
        CASE WHEN g % 4 = 0 THEN 'openrouter' ELSE 'direct' END,
        'metered_api',
        'reported',
        'gpt-5',
        100,
        20,
        30,
        ((g % 25) + 1)::numeric(24, 7),
        now() - ((g % 200) || ' hours')::interval
      FROM generate_series(1, 2000) AS g
    `);
    await db.execute(sql`ANALYZE cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    let rawPlan: Record<string, unknown>;
    try {
      const { result, queries } = await captureClientQueries(planDb, () =>
        costService(planDb).windowSpend(companyId),
      );
      expect(result.length).toBeGreaterThan(0);
      expect(queries).toHaveLength(1);
      expect(queries[0]!.query.toLowerCase()).not.toContain("count(distinct");
      rawPlan = await explainGenericPlanTree(planDb, queries[0]!);
    } finally {
      await planDb.$client.end();
    }

    const nodes = flattenRawPlan(rawPlan);
    expect(nodes.filter((n) => n["Relation Name"] === "cost_events")).toHaveLength(1);
    expect(nodes.some((n) => n["Node Type"] === "Aggregate")).toBe(true);
    for (const node of nodes) {
      expect(Number(node["Temp Written Blocks"] ?? 0)).toBe(0);
    }
  }, 60_000);
});
