import { randomUUID } from "node:crypto";
import { getTableName } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  authUsers,
  companies,
  companyMemberships,
  createDb,
  documents,
  responsibilities,
  responsibilityAreas,
  responsibilityMetricReadings,
  responsibilityMetrics,
  type Db,
} from "@paperclipai/db";
import { getResponsibilityCoordinationOverview } from "../services/coordination/responsibility-overview.js";
import {
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeWaveMockDb(handlers: Record<string, () => Promise<unknown[]>>) {
  const executedTables: string[] = [];
  let lateralCount = 0;
  const makeChain = () => {
    const chain: Record<string, unknown> = {};
    let tableName = "<unknown>";
    const pass = () => chain;
    chain.from = (table: Parameters<typeof getTableName>[0]) => {
      try {
        tableName = getTableName(table);
      } catch {
        tableName = String(table);
      }
      return chain;
    };
    chain.innerJoin = pass;
    chain.leftJoin = pass;
    chain.leftJoinLateral = () => {
      lateralCount += 1;
      return chain;
    };
    chain.as = pass;
    chain.where = pass;
    chain.orderBy = pass;
    chain.groupBy = pass;
    chain.limit = pass;
    chain.then = (resolve: (value: unknown) => unknown, reject?: (err: unknown) => unknown) => {
      executedTables.push(tableName);
      const handler = handlers[tableName];
      return (handler ? handler() : Promise.resolve([])).then(resolve, reject);
    };
    return chain;
  };
  const db = {
    select: vi.fn(() => makeChain()),
    selectDistinct: vi.fn(() => makeChain()),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db)),
  } as unknown as Db;
  return { db, executedTables, getLateralCount: () => lateralCount };
}

describe("getResponsibilityCoordinationOverview wave scheduling", () => {
  const companyId = "11111111-1111-4111-8111-111111111111";
  const respId = "22222222-2222-4222-8222-222222222222";
  const areaId = "33333333-3333-4333-8333-333333333333";
  const docId = "44444444-4444-4444-8444-444444444444";

  it("keeps Wave-1 access strictly first and issues Wave-2 metadata, lateral metric+reading, and links in one parallel wave", async () => {
    const perms = makeDeferred<unknown[]>();
    const area = makeDeferred<unknown[]>();
    const doc = makeDeferred<unknown[]>();
    const metric = makeDeferred<unknown[]>();
    const links = makeDeferred<unknown[]>();
    const dbLinks = makeDeferred<unknown[]>();

    const { db, executedTables, getLateralCount } = makeWaveMockDb({
      responsibilities: () =>
        Promise.resolve([
          {
            id: respId, companyId, areaId, ownerUserId: "user-1", title: "Reliability",
            description: null, status: "active", accessMode: "company_open",
            standardsDocumentId: docId, metricName: null, healthOverride: null,
          },
        ]),
      responsibility_permissions: () => perms.promise,
      responsibility_areas: () => area.promise,
      documents: () => doc.promise,
      responsibility_metrics: () => metric.promise,
      responsibility_links: () => links.promise,
      responsibility_database_links: () => dbLinks.promise,
    });

    const overviewPromise = getResponsibilityCoordinationOverview(db, respId);
    await new Promise((r) => setImmediate(r));
    expect(executedTables).toEqual(["responsibilities", "responsibility_permissions"]);

    perms.resolve([]);
    await new Promise((r) => setImmediate(r));

    const wave2 = executedTables.slice(2);
    expect(wave2).toHaveLength(5);
    expect(new Set(wave2)).toEqual(
      new Set(["responsibility_areas", "documents", "responsibility_metrics", "responsibility_links", "responsibility_database_links"]),
    );
    expect(getLateralCount()).toBe(1);

    area.resolve([{ title: "Ops" }]);
    doc.resolve([{ latestBody: "Keep SLA green", latestRevisionNumber: 2 }]);
    metric.resolve([
      {
        title: "Uptime", unit: "%", target: 99, direction: "at_least",
        latestValue: 99.5, latestRecordedAt: new Date("2026-01-10T00:00:00.000Z"),
      },
    ]);
    links.resolve([]);
    dbLinks.resolve([]);

    const overview = await overviewPromise;
    expect(executedTables).not.toContain("responsibility_metric_readings");
    expect(overview.responsibility.areaTitle).toBe("Ops");
    expect(overview.responsibility.standardsMarkdown).toBe("Keep SLA green");
    expect(overview.responsibility.evaluation?.name).toBe("Uptime");
    expect(overview.responsibility.evaluation?.valueLabel).toBe("99.5%");
    expect(overview.responsibility.evaluation?.health).toBe("on_track");
  });

  it("throws 404 before issuing any Wave-2 data query when responsibility is missing", async () => {
    const { db, executedTables } = makeWaveMockDb({ responsibilities: () => Promise.resolve([]) });
    await expect(getResponsibilityCoordinationOverview(db, respId)).rejects.toMatchObject({ status: 404 });
    expect(executedTables).toEqual(["responsibilities"]);
  });
});

describeEmbeddedPostgres("getResponsibilityCoordinationOverview embedded-Postgres transaction parity", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId!: string;
  let ownerUserId!: string;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-resp-overview-perf-");
    db = createDb(tempDb.connectionString, { maxConnections: 10 });
    ownerUserId = `user-owner-${randomUUID()}`;
    const prefix = `R${randomUUID().replace(/-/g, "").slice(0, 5).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: `Overview Co ${prefix}`, issuePrefix: prefix }).returning();
    companyId = company!.id;
    await db.insert(authUsers).values({
      id: ownerUserId, name: "Owner", email: `${ownerUserId}@example.test`,
      emailVerified: true, createdAt: new Date(), updatedAt: new Date(),
    });
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: ownerUserId, membershipRole: "owner", status: "active",
    });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("executes concurrent Wave-2 reads cleanly inside db.transaction with 0 metrics, unmeasured metric, and multi-metric latest reading", async () => {
    const [area] = await db.insert(responsibilityAreas).values({ companyId, ownerUserId, title: "Core Reliability" }).returning();
    const [doc] = await db.insert(documents).values({ companyId, title: "Standards", format: "markdown", latestBody: "Ship safely", latestRevisionNumber: 1 }).returning();
    const [respEmpty, respUnmeasured, respMulti] = await db
      .insert(responsibilities)
      .values([
        { companyId, ownerUserId, title: "Zero Metrics", status: "active" },
        { companyId, ownerUserId, title: "Unmeasured Metric", status: "active" },
        { companyId, ownerUserId, areaId: area!.id, standardsDocumentId: doc!.id, title: "Multi Metric", status: "active" },
      ])
      .returning();

    await db.insert(responsibilityMetrics).values({
      companyId, responsibilityId: respUnmeasured!.id, position: 0,
      title: "Latency", display: "number", unit: "ms", target: 200, direction: "at_most",
    });
    const [secondaryMetric, primaryMetric] = await db
      .insert(responsibilityMetrics)
      .values([
        { companyId, responsibilityId: respMulti!.id, position: 2, title: "Secondary", display: "number", unit: "ms", target: 500, direction: "at_most" },
        { companyId, responsibilityId: respMulti!.id, position: 1, title: "Error Budget", display: "percent", unit: "%", target: 99, direction: "at_least" },
      ])
      .returning();

    const latestAt = new Date("2026-01-15T12:00:00.000Z");
    await db.insert(responsibilityMetricReadings).values([
      { companyId, metricId: primaryMetric!.id, value: 95, recordedAt: new Date("2026-01-01T00:00:00.000Z") },
      { companyId, metricId: primaryMetric!.id, value: 99.4, recordedAt: latestAt },
      { companyId, metricId: secondaryMetric!.id, value: 120, recordedAt: new Date("2026-01-20T00:00:00.000Z") },
    ]);

    const result = await db.transaction(async (tx) => {
      const txDb = tx as unknown as Db;
      return {
        empty: await getResponsibilityCoordinationOverview(txDb, respEmpty!.id),
        unmeasured: await getResponsibilityCoordinationOverview(txDb, respUnmeasured!.id),
        multi: await getResponsibilityCoordinationOverview(txDb, respMulti!.id),
      };
    });

    expect(result.empty.responsibility.evaluation).toBeNull();
    expect(result.empty.responsibility.areaTitle).toBeNull();
    expect(result.unmeasured.responsibility.evaluation).toMatchObject({
      name: "Latency", valueLabel: "Not measured yet", health: "not_measured", updatedAt: null,
    });
    expect(result.unmeasured.responsibility.evaluation?.metricSummary?.current).toBeNull();
    expect(result.multi.responsibility.areaTitle).toBe("Core Reliability");
    expect(result.multi.responsibility.standardsMarkdown).toBe("Ship safely");
    expect(result.multi.responsibility.evaluation).toMatchObject({
      name: "Error Budget", valueLabel: "99.4%", targetLabel: "≥ 99%", health: "on_track", updatedAt: latestAt.toISOString(),
    });
    expect(result.multi.responsibility.evaluation?.metricSummary).toMatchObject({
      name: "Error Budget", current: 99.4, target: 99, unit: "%", direction: "at_least",
    });

    await expect(
      db.transaction((tx) => getResponsibilityCoordinationOverview(tx as unknown as Db, randomUUID())),
    ).rejects.toMatchObject({ status: 404 });
  });
});
