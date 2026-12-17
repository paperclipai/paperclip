import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  assets,
  companies,
  companyLogos,
  costEvents,
  createDb,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { companyService } from "../services/companies.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

interface ExplainPlanNode {
  "Node Type"?: string;
  "Relation Name"?: string;
  "Index Name"?: string;
  Plans?: ExplainPlanNode[];
}

function collectPlanNodes(root: ExplainPlanNode): ExplainPlanNode[] {
  const nodes: ExplainPlanNode[] = [root];
  for (const child of root.Plans ?? []) {
    nodes.push(...collectPlanNodes(child));
  }
  return nodes;
}

describeEmbeddedPostgres("companyService single-query UTC-month spend hydration", () => {
  let db!: ReturnType<typeof createDb>;
  let meter!: ReturnType<typeof meterDatabaseStatements>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-companies-spend-single-query-");
    db = createDb(tempDb.connectionString);
    meter = meterDatabaseStatements(db, tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(companyLogos);
    await db.delete(assets);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("hydrates current-UTC-month spend in 1 DB query for list() and getById() with exact boundary and type parity", async () => {
    const { start: monthStart, end: monthEnd } = currentUtcMonthWindow();
    const beforeMonthStart = new Date(monthStart.getTime() - 1);
    const atMonthStart = new Date(monthStart.getTime());
    const midMonth = new Date(monthStart.getTime() + 12 * 60 * 60 * 1000);
    const beforeMonthEnd = new Date(monthEnd.getTime() - 1);
    const atMonthEnd = new Date(monthEnd.getTime());

    const zeroCoId = randomUUID();
    const activeCoId = randomUUID();
    const otherCoId = randomUUID();
    const missingCoId = randomUUID();
    const activeAgentId = randomUUID();
    const otherAgentId = randomUUID();
    const logoAssetId = randomUUID();

    await db.insert(companies).values([
      {
        id: zeroCoId,
        name: "Zero Spend Co",
        issuePrefix: "ZSC",
        // Stale cached column must never leak into hydrated spentMonthlyCents.
        spentMonthlyCents: 99999,
      },
      {
        id: activeCoId,
        name: "Active Spend Co",
        issuePrefix: "ASC",
        spentMonthlyCents: 12345,
      },
      {
        id: otherCoId,
        name: "Other Spend Co",
        issuePrefix: "OSC",
        spentMonthlyCents: 54321,
      },
    ]);

    await db.insert(agents).values([
      { id: activeAgentId, companyId: activeCoId, name: "Active Agent", role: "engineer" },
      { id: otherAgentId, companyId: otherCoId, name: "Other Agent", role: "engineer" },
    ]);

    await db.insert(assets).values({
      id: logoAssetId,
      companyId: activeCoId,
      provider: "local_disk",
      objectKey: "logos/active-co.png",
      contentType: "image/png",
      byteSize: 512,
      sha256: "abc123",
      originalFilename: "active-co.png",
    });

    await db.insert(companyLogos).values({
      companyId: activeCoId,
      assetId: logoAssetId,
    });

    await db.insert(costEvents).values([
      // Excluded: 1ms before current UTC month start
      {
        companyId: activeCoId,
        agentId: activeAgentId,
        provider: "openai",
        model: "gpt-5",
        costCents: 500,
        occurredAt: beforeMonthStart,
      },
      // Included: exactly at current UTC month start
      {
        companyId: activeCoId,
        agentId: activeAgentId,
        provider: "openai",
        model: "gpt-5",
        costCents: 100.25,
        occurredAt: atMonthStart,
      },
      // Included: mid-month
      {
        companyId: activeCoId,
        agentId: activeAgentId,
        provider: "openai",
        model: "gpt-5",
        costCents: 250.5,
        occurredAt: midMonth,
      },
      // Included: 1ms before next UTC month start
      {
        companyId: activeCoId,
        agentId: activeAgentId,
        provider: "openai",
        model: "gpt-5",
        costCents: 49.25,
        occurredAt: beforeMonthEnd,
      },
      // Excluded: exactly at next UTC month start
      {
        companyId: activeCoId,
        agentId: activeAgentId,
        provider: "openai",
        model: "gpt-5",
        costCents: 700,
        occurredAt: atMonthEnd,
      },
      // Separate company's current-month spend (must not leak into activeCo or zeroCo)
      {
        companyId: otherCoId,
        agentId: otherAgentId,
        provider: "anthropic",
        model: "claude-sonnet",
        costCents: 88.75,
        occurredAt: midMonth,
      },
    ]);

    const service = companyService(db);

    // 1. list() must execute in exactly 1 DB statement and 1 round-trip wait
    meter.startLog();
    const beforeList = meter.read();
    const listed = await service.list();
    const afterList = meter.read();
    const listStatements = meter.stopLog();

    expect(afterList.statements - beforeList.statements).toBe(1);
    expect(afterList.waits - beforeList.waits).toBe(1);
    expect(listStatements).toHaveLength(1);

    const byId = new Map(listed.map((c) => [c.id, c]));
    expect(byId.size).toBe(3);

    const zeroCo = byId.get(zeroCoId)!;
    const activeCo = byId.get(activeCoId)!;
    const otherCo = byId.get(otherCoId)!;

    expect(typeof zeroCo.spentMonthlyCents).toBe("number");
    expect(zeroCo.spentMonthlyCents).toBe(0);
    expect(zeroCo.logoAssetId).toBeNull();
    expect(zeroCo.logoUrl).toBeNull();

    expect(typeof activeCo.spentMonthlyCents).toBe("number");
    expect(activeCo.spentMonthlyCents).toBeCloseTo(400, 6);
    expect(activeCo.logoAssetId).toBe(logoAssetId);
    expect(activeCo.logoUrl).toBe(`/api/assets/${logoAssetId}/content`);

    expect(typeof otherCo.spentMonthlyCents).toBe("number");
    expect(otherCo.spentMonthlyCents).toBeCloseTo(88.75, 6);

    // 2. getById(existing) must execute in exactly 1 DB statement and match list()
    meter.startLog();
    const beforeGet = meter.read();
    const fetched = await service.getById(activeCoId);
    const afterGet = meter.read();
    const getStatements = meter.stopLog();

    expect(afterGet.statements - beforeGet.statements).toBe(1);
    expect(afterGet.waits - beforeGet.waits).toBe(1);
    expect(getStatements).toHaveLength(1);
    expect(fetched).toEqual(activeCo);
    expect(typeof fetched?.spentMonthlyCents).toBe("number");

    // 3. getById(missing UUID) must return null in 1 DB statement
    const beforeMissing = meter.read();
    const missing = await service.getById(missingCoId);
    const afterMissing = meter.read();

    expect(missing).toBeNull();
    expect(afterMissing.statements - beforeMissing.statements).toBe(1);

    // 4. getById(non-UUID) must return null without touching DB
    const beforeInvalid = meter.read();
    const invalid = await service.getById("not-a-uuid");
    const afterInvalid = meter.read();

    expect(invalid).toBeNull();
    expect(afterInvalid.statements - beforeInvalid.statements).toBe(0);
  });

  it("uses cost_events_company_occurred_idx without a full cost_events Seq Scan when fetching 1 company among many", async () => {
    const { start: monthStart } = currentUtcMonthWindow();
    const midMonth = new Date(monthStart.getTime() + 6 * 60 * 60 * 1000);
    const previousMonth = new Date(monthStart.getTime() - 10 * 24 * 60 * 60 * 1000);

    const companyIds: string[] = [];
    const agentIds: string[] = [];
    const companyRows = [];
    const agentRows = [];

    for (let i = 0; i < 12; i += 1) {
      const companyId = randomUUID();
      const agentId = randomUUID();
      companyIds.push(companyId);
      agentIds.push(agentId);
      companyRows.push({
        id: companyId,
        name: `Bench Co ${i}`,
        issuePrefix: `BC${String(i).padStart(2, "0")}`,
      });
      agentRows.push({
        id: agentId,
        companyId,
        name: `Agent ${i}`,
        role: "engineer",
      });
    }

    await db.insert(companies).values(companyRows);
    await db.insert(agents).values(agentRows);

    // Seed enough cost_events across many companies and months so Postgres planner
    // accurately prefers the (company_id, occurred_at) index over a Seq Scan.
    const eventRows = [];
    for (let i = 0; i < companyIds.length; i += 1) {
      for (let j = 0; j < 40; j += 1) {
        eventRows.push({
          companyId: companyIds[i],
          agentId: agentIds[i],
          provider: "openai",
          model: "gpt-5",
          costCents: 10,
          occurredAt: j < 5
            ? new Date(midMonth.getTime() + j * 1000)
            : new Date(previousMonth.getTime() - j * 1000),
        });
      }
    }
    await db.insert(costEvents).values(eventRows);
    await db.execute(sql`analyze companies`);
    await db.execute(sql`analyze cost_events`);

    const targetCompanyId = companyIds[0];
    const service = companyService(db);

    meter.startLog();
    const fetched = await service.getById(targetCompanyId);
    const statements = meter.stopLog();

    expect(fetched?.spentMonthlyCents).toBe(50);
    expect(statements).toHaveLength(1);

    const capturedSql = statements[0].sql;
    const { start, end } = currentUtcMonthWindow();
    const explainResult = await db.$client.unsafe(
      `EXPLAIN (FORMAT JSON) ${capturedSql}`,
      [start.toISOString(), end.toISOString(), targetCompanyId],
    );
    const planRoot = (explainResult[0]?.["QUERY PLAN"] as Array<{ Plan: ExplainPlanNode }>)[0].Plan;
    const nodes = collectPlanNodes(planRoot);

    const costEventNodes = nodes.filter((node) => node["Relation Name"] === "cost_events");
    expect(costEventNodes.length).toBeGreaterThan(0);
    expect(costEventNodes.some((node) => node["Node Type"] === "Seq Scan")).toBe(false);
    // Check all plan nodes because Bitmap Index Scan nodes carry Index Name without Relation Name.
    expect(
      nodes.some(
        (node) =>
          (node["Node Type"] === "Index Scan" ||
            node["Node Type"] === "Index Only Scan" ||
            node["Node Type"] === "Bitmap Index Scan") &&
          node["Index Name"] === "cost_events_company_occurred_idx",
      ),
    ).toBe(true);

    // Also verify list() uses cost_events_company_occurred_idx without a Seq Scan on cost_events
    meter.startLog();
    const listed = await service.list();
    const listStatements = meter.stopLog();

    expect(listed).toHaveLength(12);
    expect(listStatements).toHaveLength(1);
    const listExplain = await db.$client.unsafe(
      `EXPLAIN (FORMAT JSON) ${listStatements[0].sql}`,
      [start.toISOString(), end.toISOString()],
    );
    const listPlanRoot = (listExplain[0]?.["QUERY PLAN"] as Array<{ Plan: ExplainPlanNode }>)[0].Plan;
    const listNodes = collectPlanNodes(listPlanRoot);
    const listCostEventNodes = listNodes.filter(
      (node) => node["Relation Name"] === "cost_events",
    );
    expect(listCostEventNodes.length).toBeGreaterThan(0);
    expect(listCostEventNodes.some((node) => node["Node Type"] === "Seq Scan")).toBe(false);
    expect(
      listNodes.some(
        (node) =>
          (node["Node Type"] === "Index Scan" ||
            node["Node Type"] === "Index Only Scan" ||
            node["Node Type"] === "Bitmap Index Scan") &&
          node["Index Name"] === "cost_events_company_occurred_idx",
      ),
    ).toBe(true);
  });
});
