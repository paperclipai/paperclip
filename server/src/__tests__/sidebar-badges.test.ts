import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { count, eq, inArray } from "drizzle-orm";
import { agents, approvals, companies, createDb, getEmbeddedPostgresTestSupport, heartbeatRuns, issueAccessGrants, issues, startEmbeddedPostgresTestDatabase, type Db } from "@paperclipai/db";
import { sidebarBadgeService } from "../services/sidebar-badges.js";
import { authorizationService } from "../services/authorization.js";
import { getHeartbeatRunReadDecisions } from "../services/heartbeat-run-privacy.js";
import { captureSidebarQueries, cleanupSidebarFixture, observedSidebarFailures, seedSidebarFixture, type BadgeOptions, type CapturedQuery } from "./helpers/sidebar-badges-fixture.js";

const externalUrl = process.env.PAPERCLIP_SIDEBAR_TEST_DATABASE_URL;
const support = externalUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping sidebar badge SQL tests: ${support.reason}`);

describePostgres("sidebar badge failure candidates", () => {
  let db: ReturnType<typeof createDb>;
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | undefined;
  const fixtures: Awaited<ReturnType<typeof seedSidebarFixture>>[] = [];
  let fixture: Awaited<ReturnType<typeof seedSidebarFixture>>;

  beforeAll(async () => {
    if (externalUrl && !new URL(externalUrl).pathname.endsWith("_test")) throw new Error("Use a dedicated synthetic *_test database");
    if (!externalUrl) database = await startEmbeddedPostgresTestDatabase("sidebar-badges-");
    db = createDb(externalUrl ?? database!.connectionString, { maxConnections: 1 });
    fixture = await seedSidebarFixture(db);
    fixtures.push(fixture);
  }, 90_000);

  afterAll(async () => {
    const errors: unknown[] = [];
    async function cleanup(action: () => Promise<unknown> | undefined) {
      try { await action(); } catch (error) { errors.push(error); }
    }
    for (const entry of fixtures) await cleanup(() => cleanupSidebarFixture(db, entry));
    await cleanup(() => db?.$client.end({ timeout: 0 }));
    await cleanup(() => database?.cleanup());
    if (errors.length) throw new AggregateError(errors, "Sidebar test cleanup failed");
  });

  async function verify(options?: BadgeOptions) {
    const queries: CapturedQuery[] = [];
    const actual = await sidebarBadgeService(captureSidebarQueries(db, queries)).get(fixture.companyId, options);
    const expectedCandidates = await observedSidebarFailures(db, fixture.companyId, options?.currentUserId);
    const shortCircuited = options?.currentUserId !== undefined && !options.currentUserId;
    expect(queries).toHaveLength(shortCircuited ? 0 : 1);
    const candidates = shortCircuited
      ? []
      : await db.$client.unsafe(queries[0]!.sql, queries[0]!.params as never[]).values();
    const normalize = (rows: unknown[][]) => rows.map(row => JSON.stringify(row)).sort();
    expect(normalize(candidates.map(row => [...row.slice(0, 3), new Date(String(row[3])).toISOString()]))).toEqual(normalize(
      expectedCandidates.map(row => [row.id, row.scopeKind, row.issueId, row.createdAt.toISOString()]),
    ));
    expect(expectedCandidates.map(row => row.id)).not.toContain(fixture.special.superseded);
    expect(expectedCandidates.map(row => row.id)).not.toContain(fixture.special["outside-window"]);
    const undismissed = expectedCandidates.filter(row => (options?.dismissals?.get(`run:${row.id}`) ?? -Infinity) < row.createdAt.getTime());
    const failedRuns = options?.actor
      ? (await getHeartbeatRunReadDecisions(db, authorizationService(db), options.actor, undismissed)).filter(Boolean).length
      : undismissed.length;
    const approvals = options?.dismissals ? 0 : 1;
    const joinRequests = options?.joinRequests?.length ?? 0;
    expect(actual).toEqual({ inbox: approvals + failedRuns + joinRequests + (options?.unreadTouchedIssues ?? 0), approvals, failedRuns, joinRequests });
    return actual;
  }

  it("rolls back all fixture rows when the final approval insert fails", async () => {
    let companyIds: string[] = [];
    let writtenRuns = 0;
    function failLastInsert<T extends Pick<Db, "insert" | "select">>(connection: T): T {
      return new Proxy(connection, { get(target, key) {
        if (key !== "insert") return Reflect.get(target, key);
        return (table: Parameters<Db["insert"]>[0]) => {
          if (table === companies) return { values: (values: (typeof companies.$inferInsert)[]) => {
            companyIds = values.map(row => row.id!);
            fixtures.push({ ...fixture, companyId: companyIds[0]! as typeof fixture.companyId, foreignCompanyId: companyIds[1]! as typeof fixture.foreignCompanyId });
            return target.insert(companies).values(values);
          }};
          if (table === approvals) return { values: async (values: typeof approvals.$inferInsert) => {
            const [row] = await target.select({ value: count() }).from(heartbeatRuns).where(inArray(heartbeatRuns.companyId, companyIds));
            writtenRuns = row!.value;
            return target.insert(approvals).values({ ...values, payload: null as never });
          }};
          return target.insert(table);
        };
      }});
    }
    const failingDb = new Proxy(failLastInsert(db), { get(target, key) {
      if (key !== "transaction") return Reflect.get(target, key);
      return (callback: Parameters<Db["transaction"]>[0]) => db.transaction(tx => callback(failLastInsert(tx)));
    }});
    await expect(seedSidebarFixture(failingDb)).rejects.toMatchObject({ cause: { code: "23502" } });
    expect(companyIds).toHaveLength(2);
    expect(writtenRuns).toBeGreaterThan(600);
    const rows = await Promise.all([
      db.select({ value: count() }).from(companies).where(inArray(companies.id, companyIds)),
      db.select({ value: count() }).from(agents).where(inArray(agents.companyId, companyIds)),
      db.select({ value: count() }).from(issues).where(inArray(issues.companyId, companyIds)),
      db.select({ value: count() }).from(heartbeatRuns).where(inArray(heartbeatRuns.companyId, companyIds)),
      db.select({ value: count() }).from(approvals).where(inArray(approvals.companyId, companyIds)),
    ]);
    expect(rows.map(([row]) => row!.value)).toEqual([0, 0, 0, 0, 0]);
  });

  it.each([undefined, null, "", "user-1", "user-2", "local-board", "nobody"])("keeps the bounded latest run before Mine filtering for %s", async currentUserId => {
    await verify({ ...fixture.options, currentUserId });
  });

  it("retains company-wide behavior without an actor or options", async () => {
    await verify();
    await verify({ ...fixture.options, actor: undefined });
    await verify({ ...fixture.options, actor: { type: "none" } });
  });

  it.each(["default", "sort"] as const)("rechecks private issue grants and deletion with the %s plan", async plan => {
    const permissionFixture = await seedSidebarFixture(db, "empty");
    fixtures.push(permissionFixture);
    const { companyId, actorId, privateIssueId, publicIssueId } = permissionFixture;
    const [privateAgentId, publicAgentId] = [randomUUID(), randomUUID()];
    await db.insert(agents).values([
      { id: privateAgentId, companyId, name: "Private run agent" },
      { id: publicAgentId, companyId, name: "Public run agent" },
    ]);
    await db.insert(heartbeatRuns).values([
      { companyId, agentId: privateAgentId, issueId: privateIssueId, scopeKind: "issue", status: "failed", responsibleUserId: "user-1" },
      { companyId, agentId: publicAgentId, issueId: publicIssueId, scopeKind: "issue", status: "failed", responsibleUserId: "user-1" },
    ]);
    const service = sidebarBadgeService(db);
    const options = { ...permissionFixture.options, currentUserId: "user-1" };
    try {
      if (plan === "sort") {
        await db.$client.unsafe("SET enable_indexscan = off");
        await db.$client.unsafe("SET enable_bitmapscan = off");
      }
      const denied = await service.get(companyId, options);
      expect(denied.failedRuns).toBe(1);
      const [grant] = await db.insert(issueAccessGrants).values({ issueId: privateIssueId, subjectType: "agent", subjectId: actorId, source: "explicit" }).returning();
      expect((await service.get(companyId, options)).failedRuns).toBe(2);
      await db.update(issueAccessGrants).set({ revokedAt: new Date() }).where(eq(issueAccessGrants.id, grant!.id));
      expect(await service.get(companyId, options)).toEqual(denied);
      await db.delete(issues).where(eq(issues.id, publicIssueId));
      expect((await service.get(companyId, options)).failedRuns).toBe(0);
    } finally {
      if (plan === "sort") {
        await db.$client.unsafe("RESET enable_indexscan");
        await db.$client.unsafe("RESET enable_bitmapscan");
      }
    }
  });

  it("preserves equal-time input order with index and sort plans", async () => {
    await db.$client.unsafe("SET enable_indexscan = off");
    await db.$client.unsafe("SET enable_bitmapscan = off");
    try { await verify(fixture.options); }
    finally {
      await db.$client.unsafe("RESET enable_indexscan");
      await db.$client.unsafe("RESET enable_bitmapscan");
    }
  });

  it.each(["all-failed", "all-succeeded", "empty"] as const)("handles the %s control", async mode => {
    const control = await seedSidebarFixture(db, mode);
    fixtures.push(control);
    const response = await sidebarBadgeService(db).get(control.companyId);
    const failedRuns = mode === "all-failed" ? 200 : 0;
    expect(response).toEqual({ inbox: failedRuns + 1, approvals: 1, failedRuns, joinRequests: 0 });
  });
});
