import { randomUUID } from "node:crypto";
import { getTableName, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  type Db,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlanTree,
  flattenRawPlan,
} from "./helpers/query-plan.js";
import { dashboardService } from "../services/dashboard.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function utcDay(offsetDays: number): Date {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + offsetDays, 12));
}

function utcDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

describe("dashboardService.summary wave concurrency", () => {
  it("starts the narrow companies lookup in parallel with the other summary reads", async () => {
    const companyId = randomUUID();
    const startedTables: string[] = [];
    let companyProjection: Record<string, unknown> | undefined;
    let releaseCompany!: (rows: unknown[]) => void;
    const companyGate = new Promise<unknown[]>((resolve) => {
      releaseCompany = resolve;
    });

    const select = vi.fn((fields?: Record<string, unknown>) => ({
      from(table: Parameters<typeof getTableName>[0]) {
        const name = getTableName(table);
        if (name === "companies") companyProjection = fields;
        const query = {
          where() {
            return query;
          },
          groupBy() {
            return query;
          },
          innerJoin() {
            return query;
          },
          then(resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) {
            startedTables.push(name);
            if (name === "companies") {
              return companyGate.then(resolve, reject);
            }
            if (name === "cost_events") {
              return Promise.resolve([{ monthSpend: 250 }]).then(resolve, reject);
            }
            if (name === "approvals") {
              return Promise.resolve([{ count: 1 }]).then(resolve, reject);
            }
            return Promise.resolve([]).then(resolve, reject);
          },
        };
        return query;
      },
    }));

    const execute = vi.fn(async () => {
      startedTables.push("run_activity");
      return [];
    });

    const db = { select, execute } as unknown as Db;
    const summaryPromise = dashboardService(db).summary(companyId);

    await Promise.resolve();
    await Promise.resolve();

    expect(startedTables).toContain("companies");
    expect(startedTables).toContain("agents");
    expect(startedTables).toContain("issues");
    expect(startedTables).toContain("approvals");
    expect(startedTables).toContain("cost_events");
    expect(startedTables).toContain("run_activity");
    expect(Object.keys(companyProjection ?? {})).toEqual(["budgetMonthlyCents"]);

    releaseCompany([{ budgetMonthlyCents: 1_000 }]);
    const summary = await summaryPromise;
    expect(summary.costs).toEqual({
      monthSpendCents: 250,
      monthBudgetCents: 1_000,
      monthUtilizationPercent: 25,
    });
  });

  it("preserves 404 when the parallel companies lookup returns no row", async () => {
    const companyId = randomUUID();
    const select = vi.fn(() => ({
      from(table: Parameters<typeof getTableName>[0]) {
        const name = getTableName(table);
        const query = {
          where() {
            return query;
          },
          groupBy() {
            return query;
          },
          innerJoin() {
            return query;
          },
          then(resolve: (value: unknown[]) => unknown, reject: (error: unknown) => unknown) {
            if (name === "cost_events") {
              return Promise.resolve([{ monthSpend: 0 }]).then(resolve, reject);
            }
            return Promise.resolve([]).then(resolve, reject);
          },
        };
        return query;
      },
    }));
    const execute = vi.fn(async () => []);
    const db = { select, execute } as unknown as Db;

    await expect(dashboardService(db).summary(companyId)).rejects.toMatchObject({ status: 404 });
  });
});

describeEmbeddedPostgres("dashboardService.summary retry CTE plan and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-dashboard-summary-perf-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("narrows recursive retry traversal to retry_edges and preserves multi-hop recovery counts", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const day = utcDay(-1);

    await db.insert(companies).values({
      id: companyId,
      name: "Retry Perf Co",
      issuePrefix: "RPF",
      budgetMonthlyCents: 20_000,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    const hop0 = randomUUID();
    const hop1 = randomUUID();
    const hop2 = randomUUID();
    const hop3 = randomUUID();
    const singleFail = randomUUID();
    const singleSuccess = randomUUID();
    const unrecovered0 = randomUUID();
    const unrecovered1 = randomUUID();

    await db.insert(heartbeatRuns).values([
      ...Array.from({ length: 220 }, () => ({
        id: randomUUID(),
        companyId,
        agentId,
        invocationSource: "assignment" as const,
        status: "succeeded",
        createdAt: day,
      })),
      { id: hop0, companyId, agentId, invocationSource: "assignment", status: "failed", errorCode: "process_lost", createdAt: day },
      { id: hop1, companyId, agentId, invocationSource: "assignment", status: "failed", errorCode: "process_lost", retryOfRunId: hop0, createdAt: day },
      { id: hop2, companyId, agentId, invocationSource: "assignment", status: "timed_out", errorCode: "timeout", retryOfRunId: hop1, createdAt: day },
      { id: hop3, companyId, agentId, invocationSource: "assignment", status: "succeeded", retryOfRunId: hop2, createdAt: day },
      { id: singleFail, companyId, agentId, invocationSource: "assignment", status: "interrupted", errorCode: "server_shutdown_interrupted", createdAt: day },
      { id: singleSuccess, companyId, agentId, invocationSource: "assignment", status: "succeeded", retryOfRunId: singleFail, createdAt: day },
      { id: unrecovered0, companyId, agentId, invocationSource: "assignment", status: "failed", errorCode: "provider_quota", createdAt: day },
      { id: unrecovered1, companyId, agentId, invocationSource: "assignment", status: "failed", errorCode: "provider_quota", retryOfRunId: unrecovered0, createdAt: day },
    ]);
    await db.execute(sql`analyze heartbeat_runs;`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const captured = await captureClientQueries(planDb, () => dashboardService(planDb).summary(companyId));

      const companyQuery = captured.queries.find((entry) => entry.query.includes('from "companies"'));
      expect(companyQuery?.query).toContain('"budget_monthly_cents"');
      expect(companyQuery?.query).not.toContain('"issue_prefix"');

      const runActivityQuery = captured.queries.find((entry) => entry.query.includes("recovered_runs"));
      expect(runActivityQuery).toBeDefined();

      const planTree = await explainGenericPlanTree(planDb, runActivityQuery!);
      const recursiveUnion = flattenRawPlan(planTree).find((node) => node["Node Type"] === "Recursive Union");
      expect(recursiveUnion).toBeDefined();

      const recursiveNodes = flattenRawPlan(recursiveUnion!);
      const scannedCtes = recursiveNodes
        .filter((node) => node["Node Type"] === "CTE Scan")
        .map((node) => String(node["CTE Name"] ?? ""));

      expect(scannedCtes).toContain("retry_edges");
      expect(scannedCtes).not.toContain("window_runs");

      const bucket = captured.result.runActivity.find((entry) => entry.date === utcDateKey(day));
      expect(bucket).toMatchObject({
        succeeded: 222,
        recovered: 4,
        failed: 2,
        other: 0,
        total: 228,
        failedByErrorCode: { provider_quota: 2 },
      });
    } finally {
      await planDb.$client.end();
    }

    await expect(dashboardService(db).summary(randomUUID())).rejects.toMatchObject({ status: 404 });
  });
});
