import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  companies, createDb, issues, projects, responsibilities, responsibilityAreas, responsibilityLinks,
} from "@paperclipai/db";
import type { Db } from "@paperclipai/db";
import {
  dashboardSnapshotHash, responsibilityDashboardVersionService, type DashboardTransaction,
} from "../services/responsibility-dashboard-versions.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl(
  "PAPERCLIP_RESPONSIBILITY_DASHBOARD_TEST_DATABASE_URL",
);
const embeddedPostgresSupport = externalDatabaseUrl
  ? { supported: true }
  : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

function makeWaveTrackingDb(fixtures: Map<unknown, unknown[]>) {
  let inFlight = 0;
  let maxInFlight = 0;
  let waves = 0;

  const db = {
    select() {
      let currentTable: unknown;
      const run = async () => {
        if (inFlight === 0) waves += 1;
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 10));
        inFlight -= 1;
        return fixtures.get(currentTable) ?? [];
      };
      const builder = {
        from(table: unknown) { currentTable = table; return builder; },
        innerJoin() { return builder; },
        where() { return builder; },
        then<TResult1 = unknown[], TResult2 = never>(
          onfulfilled?: ((value: unknown[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) { return run().then(onfulfilled, onrejected); },
      };
      return builder;
    },
  };

  return { db: db as unknown as Db, stats: () => ({ waves, maxInFlight }) };
}

function wrapTxForLinkWriteCounts(tx: DashboardTransaction) {
  let linkDeleteCalls = 0;
  let linkInsertCalls = 0;
  const proxied = new Proxy(tx, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (prop === "delete" && typeof value === "function") {
        return (table: unknown) => {
          if (table === responsibilityLinks) linkDeleteCalls += 1;
          return value.call(target, table);
        };
      }
      if (prop === "insert" && typeof value === "function") {
        return (table: unknown) => {
          if (table === responsibilityLinks) linkInsertCalls += 1;
          return value.call(target, table);
        };
      }
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { tx: proxied, counts: () => ({ linkDeleteCalls, linkInsertCalls }) };
}

describe("responsibilityDashboardVersionService captureSnapshot wave concurrency", () => {
  it("loads responsibilities, links, and areas in one parallel wave with exact area filtering", async () => {
    const companyId = randomUUID();
    const activeAreaId = randomUUID();
    const archivedReferencedAreaId = randomUUID();
    const archivedTouchedAreaId = randomUUID();
    const archivedUnrelatedAreaId = randomUUID();
    const respId = randomUUID();
    const projectId = randomUUID();

    const fixtures = new Map<unknown, unknown[]>([
      [responsibilities, [{
        id: respId, title: "Ship weekly releases", standard: "Zero regressions",
        areaId: archivedReferencedAreaId, status: "active", sortOrder: 0,
        description: null, runByAgentId: null, evidence: null, healthOverride: null, healthNote: null,
      }]],
      [responsibilityLinks, [{
        responsibilityId: respId, projectId, issueId: null, routineId: null, skillId: null,
      }]],
      [responsibilityAreas, [
        { id: activeAreaId, title: "Active Area", status: "active", sortOrder: 0, description: null },
        { id: archivedReferencedAreaId, title: "Archived Referenced", status: "archived", sortOrder: 1, description: null },
        { id: archivedTouchedAreaId, title: "Archived Touched", status: "archived", sortOrder: 2, description: null },
        { id: archivedUnrelatedAreaId, title: "Archived Unrelated", status: "archived", sortOrder: 3, description: null },
      ]],
    ]);

    const { db, stats } = makeWaveTrackingDb(fixtures);
    const svc = responsibilityDashboardVersionService(db);
    const snapshot = await svc.captureSnapshot(db, companyId, "board-user", [], [archivedTouchedAreaId]);

    expect(stats().waves).toBe(1);
    expect(stats().maxInFlight).toBe(3);
    expect(snapshot.areas.map((a) => a.id).sort()).toEqual(
      [activeAreaId, archivedReferencedAreaId, archivedTouchedAreaId].sort(),
    );
    expect(snapshot.responsibilities[0]!.links).toEqual({
      projectIds: [projectId], issueIds: [], routineIds: [], skillIds: [],
    });
  });
});

describeEmbeddedPostgres("responsibilityDashboardVersionService batched restore link writes", () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalDatabaseUrl) {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-resp-ver-perf-");
    }
    db = createDb(externalDatabaseUrl ?? tempDb!.connectionString, { maxConnections: 6 });
  }, 90_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("batches responsibilityLinks deletes and inserts in a real transaction and skips writes when unchanged", async () => {
    const svc = responsibilityDashboardVersionService(db);
    const ownerUserId = "board-user";
    const suffix = randomUUID().slice(0, 8);
    const prefix = `P${suffix.slice(0, 4).toUpperCase()}`;
    const [company] = await db.insert(companies).values({ name: `Perf Co ${suffix}`, issuePrefix: prefix }).returning();
    const companyId = company!.id;

    const [activeArea] = await db.insert(responsibilityAreas).values([
      { companyId, ownerUserId, title: "Engineering", status: "active", sortOrder: 0 },
      { companyId, ownerUserId, title: "Old Area", status: "archived", sortOrder: 1 },
    ]).returning();

    const [resp] = await db.insert(responsibilities).values({
      companyId, ownerUserId, areaId: activeArea!.id, title: "Keep builds green",
      standard: "CI green on master", status: "active", source: "manual", sortOrder: 0,
    }).returning();

    const createdProjects = await db.insert(projects).values([
      { companyId, name: "Proj 1" }, { companyId, name: "Proj 2" },
      { companyId, name: "Proj 3" }, { companyId, name: "Proj 4" },
    ]).returning();
    const createdIssues = await db.insert(issues).values([
      { companyId, title: "Issue 1", issueNumber: 1, identifier: `${prefix}-1` },
      { companyId, title: "Issue 2", issueNumber: 2, identifier: `${prefix}-2` },
    ]).returning();

    await db.insert(responsibilityLinks).values([
      { companyId, responsibilityId: resp!.id, projectId: createdProjects[0]!.id },
      { companyId, responsibilityId: resp!.id, projectId: createdProjects[1]!.id },
      { companyId, responsibilityId: resp!.id, issueId: createdIssues[0]!.id },
    ]);
    const snapshotV1 = await svc.captureSnapshot(db, companyId, ownerUserId);
    expect(snapshotV1.areas.map((a) => a.id)).toEqual([activeArea!.id]);

    await db.delete(responsibilityLinks).where(eq(responsibilityLinks.companyId, companyId));
    await db.insert(responsibilityLinks).values([
      { companyId, responsibilityId: resp!.id, projectId: createdProjects[2]!.id },
      { companyId, responsibilityId: resp!.id, projectId: createdProjects[3]!.id },
      { companyId, responsibilityId: resp!.id, issueId: createdIssues[1]!.id },
    ]);
    const snapshotV2 = await svc.captureSnapshot(db, companyId, ownerUserId);

    const restoreResult = await db.transaction(async (rawTx) => {
      const { tx, counts } = wrapTxForLinkWriteCounts(rawTx);
      const applied = await svc.applySnapshotInTx(
        tx, companyId, ownerUserId, snapshotV1, snapshotV2, { source: "dashboard_restore" },
      );
      return { applied, counts: counts() };
    });

    expect(restoreResult.counts.linkDeleteCalls).toBe(1);
    expect(restoreResult.counts.linkInsertCalls).toBe(1);
    const v1Links = snapshotV1.responsibilities[0]!.links!;
    const expectedUnlinked = [
      `project:${createdProjects[2]!.id}`,
      `project:${createdProjects[3]!.id}`,
      `issue:${createdIssues[1]!.id}`,
    ].sort((a, b) => a.localeCompare(b));
    expect(
      restoreResult.applied.events.map((e) => [e.action, `${e.details.targetType}:${e.details.targetId}`]),
    ).toEqual([
      ...expectedUnlinked.map((target) => ["responsibility.unlinked", target]),
      ...v1Links.projectIds.map((id) => ["responsibility.linked", `project:${id}`]),
      ...v1Links.issueIds.map((id) => ["responsibility.linked", `issue:${id}`]),
    ]);

    const afterRestore = await svc.captureSnapshot(db, companyId, ownerUserId);
    expect(dashboardSnapshotHash(afterRestore)).toBe(dashboardSnapshotHash(snapshotV1));
    expect(afterRestore.responsibilities[0]!.links).toEqual(snapshotV1.responsibilities[0]!.links);

    const noopResult = await db.transaction(async (rawTx) => {
      const { tx, counts } = wrapTxForLinkWriteCounts(rawTx);
      await svc.applySnapshotInTx(tx, companyId, ownerUserId, snapshotV1, afterRestore, { source: "dashboard_restore" });
      return counts();
    });

    expect(noopResult.linkDeleteCalls).toBe(0);
    expect(noopResult.linkInsertCalls).toBe(0);
  });
});
