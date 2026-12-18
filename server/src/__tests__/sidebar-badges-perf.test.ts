import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  approvals,
  companies,
  createDb,
  getEmbeddedPostgresTestSupport,
  heartbeatRuns,
  startEmbeddedPostgresTestDatabase,
} from "@paperclipai/db";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import {
  captureSidebarQueries,
  cleanupSidebarFixture,
  observedSidebarFailures,
  seedSidebarFixture,
  type CapturedQuery,
} from "./helpers/sidebar-badges-fixture.js";

const externalUrl = process.env.PAPERCLIP_SIDEBAR_TEST_DATABASE_URL;
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;

type PlanNode = {
  "Node Type": string;
  Plans?: PlanNode[];
};

function collectPlanNodeTypes(node: PlanNode): string[] {
  const types = [node["Node Type"]];
  for (const child of node.Plans ?? []) {
    types.push(...collectPlanNodeTypes(child));
  }
  return types;
}

describePostgres("sidebar badge query optimization and null-user short-circuit", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  let fixture: Awaited<ReturnType<typeof seedSidebarFixture>>;

  beforeAll(async () => {
    if (externalUrl && !new URL(externalUrl).pathname.endsWith("_test")) {
      throw new Error("Use a dedicated synthetic *_test database");
    }
    if (!externalUrl) {
      database = await startEmbeddedPostgresTestDatabase("sidebar-badges-perf-");
    }
    db = createDb(externalUrl ?? database!.connectionString, { maxConnections: 1 });
    fixture = await seedSidebarFixture(db);
  }, 90_000);

  afterAll(async () => {
    const errors: unknown[] = [];
    async function cleanup(action: () => Promise<unknown> | undefined) {
      try {
        await action();
      } catch (error) {
        errors.push(error);
      }
    }
    if (fixture) await cleanup(() => cleanupSidebarFixture(db, fixture));
    await cleanup(() => db?.$client.end({ timeout: 0 }));
    await cleanup(() => database?.cleanup());
    if (errors.length) throw new AggregateError(errors, "Sidebar perf test cleanup failed");
  });

  it("short-circuits with 0 heartbeat_runs queries for null and empty currentUserId while preserving undefined company-wide behavior", async () => {
    for (const emptyUserId of [null, ""] as const) {
      const queries: CapturedQuery[] = [];
      const result = await sidebarBadgeService(captureSidebarQueries(db, queries)).get(fixture.companyId, {
        currentUserId: emptyUserId,
        unreadTouchedIssues: 3,
      });
      expect(queries).toHaveLength(0);
      expect(result).toEqual({
        inbox: 4,
        approvals: 1,
        failedRuns: 0,
        joinRequests: 0,
      });
    }

    const undefinedQueries: CapturedQuery[] = [];
    const companyWide = await sidebarBadgeService(captureSidebarQueries(db, undefinedQueries)).get(fixture.companyId, {
      currentUserId: undefined,
    });
    const expectedCompanyWide = await observedSidebarFailures(db, fixture.companyId, undefined);
    expect(undefinedQueries).toHaveLength(1);
    expect(companyWide.failedRuns).toBe(expectedCompanyWide.length);
    expect(companyWide.failedRuns).toBeGreaterThan(0);
  });

  it("collapses double WindowAgg ranking into DISTINCT ON Unique with literal LIMIT 200", async () => {
    const queries: CapturedQuery[] = [];
    await sidebarBadgeService(captureSidebarQueries(db, queries)).get(fixture.companyId, {
      currentUserId: "user-1",
    });
    expect(queries).toHaveLength(1);
    const captured = queries[0]!;
    expect(captured.sql).toMatch(/distinct on/i);
    expect(captured.sql).toMatch(/limit 200\b/i);

    const explainRows = await db.$client.unsafe(
      `EXPLAIN (FORMAT JSON) ${captured.sql}`,
      captured.params as never[],
    );
    const planJson = (explainRows[0] as unknown as { "QUERY PLAN": Array<{ Plan: PlanNode }> })["QUERY PLAN"];
    const nodeTypes = collectPlanNodeTypes(planJson[0]!.Plan);

    const windowAggCount = nodeTypes.filter((type) => type === "WindowAgg").length;
    const uniqueCount = nodeTypes.filter((type) => type === "Unique").length;
    expect(windowAggCount).toBeLessThanOrEqual(1);
    expect(uniqueCount).toBeGreaterThanOrEqual(1);
  });

  it("matches baseline semantics across equal timestamps, terminated agents, local-board, and user-scoped runs", async () => {
    const scopedCompanyId = randomUUID();
    const activeAgent = randomUUID();
    const tiedAgent = randomUUID();
    const terminatedAgent = randomUUID();
    const localBoardAgent = randomUUID();
    const t0 = new Date("2026-10-02T00:00:00.000Z");
    const t1 = new Date("2026-10-02T00:01:00.000Z");

    await db.insert(companies).values({
      id: scopedCompanyId,
      name: "Parity Check Co",
      issuePrefix: `P${scopedCompanyId.slice(0, 7)}`,
    });
    try {
      await db.insert(agents).values([
        { id: activeAgent, companyId: scopedCompanyId, name: "Active", role: "engineer" },
        { id: tiedAgent, companyId: scopedCompanyId, name: "Tied", role: "engineer" },
        { id: terminatedAgent, companyId: scopedCompanyId, name: "Terminated", role: "engineer", status: "terminated" },
        { id: localBoardAgent, companyId: scopedCompanyId, name: "LocalBoard", role: "engineer" },
      ]);
      await db.insert(approvals).values({
        companyId: scopedCompanyId,
        type: "hire_agent",
        status: "pending",
        payload: {},
        updatedAt: t0,
      });
      await db.insert(heartbeatRuns).values([
        { companyId: scopedCompanyId, agentId: activeAgent, status: "failed", responsibleUserId: "user-1", createdAt: t0, invocationSource: "manual" },
        { companyId: scopedCompanyId, agentId: activeAgent, status: "succeeded", responsibleUserId: "user-2", createdAt: t1, invocationSource: "manual" },
        { companyId: scopedCompanyId, agentId: tiedAgent, status: "failed", responsibleUserId: "user-1", createdAt: t1, invocationSource: "manual" },
        { companyId: scopedCompanyId, agentId: tiedAgent, status: "succeeded", responsibleUserId: "user-1", createdAt: t1, invocationSource: "manual" },
        { companyId: scopedCompanyId, agentId: terminatedAgent, status: "failed", responsibleUserId: "user-1", createdAt: t1, invocationSource: "manual" },
        { companyId: scopedCompanyId, agentId: localBoardAgent, status: "timed_out", responsibleUserId: null, createdAt: t1, invocationSource: "manual" },
      ]);

      for (const currentUserId of [undefined, null, "", "user-1", "user-2", "local-board", "nobody"] as const) {
        const expected = await observedSidebarFailures(db, scopedCompanyId, currentUserId);
        const actual = await sidebarBadgeService(db).get(scopedCompanyId, { currentUserId });
        expect(actual.failedRuns).toBe(expected.length);
        expect(actual.approvals).toBe(1);
        expect(actual.inbox).toBe(1 + expected.length);
      }

      await db.$client.unsafe("SET enable_indexscan = off");
      await db.$client.unsafe("SET enable_bitmapscan = off");
      try {
        for (const currentUserId of [undefined, "user-1", "local-board"] as const) {
          const expected = await observedSidebarFailures(db, scopedCompanyId, currentUserId);
          const actual = await sidebarBadgeService(db).get(scopedCompanyId, { currentUserId });
          expect(actual.failedRuns).toBe(expected.length);
        }
      } finally {
        await db.$client.unsafe("RESET enable_indexscan");
        await db.$client.unsafe("RESET enable_bitmapscan");
      }
    } finally {
      await db.delete(heartbeatRuns).where(eq(heartbeatRuns.companyId, scopedCompanyId));
      await db.delete(approvals).where(eq(approvals.companyId, scopedCompanyId));
      await db.delete(agents).where(eq(agents.companyId, scopedCompanyId));
      await db.delete(companies).where(eq(companies.id, scopedCompanyId));
    }
  });
});
