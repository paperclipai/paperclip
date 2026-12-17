import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  companies,
  createDb,
  issues,
  type Db,
} from "@paperclipai/db";
import { eq } from "drizzle-orm";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { errorHandler } from "../middleware/index.js";
import { issueTreeControlRoutes } from "../routes/issue-tree-control.js";
import { issueTreeControlService } from "../services/issue-tree-control.js";

const postgresSupport = await getEmbeddedPostgresTestSupport();
const describePostgres = postgresSupport.supported ? describe : describe.skip;

describePostgres("issue tree-control state performance and semantics", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("tree-control-state-perf-");
    db = createDb(database.connectionString);
  }, 20_000);

  afterAll(async () => {
    await database?.cleanup();
  });

  async function createCompany(prefix: string) {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: `Co ${prefix}`,
      issuePrefix: prefix,
    });
    return companyId;
  }

  async function createIssue(
    companyId: string,
    opts: { parentId?: string | null; identifier?: string | null; title?: string } = {},
  ) {
    const [row] = await db
      .insert(issues)
      .values({
        companyId,
        parentId: opts.parentId ?? null,
        identifier: opts.identifier ?? null,
        title: opts.title ?? "Task",
      })
      .returning();
    return row!;
  }

  function createApp(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as { actor?: unknown }).actor = actor;
      next();
    });
    app.use("/api", issueTreeControlRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("walks ancestors in a single WITH RECURSIVE query with nearest-ancestor precedence", async () => {
    const companyId = await createCompany(`TC${randomUUID().slice(0, 6).toUpperCase()}`);
    const treeSvc = issueTreeControlService(db);

    const chain: Array<Awaited<ReturnType<typeof createIssue>>> = [];
    for (let i = 0; i < 6; i++) {
      chain.push(
        await createIssue(companyId, {
          parentId: i === 0 ? null : chain[i - 1]!.id,
          title: `Node ${i}`,
        }),
      );
    }
    const root = chain[0]!;
    const mid = chain[3]!;
    const leaf = chain[5]!;

    const rootHold = await treeSvc.createHold(companyId, root.id, {
      mode: "pause",
      reason: "root pause",
      actor: { actorType: "user", actorId: "u-1", userId: "u-1" },
    });

    const singleWalk = await captureClientQueries(db, () =>
      treeSvc.getActivePauseHoldGate(companyId, leaf.id),
    );
    expect(singleWalk.queries).toHaveLength(1);
    expect(singleWalk.queries[0]!.query.toLowerCase()).toContain("with recursive");
    expect(singleWalk.result).toEqual({
      holdId: rootHold.hold.id,
      rootIssueId: root.id,
      issueId: leaf.id,
      isRoot: false,
      mode: "pause",
      reason: "root pause",
      releasePolicy: { strategy: "manual" },
    });

    // Adding a closer pause hold on `mid` must win over `root` (nearest-ancestor precedence).
    const midHold = await treeSvc.createHold(companyId, mid.id, {
      mode: "pause",
      reason: "mid pause",
      actor: { actorType: "user", actorId: "u-1", userId: "u-1" },
    });
    const nearestWalk = await captureClientQueries(db, () =>
      treeSvc.getActivePauseHoldGate(companyId, leaf.id),
    );
    expect(nearestWalk.queries).toHaveLength(1);
    expect(nearestWalk.result).toMatchObject({
      holdId: midHold.hold.id,
      rootIssueId: mid.id,
      issueId: leaf.id,
      isRoot: false,
      reason: "mid pause",
    });

    const rootSelf = await treeSvc.getActivePauseHoldGate(companyId, mid.id);
    expect(rootSelf).toMatchObject({
      holdId: midHold.hold.id,
      rootIssueId: mid.id,
      issueId: mid.id,
      isRoot: true,
    });

    // Overlapping pause holds on the same root select the newest hold (matching prior Map last-write-wins semantics).
    const newerMidHold = await treeSvc.createHold(companyId, mid.id, {
      mode: "pause",
      reason: "newer mid pause",
      actor: { actorType: "user", actorId: "u-1", userId: "u-1" },
    });
    expect(await treeSvc.getActivePauseHoldGate(companyId, leaf.id)).toMatchObject({
      holdId: newerMidHold.hold.id,
      rootIssueId: mid.id,
      issueId: leaf.id,
      reason: "newer mid pause",
    });
  });

  it("terminates safely on parent cycles, enforces company isolation, and caps depth at 100", async () => {
    const companyId = await createCompany(`CY${randomUUID().slice(0, 6).toUpperCase()}`);
    const otherCompanyId = await createCompany(`OT${randomUUID().slice(0, 6).toUpperCase()}`);
    const treeSvc = issueTreeControlService(db);

    const a = await createIssue(companyId, { title: "Cycle A" });
    const b = await createIssue(companyId, { parentId: a.id, title: "Cycle B" });
    await db.update(issues).set({ parentId: b.id }).where(eq(issues.id, a.id));

    const cycleRes = await captureClientQueries(db, () =>
      treeSvc.getActivePauseHoldGate(companyId, a.id),
    );
    expect(cycleRes.queries).toHaveLength(1);
    expect(cycleRes.result).toBeNull();

    // Cross-company hold must never leak.
    const otherRoot = await createIssue(otherCompanyId, { title: "Other root" });
    await treeSvc.createHold(otherCompanyId, otherRoot.id, {
      mode: "pause",
      reason: "other company",
      actor: { actorType: "user", actorId: "u-1", userId: "u-1" },
    });
    expect(await treeSvc.getActivePauseHoldGate(companyId, otherRoot.id)).toBeNull();

    // Depth cap: 101-node chain (depth 1..101). Hold on node[0]:
    // node[99] is at depth 100 (included), node[100] is at depth 101 (excluded by cap).
    let prevId: string | null = null;
    const nodes: string[] = [];
    for (let i = 0; i < 101; i++) {
      const row = await createIssue(companyId, { parentId: prevId, title: `Depth ${i}` });
      nodes.push(row.id);
      prevId = row.id;
    }
    await treeSvc.createHold(companyId, nodes[0]!, {
      mode: "pause",
      reason: "deep root",
      actor: { actorType: "user", actorId: "u-1", userId: "u-1" },
    });
    expect(await treeSvc.getActivePauseHoldGate(companyId, nodes[99]!)).toMatchObject({
      rootIssueId: nodes[0],
      isRoot: false,
    });
    expect(await treeSvc.getActivePauseHoldGate(companyId, nodes[100]!)).toBeNull();
  });

  it("serves GET /issues/:id/tree-control/state via scalar UUID/identifier lookup without label hydration and enforces ACL", async () => {
    const prefix = "TREE";
    const companyId = await createCompany(prefix);
    const otherCompanyId = await createCompany("OTHER");
    const treeSvc = issueTreeControlService(db);

    const root = await createIssue(companyId, { identifier: `${prefix}-1`, title: "Root" });
    const child = await createIssue(companyId, {
      parentId: root.id,
      identifier: `${prefix}-2`,
      title: "Child",
    });
    const hold = await treeSvc.createHold(companyId, root.id, {
      mode: "pause",
      reason: "route check",
      actor: { actorType: "user", actorId: "u-1", userId: "u-1" },
    });

    const app = createApp({
      type: "board",
      userId: "u-1",
      companyIds: [companyId],
      source: "session",
      isInstanceAdmin: true,
    });

    // Lookup by identifier (case-insensitive) must not cast to uuid or hydrate labels.
    const byIdentifier = await captureClientQueries(db, () =>
      request(app).get(`/api/issues/${prefix.toLowerCase()}-2/tree-control/state`),
    );
    expect(byIdentifier.result.status).toBe(200);
    expect(byIdentifier.result.body.activePauseHold).toMatchObject({
      holdId: hold.hold.id,
      rootIssueId: root.id,
      issueId: child.id,
      isRoot: false,
    });
    expect(
      byIdentifier.queries.some((q) => q.query.toLowerCase().includes("issue_labels")),
    ).toBe(false);

    // Lookup by canonical UUID works identically.
    const byUuid = await request(app).get(`/api/issues/${child.id}/tree-control/state`);
    expect(byUuid.status).toBe(200);
    expect(byUuid.body.activePauseHold?.holdId).toBe(hold.hold.id);

    // Invalid non-UUID ref returns 404 cleanly (no 500 uuid cast error).
    const invalidRef = await request(app).get("/api/issues/not-a-valid-ref-!!!/tree-control/state");
    expect(invalidRef.status).toBe(404);

    // Cross-company actor receives 404.
    const foreignApp = createApp({
      type: "board",
      userId: "u-2",
      companyIds: [otherCompanyId],
      source: "session",
      isInstanceAdmin: false,
    });
    const denied = await request(foreignApp).get(`/api/issues/${child.id}/tree-control/state`);
    expect(denied.status).toBe(404);
  });
});
