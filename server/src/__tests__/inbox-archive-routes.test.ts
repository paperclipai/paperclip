import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueComments,
  issueInboxArchives,
  issues,
  principalPermissionGrants,
  userInboxAgentPolicies,
} from "@paperclipai/db";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { errorHandler } from "../middleware/index.js";
import { issueRoutes } from "../routes/issues.js";
import { issueService } from "../services/issues.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("inbox archive routes", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-inbox-archive-routes-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueComments);
    await db.delete(issueInboxArchives);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(userInboxAgentPolicies);
    await db.delete(principalPermissionGrants);
    await db.delete(companyMemberships);
    await db.delete(agents);
    await db.delete(companies);
    await db.delete(authUsers);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  function appFor(actor: Express.Request["actor"]) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = actor;
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return app;
  }

  async function seed(input: { lowTrust?: boolean } = {}) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    const responsibleUserId = `user-${randomUUID()}`;
    const targetUserId = `user-${randomUUID()}`;
    const now = new Date();
    await db.insert(companies).values({
      id: companyId,
      name: `Inbox ${companyId}`,
      issuePrefix: `IA${companyId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(authUsers).values([
      {
        id: responsibleUserId,
        name: "Responsible",
        email: `${responsibleUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: targetUserId,
        name: "Target",
        email: `${targetUserId}@example.com`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await db.insert(companyMemberships).values([
      {
        companyId,
        principalType: "user",
        principalId: responsibleUserId,
        status: "active",
        membershipRole: "operator",
      },
      {
        companyId,
        principalType: "user",
        principalId: targetUserId,
        status: "active",
        membershipRole: "operator",
      },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "InboxAgent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: input.lowTrust
        ? {
            trustPreset: LOW_TRUST_REVIEW_PRESET,
            authorizationPolicy: {
              trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, companyId },
            },
          }
        : {},
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "assignment",
      responsibleUserId,
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Archive me",
      status: "todo",
      priority: "medium",
      createdByUserId: responsibleUserId,
    });
    return { companyId, agentId, runId, issueId, responsibleUserId, targetUserId };
  }

  function agentActor(seeded: Awaited<ReturnType<typeof seed>>): Express.Request["actor"] {
    return {
      type: "agent",
      source: "agent_jwt",
      agentId: seeded.agentId,
      companyId: seeded.companyId,
      runId: seeded.runId,
      onBehalfOfUserId: seeded.responsibleUserId,
      onBehalfOfMemberships: [{
        companyId: seeded.companyId,
        membershipRole: "operator",
        status: "active",
      }],
    };
  }

  it("preserves board idempotency and returns the resolved user", async () => {
    const seeded = await seed();
    const app = appFor({
      type: "board",
      source: "session",
      userId: seeded.responsibleUserId,
      companyIds: [seeded.companyId],
      memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: false,
    });

    const first = await request(app).post(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).expect(200);
    const second = await request(app).post(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).expect(200);
    expect(first.body).toMatchObject({ userId: seeded.responsibleUserId, archivedByActorType: "user" });
    expect(second.body.id).toBe(first.body.id);
    expect(await db.select().from(issueInboxArchives)).toHaveLength(1);

    await request(app).delete(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).expect(200);
    await request(app)
      .delete(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({})
      .expect(200)
      .expect(({ body }) => expect(body).toEqual({ ok: true, userId: seeded.responsibleUserId }));
  });

  it("lists active archives for the signed-in person and keeps them in All tasks", async () => {
    const seeded = await seed();
    const boardApp = (userId: string) => appFor({
      type: "board",
      source: "session",
      userId,
      companyIds: [seeded.companyId],
      memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: false,
    });
    const app = boardApp(seeded.responsibleUserId);
    const peer = boardApp(seeded.targetUserId);
    const path = `/api/companies/${seeded.companyId}/issues`;
    const list = (viewer: ReturnType<typeof boardApp>, inboxArchive: string) =>
      request(viewer).get(path).query({ view: "index", inboxArchive }).expect(200);

    expect((await list(app, "archived")).body).toEqual([]);
    await request(app).post(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).expect(200);
    expect((await list(app, "archived")).body).toMatchObject([{ id: seeded.issueId, isArchivedForMe: true }]);
    expect((await list(app, "include")).body).toMatchObject([{ id: seeded.issueId, status: "todo", isArchivedForMe: true }]);
    expect((await list(peer, "archived")).body).toEqual([]);
    expect((await list(peer, "include")).body).toMatchObject([{ id: seeded.issueId, isArchivedForMe: false }]);

    await request(app).delete(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).expect(200);
    expect((await list(app, "archived")).body).toEqual([]);

    await request(app).post(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).expect(200);
    await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      authorUserId: seeded.targetUserId,
      body: "New reply",
      createdAt: new Date(Date.now() + 10_000),
    });
    expect((await list(app, "archived")).body).toEqual([]);
    expect((await list(app, "include")).body).toMatchObject([{ id: seeded.issueId, isArchivedForMe: false }]);
    await request(appFor(agentActor(seeded))).get(path).query({ view: "index", inboxArchive: "archived" }).expect(403);
  });

  function responsibleUserApp(seeded: Awaited<ReturnType<typeof seed>>) {
    return appFor({
      type: "board",
      source: "session",
      userId: seeded.responsibleUserId,
      companyIds: [seeded.companyId],
      memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: false,
    });
  }

  async function waitForBlockedWriter(pid: number) {
    await expect.poll(async () => {
      const blocked = await db.execute(sql`
        select 1 from pg_stat_activity
        where datname = current_database() and ${pid} = any(pg_blocking_pids(pid))
      `);
      return blocked.length;
    }, { timeout: 3_000 }).toBeGreaterThan(0);
  }

  it.each(["return=representation", "return=minimal"])("rejects a stale completion after a reopen (%s)", async (prefer) => {
    const seeded = await seed();
    const app = responsibleUserApp(seeded);
    const svc = issueService(db);
    const complete = () => request(app)
      .patch(`/api/issues/${seeded.issueId}`)
      .set("Prefer", prefer)
      .send({ status: "done" });
    await db.update(issues).set({ status: "done", completedAt: new Date() }).where(eq(issues.id, seeded.issueId));

    await complete().expect(200);
    let pending: Promise<number> | undefined;
    let status: number | undefined;
    try {
      await db.transaction(async (tx) => {
        await svc.update(seeded.issueId, { status: "todo", actorUserId: seeded.responsibleUserId }, tx);
        const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        pending = complete().then((response) => response.status);
        await waitForBlockedWriter(pid);
      });
    } finally {
      status = await pending;
    }
    expect(status).toBe(409);
    expect((await svc.getById(seeded.issueId))?.status).toBe("todo");
    expect(await db.select().from(issueInboxArchives)).toHaveLength(0);

    await complete().expect(200);
    expect(await db.select().from(issueInboxArchives)).toHaveLength(1);
  });

  it.each([false, true])("allows manual archive during human completion (existing archive: %s)", async (alreadyArchived) => {
    const seeded = await seed();
    const svc = issueService(db);
    if (alreadyArchived) {
      await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId);
    }
    const app = responsibleUserApp(seeded);
    let manualArchive: Promise<{ status: number }> | undefined;
    let completed: Awaited<ReturnType<typeof svc.update>>;
    let manualStatus: number | undefined;
    try {
      completed = await db.transaction(async (tx) => {
        await tx.execute(sql`set local statement_timeout = '5s'`);
        // Human completion locks the issue before it writes the archive.
        await tx.select({ id: issues.id }).from(issues).where(eq(issues.id, seeded.issueId)).for("update");
        const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        manualArchive = request(app).post(`/api/issues/${seeded.issueId}/inbox-archive`).send({}).then((response) => response);
        await waitForBlockedWriter(pid);

        // The manual request is now waiting on our parent row. Previously it
        // already owned the archive insert, so this completion formed a cycle.
        return svc.update(seeded.issueId, {
          status: "done",
          actorUserId: seeded.responsibleUserId,
          companyGuard: seeded.companyId,
        }, tx, []);
      });
    } finally {
      // Do not leave an in-flight route writing into the next test's fixture.
      if (manualArchive) manualStatus = (await manualArchive).status;
    }
    expect(manualStatus).toBe(200);
    expect(completed!.status).toBe("done");
    const archives = await db.select().from(issueInboxArchives);
    expect(archives).toHaveLength(1);
    expect(archives[0]).toMatchObject({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      userId: seeded.responsibleUserId,
      archivedByActorType: "user",
      archivedByAgentId: null,
      archivedByRunId: null,
    });
    const audits = await db.select().from(activityLog).where(eq(activityLog.action, "issue.inbox_archived"));
    expect(audits).toHaveLength(2);
    expect(audits.some((audit) => audit.details?.source === "issue_status_done")).toBe(true);
    expect(archives[0].archivedAt.getTime()).toBeGreaterThanOrEqual(completed!.completedAt!.getTime());
    // The status route records this activity after the completion transaction.
    await db.insert(activityLog).values({
      companyId: seeded.companyId,
      actorType: "user",
      actorId: seeded.responsibleUserId,
      action: "issue.updated",
      entityType: "issue",
      entityId: seeded.issueId,
      details: { status: "done", _previous: { status: "todo" } },
    });
    await request(app).get(`/api/companies/${seeded.companyId}/issues`)
      .query({ touchedByUserId: seeded.responsibleUserId, inboxArchivedByUserId: seeded.responsibleUserId, status: "done" })
      .expect(200)
      .expect(({ body }) => expect(body.map((issue: { id: string }) => issue.id)).not.toContain(seeded.issueId));
  });

  it("keeps caller rollback atomic without blocking a different user's archive", async () => {
    const seeded = await seed();
    const svc = issueService(db);
    const rollback = new Error("Roll back the first user's archive");
    await expect(db.transaction(async (tx) => {
      await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId, new Date(), undefined, tx);
      // An exclusive parent lock would unnecessarily serialize these users.
      await db.transaction(async (otherTx) => {
        await otherTx.execute(sql`set local statement_timeout = '3s'`);
        await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.targetUserId, new Date(), undefined, otherTx);
      });
      throw rollback;
    })).rejects.toBe(rollback);
    const archives = await db.select().from(issueInboxArchives);
    expect(archives).toHaveLength(1);
    expect(archives[0].userId).toBe(seeded.targetUserId);
  });

  it.each([-1, 0, 1])("keeps the newest archive time and matching attribution (offset: %s)", async (offset) => {
    const seeded = await seed();
    const svc = issueService(db);
    const firstTime = new Date("2000-01-02T00:00:00.000Z");
    const nextTime = new Date(firstTime.getTime() + offset * 1_000);
    const first = await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId, firstTime, {
      archivedByActorType: "agent",
      archivedByAgentId: seeded.agentId,
      archivedByRunId: seeded.runId,
    });
    const next = await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId, nextTime);
    expect(next.id).toBe(first.id);
    expect(next).toMatchObject(offset < 0 ? first : {
      archivedAt: nextTime,
      archivedByActorType: "user",
      archivedByAgentId: null,
      archivedByRunId: null,
    });
    expect(await db.select().from(issueInboxArchives)).toEqual([next]);

    await svc.unarchiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId);
    const afterUndo = await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId, nextTime);
    expect(afterUndo).toMatchObject({ archivedAt: nextTime, archivedByActorType: "user" });
    expect(afterUndo.id).not.toBe(first.id);
  });

  it("holds the issue company stable until its archive transaction ends", async () => {
    const seeded = await seed();
    const otherCompany = await seed();
    const svc = issueService(db);
    let move: Promise<unknown> | undefined;
    try {
      await db.transaction(async (tx) => {
        await svc.archiveInbox(seeded.companyId, seeded.issueId, seeded.responsibleUserId, new Date(), undefined, tx);
        const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
        move = db.update(issues).set({ companyId: otherCompany.companyId })
          .where(eq(issues.id, seeded.issueId)).then((rows) => rows);
        await waitForBlockedWriter(pid);
        const [stillOwned] = await tx.select().from(issues).where(eq(issues.id, seeded.issueId));
        expect(stillOwned.companyId).toBe(seeded.companyId);
      });
    } finally {
      await move;
    }
    const [moved] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(moved.companyId).toBe(otherCompany.companyId);
  });

  it("rejects missing and cross-company issues before archiving", async () => {
    const seeded = await seed();
    const svc = issueService(db);
    const otherCompany = await seed();
    for (const [companyId, issueId] of [
      [otherCompany.companyId, seeded.issueId],
      [seeded.companyId, randomUUID()],
    ]) {
      await expect(svc.archiveInbox(companyId, issueId, seeded.responsibleUserId))
        .rejects.toMatchObject({ status: 404, message: "Issue not found" });
    }
    expect(await db.select().from(issueInboxArchives)).toHaveLength(0);
  });

  it("silently archives an issue for the board user who moves it to done", async () => {
    const seeded = await seed();
    const app = appFor({
      type: "board",
      source: "session",
      userId: seeded.responsibleUserId,
      companyIds: [seeded.companyId],
      memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: false,
    });

    await request(app)
      .patch(`/api/issues/${seeded.issueId}`)
      .send({ status: "done" })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ id: seeded.issueId, status: "done" }));

    const [archive] = await db
      .select()
      .from(issueInboxArchives)
      .where(eq(issueInboxArchives.issueId, seeded.issueId));
    expect(archive).toMatchObject({
      issueId: seeded.issueId,
      userId: seeded.responsibleUserId,
      archivedByActorType: "user",
      archivedByAgentId: null,
      archivedByRunId: null,
    });

    const [archiveAudit] = await db
      .select()
      .from(activityLog)
      .where(eq(activityLog.action, "issue.inbox_archived"));
    expect(archiveAudit).toMatchObject({
      actorType: "user",
      actorId: seeded.responsibleUserId,
      entityId: seeded.issueId,
      details: {
        userId: seeded.responsibleUserId,
        targetResolvedFrom: "responsible_user",
        source: "issue_status_done",
      },
    });

    await request(app)
      .get(`/api/companies/${seeded.companyId}/issues`)
      .query({
        touchedByUserId: seeded.responsibleUserId,
        inboxArchivedByUserId: seeded.responsibleUserId,
        status: "backlog,todo,in_progress,in_review,blocked,done",
      })
      .expect(200)
      .expect(({ body }) => expect(body.map((issue: { id: string }) => issue.id)).not.toContain(seeded.issueId));
  });

  it("rolls back completion when the inbox archive audit cannot be written", async () => {
    const seeded = await seed();
    const liveEvents: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(seeded.companyId, (event) => liveEvents.push(event));
    const app = appFor({
      type: "board",
      source: "session",
      userId: seeded.responsibleUserId,
      companyIds: [seeded.companyId],
      memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: false,
    });

    await db.execute(sql`
      alter table activity_log
      add constraint reject_done_inbox_archive_audit
      check (action <> 'issue.inbox_archived')
    `);
    try {
      await request(app)
        .patch(`/api/issues/${seeded.issueId}`)
        .send({ status: "done" })
        .expect(500);
      expect(liveEvents).not.toContainEqual(expect.objectContaining({
        type: "activity.logged",
        payload: expect.objectContaining({ action: "issue.inbox_archived" }),
      }));
    } finally {
      unsubscribe();
      await db.execute(sql`
        alter table activity_log
        drop constraint reject_done_inbox_archive_audit
      `);
    }

    const [issue] = await db.select().from(issues).where(eq(issues.id, seeded.issueId));
    expect(issue.status).toBe("todo");
    expect(await db.select().from(issueInboxArchives)).toHaveLength(0);
  });

  it("does not archive a responsible user's inbox when an agent moves an issue to done", async () => {
    const seeded = await seed();

    await request(appFor(agentActor(seeded)))
      .patch(`/api/issues/${seeded.issueId}`)
      .send({ status: "done" })
      .expect(200);

    expect(await db.select().from(issueInboxArchives)).toHaveLength(0);
  });

  it("archives for the responsible user with agent/run attribution and resurfaces after new activity", async () => {
    const seeded = await seed();
    const app = appFor(agentActor(seeded));

    await request(app)
      .post(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({})
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({
        userId: seeded.responsibleUserId,
        archivedByActorType: "agent",
        archivedByAgentId: seeded.agentId,
        archivedByRunId: seeded.runId,
      }));

    const [audit] = await db.select().from(activityLog);
    expect(audit).toMatchObject({
      action: "issue.inbox_archived",
      actorType: "agent",
      agentId: seeded.agentId,
      runId: seeded.runId,
      details: {
        userId: seeded.responsibleUserId,
        targetResolvedFrom: "responsible_user",
        policyMode: "open",
      },
    });

    const archivedList = await request(app)
      .get(`/api/companies/${seeded.companyId}/issues`)
      .query({ touchedByUserId: seeded.responsibleUserId })
      .expect(200);
    expect(archivedList.body[0]).toMatchObject({
      id: seeded.issueId,
      archivedByActorType: "agent",
      archivedByAgentId: seeded.agentId,
      archivedByRunId: seeded.runId,
    });

    const boardApp = appFor({
      type: "board",
      source: "session",
      userId: seeded.responsibleUserId,
      companyIds: [seeded.companyId],
      memberships: [{ companyId: seeded.companyId, membershipRole: "operator", status: "active" }],
      isInstanceAdmin: false,
    });
    await request(boardApp)
      .get(`/api/issues/${seeded.issueId}`)
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({
        id: seeded.issueId,
        archivedAt: expect.any(String),
        archivedByActorType: "agent",
        archivedByAgentId: seeded.agentId,
        archivedByRunId: seeded.runId,
      }));

    await db.insert(issueComments).values({
      companyId: seeded.companyId,
      issueId: seeded.issueId,
      authorUserId: seeded.targetUserId,
      body: "New work arrived",
      createdAt: new Date(Date.now() + 1000),
      updatedAt: new Date(Date.now() + 1000),
    });
    const resurfaced = await request(app)
      .get(`/api/companies/${seeded.companyId}/issues`)
      .query({
        touchedByUserId: seeded.responsibleUserId,
        inboxArchivedByUserId: seeded.responsibleUserId,
      })
      .expect(200);
    expect(resurfaced.body[0]).toMatchObject({ id: seeded.issueId });
    expect(resurfaced.body[0].archivedByAgentId).toBeUndefined();
    await request(boardApp)
      .get(`/api/issues/${seeded.issueId}`)
      .expect(200)
      .expect(({ body }) => expect(body.archivedByAgentId).toBeUndefined());
  });

  it("returns stable typed denials for unresolved, disabled, allowlist, and low-trust actors", async () => {
    const unresolved = await seed();
    const unresolvedActor = agentActor(unresolved);
    unresolvedActor.onBehalfOfUserId = null;
    unresolvedActor.onBehalfOfMemberships = [];
    await request(appFor(unresolvedActor))
      .post(`/api/issues/${unresolved.issueId}/inbox-archive`)
      .send({})
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_target_user_unresolved"));

    const disabled = await seed();
    await db.insert(userInboxAgentPolicies).values({
      companyId: disabled.companyId,
      userId: disabled.responsibleUserId,
      mode: "disabled",
    });
    await request(appFor(agentActor(disabled)))
      .post(`/api/issues/${disabled.issueId}/inbox-archive`)
      .send({})
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_management_disabled"));

    const allowlist = await seed();
    await db.insert(userInboxAgentPolicies).values({
      companyId: allowlist.companyId,
      userId: allowlist.responsibleUserId,
      mode: "allowlist",
      allowedAgentIds: [],
    });
    await request(appFor(agentActor(allowlist)))
      .post(`/api/issues/${allowlist.issueId}/inbox-archive`)
      .send({})
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_agent_not_allowed"));
    await db
      .update(userInboxAgentPolicies)
      .set({ allowedAgentIds: [allowlist.agentId] })
      .where(eq(userInboxAgentPolicies.companyId, allowlist.companyId));
    await request(appFor(agentActor(allowlist)))
      .post(`/api/issues/${allowlist.issueId}/inbox-archive`)
      .send({})
      .expect(200);

    const lowTrust = await seed({ lowTrust: true });
    await request(appFor(agentActor(lowTrust)))
      .post(`/api/issues/${lowTrust.issueId}/inbox-archive`)
      .send({})
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_agent_not_allowed"));
  });

  it("requires a scoped grant for cross-user archive and unarchive", async () => {
    const seeded = await seed();
    const app = appFor(agentActor(seeded));

    await request(app)
      .post(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({ userId: seeded.targetUserId })
      .expect(403)
      .expect(({ body }) => expect(body.code).toBe("inbox_cross_user_grant_required"));

    await db.insert(companyMemberships).values({
      companyId: seeded.companyId,
      principalType: "agent",
      principalId: seeded.agentId,
      status: "active",
      membershipRole: "member",
    });
    await db.insert(principalPermissionGrants).values({
      companyId: seeded.companyId,
      principalType: "agent",
      principalId: seeded.agentId,
      permissionKey: "inbox:manage",
      scope: { userIds: [seeded.targetUserId] },
    });
    await db.insert(userInboxAgentPolicies).values({
      companyId: seeded.companyId,
      userId: seeded.targetUserId,
      mode: "disabled",
    });

    await request(app)
      .post(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({ userId: seeded.targetUserId })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ userId: seeded.targetUserId }));
    await request(app)
      .delete(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({ userId: seeded.targetUserId })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ userId: seeded.targetUserId }));

    const auditRows = await db.select().from(activityLog);
    expect(auditRows.find((row) => row.action === "issue.inbox_unarchived")).toMatchObject({
      actorType: "agent",
      agentId: seeded.agentId,
      runId: seeded.runId,
    });
    expect(auditRows.map((row) => row.details)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        userId: seeded.targetUserId,
        targetResolvedFrom: "explicit",
        policyMode: "grant_override",
      }),
    ]));
  });

  it("honors the target user's allowlist for explicit archive and unarchive", async () => {
    const seeded = await seed();
    const app = appFor(agentActor(seeded));
    await db.insert(userInboxAgentPolicies).values({
      companyId: seeded.companyId,
      userId: seeded.targetUserId,
      mode: "allowlist",
      allowedAgentIds: [seeded.agentId],
    });

    await request(app)
      .post(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({ userId: seeded.targetUserId })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ userId: seeded.targetUserId }));
    await request(app)
      .delete(`/api/issues/${seeded.issueId}/inbox-archive`)
      .send({ userId: seeded.targetUserId })
      .expect(200)
      .expect(({ body }) => expect(body).toMatchObject({ userId: seeded.targetUserId }));

    const auditRows = await db.select().from(activityLog);
    expect(auditRows.map((row) => row.details)).toEqual(expect.arrayContaining([
      expect.objectContaining({
        userId: seeded.targetUserId,
        targetResolvedFrom: "explicit",
        policyMode: "allowlist",
      }),
    ]));
  });
});
