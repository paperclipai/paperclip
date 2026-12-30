import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { activityLog, companyMemberships, issues, projects, userRecentTasks } from "@paperclipai/db";
import { RECENT_TASKS_MAX_ENTRIES } from "@paperclipai/shared";
import { recentTaskRoutes } from "../routes/recent-tasks.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import {
  describeEmbeddedPostgres,
  routeApp,
  seedCompanyWithBoardAccess,
  useEmbeddedPostgres,
  type BoardActor,
} from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("server-side Recents", () => {
  const ctx = useEmbeddedPostgres("paperclip-recent-tasks-");
  const oldPrivacy = process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
  beforeAll(() => { process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = "enforce"; });
  afterAll(() => {
    if (oldPrivacy === undefined) delete process.env.PAPERCLIP_ISSUE_PRIVACY_MODE;
    else process.env.PAPERCLIP_ISSUE_PRIVACY_MODE = oldPrivacy;
  });

  async function fixture() {
    const company = await seedCompanyWithBoardAccess(ctx.db, "Recents");
    const rows = await ctx.db.insert(issues).values(
      ["One", "Two", "Three"].map((title) => ({ companyId: company.companyId, title, status: "todo" })),
    ).returning();
    return { ...company, rows };
  }
  const url = (companyId: string) => `/api/companies/${companyId}/recent-tasks/me`;
  const app = (actor: BoardActor) => routeApp(ctx.db, actor, recentTaskRoutes);

  it("shares one list across clients of the same person, newest first", async () => {
    const f = await fixture();
    const [one, two] = f.rows;
    // Two separate clients of the same account.
    const laptop = app(f.actor);
    const phone = app(f.actor);

    expect((await request(laptop).post(url(f.companyId)).send({ issueId: one!.id })).status).toBe(200);
    expect((await request(phone).post(url(f.companyId)).send({ issueId: two!.id })).status).toBe(200);

    const fromLaptop = await request(laptop).get(url(f.companyId));
    const fromPhone = await request(phone).get(url(f.companyId));
    expect(fromLaptop.status).toBe(200);
    expect(fromLaptop.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([two!.id, one!.id]);
    expect(fromPhone.body).toEqual(fromLaptop.body);

    // Touching an older task on one client moves it to the top on every client.
    await request(phone).post(url(f.companyId)).send({ issueId: one!.id, touch: true });
    const after = await request(laptop).get(url(f.companyId));
    expect(after.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([one!.id, two!.id]);
  });

  it("places a passive task by its last update and never moves an existing one", async () => {
    const f = await fixture();
    const [one, two, three] = f.rows;
    const client = app(f.actor);
    await request(client).post(url(f.companyId)).send({ issueId: one!.id, touch: true });
    await request(client).post(url(f.companyId)).send({ issueId: two!.id, touch: true });
    const list = async () => (await request(client).get(url(f.companyId))).body.entries
      .map((entry: { issueId: string }) => entry.issueId);
    const [twoAt, oneAt] = (await request(client).get(url(f.companyId))).body.entries
      .map((entry: { recordedAt: string }) => new Date(entry.recordedAt).getTime());

    // Last updated between the two visits: it slots in between, not at the top.
    await ctx.db.update(issues).set({ updatedAt: new Date((oneAt + twoAt) / 2) }).where(eq(issues.id, three!.id));
    const seeded = await request(client).post(url(f.companyId)).send({ issueId: three!.id, touch: false });
    expect(seeded.body.entry.issueId).toBe(three!.id);
    expect(await list()).toEqual([two!.id, three!.id, one!.id]);

    // Opening an existing task passively keeps the order.
    const repeated = await request(client).post(url(f.companyId)).send({ issueId: one!.id, touch: false });
    expect(repeated.body.entry).toBeNull();
    expect(await list()).toEqual([two!.id, three!.id, one!.id]);
  });

  it("adds a passive task updated before all history at the bottom", async () => {
    const f = await fixture();
    const [one, two] = f.rows;
    const client = app(f.actor);
    await ctx.db.update(issues).set({ updatedAt: new Date(1_000) }).where(eq(issues.id, two!.id));
    await request(client).post(url(f.companyId)).send({ issueId: one!.id, touch: true });
    await request(client).post(url(f.companyId)).send({ issueId: two!.id, touch: false });
    const list = await request(client).get(url(f.companyId));
    expect(list.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([one!.id, two!.id]);
  });

  it("keeps Recents personal and company-scoped", async () => {
    const f = await fixture();
    const other = await fixture();
    const [one] = f.rows;
    await request(app(f.actor)).post(url(f.companyId)).send({ issueId: one!.id });

    // Another member of the same company has their own list.
    const teammateId = `user-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId: f.companyId, principalType: "user", principalId: teammateId, status: "active", membershipRole: "owner", updatedAt: new Date(),
    });
    const teammate: BoardActor = { ...f.actor, userId: teammateId };
    expect((await request(app(teammate)).get(url(f.companyId))).body.entries).toEqual([]);

    // A task from another company cannot be recorded, and the other company is not readable.
    const foreign = await request(app(f.actor)).post(url(f.companyId)).send({ issueId: other.rows[0]!.id });
    expect(foreign.status).toBe(404);
    expect((await request(app(f.actor)).get(url(other.companyId))).status).toBe(403);

    // A read-only viewer still keeps their own Recents.
    const viewerId = `user-${randomUUID()}`;
    await ctx.db.insert(companyMemberships).values({
      companyId: f.companyId, principalType: "user", principalId: viewerId, status: "active", membershipRole: "viewer", updatedAt: new Date(),
    });
    const viewer: BoardActor = { ...f.actor, userId: viewerId, memberships: [{ companyId: f.companyId, membershipRole: "viewer", status: "active" }] };
    expect((await request(app(viewer)).post(url(f.companyId)).send({ issueId: one!.id })).status).toBe(200);
    expect((await request(app(viewer)).get(url(f.companyId))).body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([one!.id]);
    // A suspended member cannot change Recents.
    const suspended: BoardActor = { ...f.actor, memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "suspended" }] };
    expect((await request(app(suspended)).post(url(f.companyId)).send({ issueId: one!.id })).status).toBe(403);

    // Agents have no personal Recents.
    const agentApp = routeApp(ctx.db, { type: "agent", agentId: randomUUID(), companyId: f.companyId } as never, recentTaskRoutes);
    expect((await request(agentApp).get(url(f.companyId))).status).toBe(403);
  });

  it("never stores, returns, or confirms a task the caller cannot read", async () => {
    const f = await fixture();
    const privateId = randomUUID();
    await ctx.db.insert(issues).values({
      id: privateId, companyId: f.companyId, title: "Private", visibility: "private", privacyRootIssueId: privateId,
      responsibleUserId: "someone-else", createdByUserId: "someone-else",
    });
    const client = app(f.actor);
    // The same 404 as a task that does not exist.
    const privateRes = await request(client).post(url(f.companyId)).send({ issueId: privateId });
    const missingRes = await request(client).post(url(f.companyId)).send({ issueId: randomUUID() });
    expect(privateRes.status).toBe(404);
    expect(privateRes.body).toEqual(missingRes.body);

    const imported = await request(client).post(`${url(f.companyId)}/import`).send({
      entries: [
        { issueId: privateId, recordedAt: new Date(2_000).toISOString() },
        { issueId: f.rows[0]!.id, recordedAt: new Date(1_000).toISOString() },
      ],
    });
    expect(imported.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([f.rows[0]!.id]);

    // A row that becomes unreadable later is not returned.
    await ctx.db.insert(userRecentTasks).values({ companyId: f.companyId, userId: f.userId, issueId: privateId, recordedAt: new Date() });
    const list = await request(client).get(url(f.companyId));
    expect(list.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([f.rows[0]!.id]);
  });

  it("removes a task, logs each change, and tells only the owner's clients to refresh", async () => {
    const f = await fixture();
    const [one] = f.rows;
    const events: Array<{ type: string; payload: Record<string, unknown> }> = [];
    const unsubscribe = subscribeCompanyLiveEvents(f.companyId, (event) => events.push(event as never));
    try {
      await request(app(f.actor)).post(`${url(f.companyId)}?clientMutationId=mut-record-01`).send({ issueId: one!.id });
      const removed = await request(app(f.actor)).delete(`${url(f.companyId)}/${one!.id}?clientMutationId=bad!`);
      expect(removed.status).toBe(204);
      expect((await request(app(f.actor)).get(url(f.companyId))).body.entries).toEqual([]);
      // Removing again changes nothing and logs nothing.
      expect((await request(app(f.actor)).delete(`${url(f.companyId)}/${one!.id}`)).status).toBe(204);
      expect((await request(app(f.actor)).delete(`${url(f.companyId)}/not-a-uuid`)).status).toBe(400);
    } finally {
      unsubscribe();
    }
    const logged = await ctx.db.select({ action: activityLog.action, entityType: activityLog.entityType, details: activityLog.details })
      .from(activityLog).where(eq(activityLog.companyId, f.companyId));
    expect(logged.map((row) => row.action).sort()).toEqual(["recent_tasks.recorded", "recent_tasks.removed"]);
    expect((logged.find((row) => row.action === "recent_tasks.recorded")?.details as { clientMutationId?: string })?.clientMutationId).toBe("mut-record-01");
    expect((logged.find((row) => row.action === "recent_tasks.removed")?.details as { clientMutationId?: string })?.clientMutationId).toBeUndefined();
    // The company feed never names the task someone opened.
    expect(logged.every((row) => row.entityType === "company" && (row.details as { userId?: string }).userId === f.userId)).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(one!.id);
    const published = events.filter((event) => event.type === "activity.logged").map((event) => event.payload.action);
    expect(published).toEqual(["recent_tasks.recorded", "recent_tasks.removed"]);
  });

  it("imports a browser list once, keeps later times, and caps the list", async () => {
    const f = await fixture();
    const [one, two] = f.rows;
    const client = app(f.actor);
    await request(client).post(url(f.companyId)).send({ issueId: one!.id });

    const imported = await request(client).post(`${url(f.companyId)}/import`).send({
      entries: [
        { issueId: one!.id, recordedAt: new Date(1_000).toISOString() },
        { issueId: two!.id, recordedAt: new Date(2_000).toISOString() },
        { issueId: randomUUID(), recordedAt: new Date(3_000).toISOString() },
      ],
    });
    expect(imported.status).toBe(200);
    // The later server time for `one` wins; the unknown task is ignored.
    expect(imported.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([one!.id, two!.id]);

    const many = await ctx.db.insert(issues).values(Array.from({ length: RECENT_TASKS_MAX_ENTRIES }, (_, index) => ({
      companyId: f.companyId, title: `Bulk ${index}`, status: "todo",
    }))).returning({ id: issues.id });
    await request(client).post(`${url(f.companyId)}/import`).send({
      entries: many.map((row, index) => ({ issueId: row.id, recordedAt: new Date(10_000 + index).toISOString() })),
    });
    const stored = await ctx.db.select({ issueId: userRecentTasks.issueId }).from(userRecentTasks)
      .where(and(eq(userRecentTasks.companyId, f.companyId), eq(userRecentTasks.userId, f.userId)));
    expect(stored).toHaveLength(RECENT_TASKS_MAX_ENTRIES);
    // The newest (server-time) entry survives the cap; the oldest import does not.
    const ids = new Set(stored.map((row) => row.issueId));
    expect(ids.has(one!.id)).toBe(true);
    expect(ids.has(two!.id)).toBe(false);
  });

  it("enforces privacy, project visibility, and dashboard conversation ownership in bounded queries with Server-Timing", async () => {
    const f = await fixture();
    const [openTask] = f.rows;
    const otherUserId = `user-${randomUUID()}`;
    const privateProjectId = randomUUID();
    await ctx.db.insert(projects).values({
      id: privateProjectId,
      companyId: f.companyId,
      name: "Private Project",
      status: "in_progress",
      visibility: "private",
    });

    const ownedPrivateId = randomUUID();
    const otherPrivateId = randomUUID();
    const privateProjectTaskId = randomUUID();
    const ownedConvId = randomUUID();
    const otherConvId = randomUUID();
    await ctx.db.insert(issues).values([
      {
        id: ownedPrivateId,
        companyId: f.companyId,
        title: "Owned private",
        visibility: "private",
        privacyRootIssueId: ownedPrivateId,
        responsibleUserId: f.userId,
        createdByUserId: f.userId,
      },
      {
        id: otherPrivateId,
        companyId: f.companyId,
        title: "Other private",
        visibility: "private",
        privacyRootIssueId: otherPrivateId,
        responsibleUserId: otherUserId,
        createdByUserId: otherUserId,
      },
      {
        id: privateProjectTaskId,
        companyId: f.companyId,
        title: "Private project task",
        projectId: privateProjectId,
        visibility: "open",
        responsibleUserId: otherUserId,
        createdByUserId: otherUserId,
      },
      {
        id: ownedConvId,
        companyId: f.companyId,
        title: "Owned dashboard chat",
        originKind: "responsibility_bar",
        responsibleUserId: f.userId,
        createdByUserId: f.userId,
      },
      {
        id: otherConvId,
        companyId: f.companyId,
        title: "Other dashboard chat",
        originKind: "responsibility_bar",
        responsibleUserId: otherUserId,
        createdByUserId: otherUserId,
      },
    ]);

    const now = Date.now();
    await ctx.db.insert(userRecentTasks).values([
      { companyId: f.companyId, userId: f.userId, issueId: openTask!.id, recordedAt: new Date(now - 1000) },
      { companyId: f.companyId, userId: f.userId, issueId: ownedPrivateId, recordedAt: new Date(now - 2000) },
      { companyId: f.companyId, userId: f.userId, issueId: otherPrivateId, recordedAt: new Date(now - 3000) },
      { companyId: f.companyId, userId: f.userId, issueId: privateProjectTaskId, recordedAt: new Date(now - 4000) },
      { companyId: f.companyId, userId: f.userId, issueId: ownedConvId, recordedAt: new Date(now - 5000) },
      { companyId: f.companyId, userId: f.userId, issueId: otherConvId, recordedAt: new Date(now - 6000) },
    ]);

    const statements: string[] = [];
    const loggedDb = drizzle(ctx.db.$client, {
      schema: ctx.db._.fullSchema,
      logger: { logQuery: (query) => statements.push(query) },
    }) as unknown as typeof ctx.db;
    const cloudActor: BoardActor = {
      ...f.actor,
      source: "cloud_tenant",
      memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }],
    };

    const res = await request(routeApp(loggedDb, cloudActor, recentTaskRoutes)).get(url(f.companyId));
    expect(res.status).toBe(200);
    expect(res.headers["server-timing"]).toMatch(/paperclip_recent_tasks;dur=\d+\.\d+/);
    expect(res.body.entries.map((entry: { issueId: string }) => entry.issueId)).toEqual([
      openTask!.id,
      ownedPrivateId,
      ownedConvId,
    ]);
    // 1 query for company_scope:read + 1 single-round-trip CTE/JOIN for readable recent tasks.
    expect(statements.length).toBeLessThanOrEqual(2);
  });
});
