import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { activityLog, agents, companies, costEvents, createDb, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { apiEquivalentByAgent } from "../services/api-equivalent-costs.ts";
import { costService } from "../services/costs.ts";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
const MTOK = 1_000_000;

describeEmbeddedPostgres("API-equivalent cost", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-api-equivalent-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Cost Agent", role: "engineer", status: "active",
      adapterType: "claude_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    return { companyId, agentId };
  }

  async function run(companyId: string, agentId: string, usageJson: Record<string, unknown> | null) {
    const id = randomUUID();
    await db.insert(heartbeatRuns).values({ id, companyId, agentId, invocationSource: "assignment", status: "succeeded", usageJson });
    return id;
  }

  function event(companyId: string, agentId: string, values: Partial<typeof costEvents.$inferInsert> = {}) {
    return { companyId, agentId, provider: "anthropic", biller: "anthropic", billingType: "subscription_included",
      model: "claude-opus-5-5", inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, costCents: 0,
      occurredAt: new Date(),
      ...(values.heartbeatRunId ? { idempotencyKey: `heartbeat:${values.heartbeatRunId}:final` } : {}),
      ...values } as typeof costEvents.$inferInsert;
  }

  it("uses the API price the provider reported for a subscription run", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 1.48 });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId, inputTokens: MTOK, outputTokens: MTOK }));
    const value = (await apiEquivalentByAgent(db, companyId)).get(agentId);
    expect(value).toMatchObject({ cents: 148, reportedCents: 148, listPriceCents: 0 });
  });

  it("prices subscription usage without a reported price from the list-price table", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: null });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId, inputTokens: MTOK, outputTokens: MTOK }));
    const value = (await apiEquivalentByAgent(db, companyId)).get(agentId);
    expect(value).toMatchObject({ cents: 2400, listPriceCents: 2400, reportedCents: 0 });
  });

  it("adds metered ledger cost to subscription API-equivalent", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: "1.00" });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId }),
      event(companyId, agentId, { billingType: "metered_api", costCents: 50 }),
    ]);
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)?.cents).toBeCloseTo(150, 6);
  });

  it("does not count a split run's reported price once per event", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 3 });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId, idempotencyKey: `heartbeat:${heartbeatRunId}:model:0`, inputTokens: MTOK }),
      event(companyId, agentId, { heartbeatRunId, idempotencyKey: `heartbeat:${heartbeatRunId}:model:1`, model: "claude-haiku-5-5", outputTokens: MTOK }),
    ]);
    const value = (await apiEquivalentByAgent(db, companyId)).get(agentId);
    expect(value?.reportedCents).toBe(0);
    expect(value?.cents).toBeCloseTo(400 + 50, 6);
  });

  it("prefers the cache-adjusted reported price", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 1, costUsdExact: null, cacheAdjustedCostUsd: 10 });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId, idempotencyKey: `heartbeat:${heartbeatRunId}:final` }));
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)?.reportedCents).toBe(1000);
  });

  it("uses each model's reported price for a run split per model", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 3, usageByModel: [
      { model: "claude-opus-5-5", costUsd: 2.5, usage: {} }, { model: "claude-haiku-4-5-20251001", costUsd: 0.5, usage: {} }] });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId, idempotencyKey: `heartbeat:${heartbeatRunId}:model:0`, inputTokens: MTOK }),
      event(companyId, agentId, { heartbeatRunId, idempotencyKey: `heartbeat:${heartbeatRunId}:model:1`, model: "claude-haiku-4-5-20251001", outputTokens: MTOK }),
    ]);
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)).toMatchObject({ reportedCents: 300, listPriceCents: 0 });
  });

  it("prices a reported zero from the table instead of showing $0", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 0 });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId, outputTokens: MTOK }));
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)).toMatchObject({ reportedCents: 0, listPriceCents: 2000 });
  });

  it("accepts every decimal format the receipt contract stores", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsdExact: "+1.5e0" });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId, outputTokens: MTOK }));
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)?.reportedCents).toBe(150);
  });

  it("keeps the final receipt's reported price regardless of other events on the run", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 2 });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId }),
      event(companyId, agentId, { heartbeatRunId, idempotencyKey: "external-receipt", outputTokens: MTOK }),
    ]);
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)).toMatchObject({ reportedCents: 200, listPriceCents: 2000 });
  });

  it("prices late subscription usage, which the run's reported total never includes", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 4 });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId, inputTokens: MTOK }),
      event(companyId, agentId, { heartbeatRunId, idempotencyKey: `heartbeat:${heartbeatRunId}:late:receipt-1`, outputTokens: MTOK }),
    ]);
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)).toMatchObject({ cents: 2400, reportedCents: 400, listPriceCents: 2000 });
  });

  it("falls back to the next price field when one is out of range", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { cacheAdjustedCostUsd: "1e999999", costUsd: 1.25 });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId }));
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)?.reportedCents).toBe(125);
  });

  it("counts a run without captured usage as unpriced instead of free", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { accountingClosureTimedOut: true });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId }));
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId)).toMatchObject({ cents: 0, unpricedEvents: 1 });
  });

  it("reports tokens on unknown models as unpriced instead of zero cost", async () => {
    const { companyId, agentId } = await seed();
    await db.insert(costEvents).values(event(companyId, agentId, { model: "mystery-model", inputTokens: 600, outputTokens: 400 }));
    expect((await apiEquivalentByAgent(db, companyId)).get(agentId))
      .toMatchObject({ cents: 0, unpricedTokens: 1000, unpricedModels: ["mystery-model"] });
  });

  it("adds the figure to byAgent rows and the summary total", async () => {
    const { companyId, agentId } = await seed();
    const heartbeatRunId = await run(companyId, agentId, { costUsd: 2.5 });
    await db.insert(costEvents).values(event(companyId, agentId, { heartbeatRunId }));
    const costs = costService(db);
    const [row] = await costs.byAgent(companyId);
    expect(row.apiEquivalent?.cents).toBe(250);
    expect(row.costCents).toBe(0);
    const summary = await costs.summary(companyId);
    expect(summary.apiEquivalent?.cents).toBe(250);
    expect(summary.spendCents).toBe(0);
  });

  it("adds the figure to byProject rows, including runs linked to a project only through their task", async () => {
    const { companyId, agentId } = await seed();
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Fork" });
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Task", status: "todo", priority: "medium",
      issueNumber: 1, identifier: "T-1" });
    const direct = await run(companyId, agentId, { costUsd: 1 });
    const linked = await run(companyId, agentId, { costUsd: 2 });
    await db.insert(activityLog).values({ companyId, actorType: "agent", actorId: agentId, action: "issue.updated",
      entityType: "issue", entityId: issueId, runId: linked, details: {} });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId: direct, projectId }),
      event(companyId, agentId, { heartbeatRunId: linked }),
      event(companyId, agentId, { outputTokens: MTOK }),
    ]);
    const rows = await costService(db).byProject(companyId);
    expect(rows.find(row => row.projectId === projectId)?.apiEquivalent).toMatchObject({ cents: 300, reportedCents: 300 });
    expect(rows.find(row => row.projectId === null)?.apiEquivalent).toMatchObject({ cents: 2000, listPriceCents: 2000 });
  });

  it("covers the same default month as the spend it stands next to", async () => {
    const { companyId, agentId } = await seed();
    const projectId = randomUUID();
    await db.insert(projects).values({ id: projectId, companyId, name: "Fork" });
    await db.insert(costEvents).values([
      event(companyId, agentId, { projectId, outputTokens: MTOK }),
      event(companyId, agentId, { projectId, outputTokens: MTOK, occurredAt: new Date(Date.now() - 62 * 24 * 60 * 60 * 1000) }),
    ]);
    const costs = costService(db);
    expect((await costs.summary(companyId)).apiEquivalent?.cents).toBe(2000);
    expect((await costs.byProject(companyId))[0]?.apiEquivalent?.cents).toBe(2000);
    expect((await costs.summary(companyId, { allTime: true })).apiEquivalent?.cents).toBe(4000);
    expect((await costs.byProject(companyId, { allTime: true }))[0]?.apiEquivalent?.cents).toBe(4000);
  });

  it("reads each report's rows and API-equivalent figure in one snapshot", async () => {
    const { companyId, agentId } = await seed();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Task", status: "todo", priority: "medium",
      issueNumber: 1, identifier: "T-1" });
    // Reads made on the outer handle, outside withAccountingReadSnapshot, fail.
    const outsideSnapshot = () => { throw new Error("read outside the accounting snapshot"); };
    const snapshotOnly = new Proxy(db, { get: (target, key, receiver) =>
      ["select", "execute"].includes(key as string) ? outsideSnapshot : Reflect.get(target, key, receiver) });
    const costs = costService(snapshotOnly);
    await expect(costs.byAgent(companyId)).resolves.toBeDefined();
    await expect(costs.byProject(companyId)).resolves.toBeDefined();
    await expect(costs.issueTreeSummary(companyId, issueId)).resolves.toBeDefined();
  });

  it.each(["summary", "byAgent", "byProject"] as const)("reads the spend and the figure of %s together", async (report) => {
    const { companyId, agentId } = await seed();
    await db.insert(costEvents).values(event(companyId, agentId, { outputTokens: MTOK }));
    const meteredDb = createDb(tempDb!.connectionString);
    const meter = meterDatabaseStatements(meteredDb, tempDb!.connectionString);
    try {
      meter.startLog();
      await costService(meteredDb)[report](companyId);
      const reads = meter.stopLog().filter((statement) => statement.inTransaction && statement.sql.includes("cost_events"));
      expect(reads).toHaveLength(2);
      expect(new Set(reads.map((read) => read.waitIndex)).size).toBe(1);
    } finally {
      meter.uninstall();
      await meteredDb.$client.end();
    }
  });

  it("adds the figure to a task's cost summary, including its sub-tasks", async () => {
    const { companyId, agentId } = await seed();
    const parentId = randomUUID();
    const childId = randomUUID();
    const otherId = randomUUID();
    await db.insert(issues).values([
      { id: parentId, companyId, title: "Parent", status: "todo", priority: "medium", issueNumber: 1, identifier: "T-1" },
      { id: childId, companyId, parentId, title: "Child", status: "todo", priority: "medium", issueNumber: 2, identifier: "T-2" },
      { id: otherId, companyId, title: "Other", status: "todo", priority: "medium", issueNumber: 3, identifier: "T-3" },
    ]);
    const parentRun = await run(companyId, agentId, { costUsd: 1 });
    await db.insert(costEvents).values([
      event(companyId, agentId, { heartbeatRunId: parentRun, issueId: parentId }),
      event(companyId, agentId, { issueId: childId, outputTokens: MTOK }),
      event(companyId, agentId, { issueId: otherId, outputTokens: MTOK }),
    ]);
    const costs = costService(db);
    expect((await costs.issueTreeSummary(companyId, parentId)).apiEquivalent).toMatchObject({ cents: 2100, reportedCents: 100, listPriceCents: 2000 });
    expect((await costs.issueTreeSummary(companyId, parentId, { excludeRoot: true })).apiEquivalent).toMatchObject({ cents: 2000 });
  });
});
