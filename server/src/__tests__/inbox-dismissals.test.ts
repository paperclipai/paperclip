import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  approvals,
  companies,
  createDb,
  heartbeatRuns,
  inboxDismissals,
  invites,
  issues,
  issueComments,
  issueReadStates,
  joinRequests,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { errorHandler } from "../middleware/index.js";
import { inboxDismissalRoutes } from "../routes/inbox-dismissals.js";
import { buildOpenApiSpec } from "../routes/openapi.js";
import { inboxDismissalService } from "../services/inbox-dismissals.ts";
import { sidebarBadgeRoutes } from "../routes/sidebar-badges.js";
import { sidebarBadgeService } from "../services/sidebar-badges.ts";
import { LOW_TRUST_REVIEW_PRESET } from "@paperclipai/shared";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres inbox dismissal tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("inbox dismissals", () => {
  let db!: ReturnType<typeof createDb>;
  let dismissalsSvc!: ReturnType<typeof inboxDismissalService>;
  let badgesSvc!: ReturnType<typeof sidebarBadgeService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-inbox-dismissals-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    if (externalUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
    dismissalsSvc = inboxDismissalService(db);
    badgesSvc = sidebarBadgeService(db);
  }, 20_000);

  afterEach(async () => {
    await db.delete(issueReadStates);
    await db.delete(issueComments);
    await db.delete(issues);
    await db.delete(inboxDismissals);
    await db.delete(joinRequests);
    await db.delete(invites);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(approvals);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it.each([
    { userId: "user-1", expected: 1 },
    { userId: "user-2", expected: 1 },
    { userId: "uninvolved-user", expected: 0 },
    { userId: "local-board", expected: 1 },
    { userId: "user-1", actorType: "agent", expected: 1 },
    { userId: null, actorType: "agent", expected: 0 },
  ])("scopes failed-run badges to $userId (actor=$actorType)", async ({ userId, actorType, expected }) => {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: "PAP" });
    for (const responsibleUserId of ["user-1", "user-2", null]) {
      const agentId = randomUUID();
      await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer", status: "error" });
      await db.insert(heartbeatRuns).values({
        companyId, agentId, responsibleUserId, invocationSource: "manual",
        status: responsibleUserId === "user-2" ? "timed_out" : "failed",
      });
    }
    // Pick the latest run before filtering by user, so a shared agent cannot
    // resurrect this user's older failure after somebody else's success.
    const sharedAgentId = randomUUID();
    await db.insert(agents).values({ id: sharedAgentId, companyId, name: "Shared", role: "engineer" });
    await db.insert(heartbeatRuns).values([
      { companyId, agentId: sharedAgentId, responsibleUserId: "user-1", invocationSource: "manual", status: "failed", createdAt: new Date("2026-03-11T01:00:00Z") },
      { companyId, agentId: sharedAgentId, responsibleUserId: "user-2", invocationSource: "manual", status: "succeeded", createdAt: new Date("2026-03-11T02:00:00Z") },
    ]);
    const app = express();
    app.use((req, _res, next) => {
      req.actor = actorType === "agent"
        ? { type: "agent", source: "agent_jwt", agentId: sharedAgentId, companyId, onBehalfOfUserId: userId, onBehalfOfMemberships: [{ companyId, membershipRole: "member", status: "active" }] }
        : { type: "board", source: userId === "local-board" ? "local_implicit" : "session", userId: userId!, companyIds: [companyId], isInstanceAdmin: true };
      next();
    });
    app.use("/api", sidebarBadgeRoutes(db));
    app.use(errorHandler);
    const response = await request(app).get(`/api/companies/${companyId}/sidebar-badges`).expect(200);
    expect(response.body.failedRuns).toBe(expected);
    expect(response.body.inbox).toBe(expected);
  });

  it("counts only unread Mine tasks without returning their bodies", async () => {
    const companyId = randomUUID(), issueId = randomUUID(), otherId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Badge fixture", issuePrefix: "BADGE" });
    const createdAt = new Date("2026-03-11T01:00:00Z");
    const replyAt = new Date("2026-03-11T02:00:00Z");
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Mine", description: "Large body".repeat(10000), createdByUserId: "local-board", createdAt },
      { id: otherId, companyId, title: "Not mine", createdByUserId: "someone-else", createdAt },
    ]);
    await db.insert(issueComments).values([issueId, otherId].map((id) => ({ companyId, issueId: id, authorType: "user" as const, authorUserId: "someone-else", body: "Reply", createdAt: replyAt })));
    const app = express();
    app.use((req, _res, next) => {
      req.actor = { type: "board", source: "local_implicit", userId: "local-board", companyIds: [companyId], isInstanceAdmin: true };
      next();
    });
    app.use("/api", sidebarBadgeRoutes(db));
    app.use(errorHandler);
    const response = await request(app).get(`/api/companies/${companyId}/sidebar-badges`).expect(200);
    expect(response.body).toMatchObject({ inbox: 1, unreadIssueIds: [issueId] });
    expect(JSON.stringify(response.body).length).toBeLessThan(300);
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId, companyId, name: "Restricted reviewer", role: "engineer",
      permissions: {
        trustPreset: LOW_TRUST_REVIEW_PRESET,
        authorizationPolicy: { trustBoundary: { mode: LOW_TRUST_REVIEW_PRESET, rootIssueId: otherId, projectIds: [] } },
      },
    });
    const agentApp = express();
    agentApp.use((req, _res, next) => {
      req.actor = { type: "agent", source: "agent_jwt", agentId, companyId, onBehalfOfUserId: "local-board",
        onBehalfOfMemberships: [{ companyId, membershipRole: "member", status: "active" }] };
      next();
    });
    agentApp.use("/api", sidebarBadgeRoutes(db));
    agentApp.use(errorHandler);
    const agentResponse = await request(agentApp).get(`/api/companies/${companyId}/sidebar-badges`).expect(200);
    expect(agentResponse.body).toMatchObject({ inbox: 0, unreadIssueIds: [] });
    await db.insert(issueReadStates).values({ companyId, issueId, userId: "local-board", lastReadAt: replyAt });
    const read = await request(app).get(`/api/companies/${companyId}/sidebar-badges`).expect(200);
    expect(read.body).toMatchObject({ inbox: 0, unreadIssueIds: [] });
  });

  it("upserts a single dismissal record per user and inbox item key", async () => {
    const companyId = randomUUID();
    const userId = "board-user";
    const firstDismissedAt = new Date("2026-03-11T01:00:00.000Z");
    const secondDismissedAt = new Date("2026-03-11T02:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });

    await dismissalsSvc.dismiss(companyId, userId, "approval:approval-1", firstDismissedAt);
    await dismissalsSvc.dismiss(companyId, userId, "approval:approval-1", secondDismissedAt);

    const dismissals = await dismissalsSvc.list(companyId, userId);

    expect(dismissals).toHaveLength(1);
    expect(dismissals[0]?.itemKey).toBe("approval:approval-1");
    expect(dismissals[0]?.kind).toBe("dismiss");
    expect(dismissals[0]?.snoozedUntil).toBeNull();
    expect(new Date(dismissals[0]?.dismissedAt ?? 0).toISOString()).toBe(secondDismissedAt.toISOString());
  });

  it("snoozes and restores dismissal records through the route", async () => {
    const companyId = randomUUID();
    const userId = "board-user";

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        source: "local_implicit",
        userId,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", inboxDismissalRoutes(db));
    app.use(errorHandler);

    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "attention:approval:old", kind: "snooze", snoozedUntil: "2020-01-01T00:00:00.000Z" })
      .expect(400);

    const snoozedUntil = "2099-01-01T00:00:00.000Z";
    const createRes = await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "attention:approval:approval-1", kind: "snooze", snoozedUntil })
      .expect(201);

    expect(createRes.body).toMatchObject({
      companyId,
      userId,
      itemKey: "attention:approval:approval-1",
      kind: "snooze",
      snoozedUntil,
    });

    await request(app)
      .delete(`/api/companies/${companyId}/inbox-dismissals/${encodeURIComponent("attention:approval:approval-1")}`)
      .expect(204);

    await expect(dismissalsSvc.list(companyId, userId)).resolves.toEqual([]);

    // A received share is archived from the Inbox by its `share:` key.
    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "share:share-1" })
      .expect(201);
    await request(app)
      .delete(`/api/companies/${companyId}/inbox-dismissals/${encodeURIComponent("share:share-1")}`)
      .expect(204);
    // The company can read these entries, and a share belongs to its sender and recipients only, so they never name the share.
    const shareEntries = (await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)))
      .filter((row) => JSON.stringify(row.details ?? {}).includes('"share'));
    expect(shareEntries.map((row) => row.action)).toEqual(["inbox.dismissed", "inbox.restored"]);
    expect(shareEntries.map((row) => (row.details as { itemKey?: string }).itemKey)).toEqual(["share", "share"]);
    expect(JSON.stringify(shareEntries)).not.toContain("share-1");
    // A conversation with unread text from a person is archived by its `dm:` key.
    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "dm:user-2" })
      .expect(201);
    await request(app)
      .delete(`/api/companies/${companyId}/inbox-dismissals/${encodeURIComponent("dm:user-2")}`)
      .expect(204);
    // The company can read these entries, so they never name the other person.
    const dmEntries = (await db.select().from(activityLog).where(eq(activityLog.companyId, companyId)))
      .filter((row) => JSON.stringify(row.details ?? {}).includes('"dm'));
    expect(dmEntries.length).toBeGreaterThan(0);
    expect(dmEntries.map((row) => (row.details as { itemKey?: string }).itemKey)).toEqual(dmEntries.map(() => "dm"));
    expect(JSON.stringify(dmEntries)).not.toContain("user-2");
    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "issue:issue-1" })
      .expect(400);
  });

  it("keeps an archived conversation out of what an agent reads, and in what its person reads", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Paperclip", issuePrefix: `D${companyId.slice(0, 5).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    await db.insert(agents).values({ id: agentId, companyId, name: "Agent", role: "engineer" });
    await dismissalsSvc.dismiss(companyId, "board-user", "dm:user-2", new Date());
    await dismissalsSvc.dismiss(companyId, "board-user", "approval:a-1", new Date());
    const appFor = (actor: unknown) => {
      const app = express();
      app.use((req, _res, next) => { (req as any).actor = actor; next(); });
      app.use("/api", inboxDismissalRoutes(db));
      app.use(errorHandler);
      return app;
    };
    const keys = (body: Array<{ itemKey: string }>) => body.map((row) => row.itemKey).sort();

    const person = await request(appFor({ type: "board", source: "local_implicit", userId: "board-user", companyIds: [companyId], isInstanceAdmin: false }))
      .get(`/api/companies/${companyId}/inbox-dismissals`).expect(200);
    expect(keys(person.body)).toEqual(["approval:a-1", "dm:user-2"]);

    const agent = await request(appFor({ type: "agent", source: "agent_jwt", agentId, companyId, onBehalfOfUserId: "board-user", onBehalfOfMemberships: [{ companyId, membershipRole: "member", status: "active" }] }))
      .get(`/api/companies/${companyId}/inbox-dismissals`).expect(200);
    expect(keys(agent.body)).toEqual(["approval:a-1"]);
  });

  it("publishes the conversation key in the request schema", () => {
    const spec = buildOpenApiSpec() as any;
    const pattern = spec.paths["/api/companies/{companyId}/inbox-dismissals"].post.requestBody.content["application/json"].schema.properties.itemKey.pattern;
    expect(new RegExp(pattern).test("dm:user-2")).toBe(true);
    expect(new RegExp(pattern).test("share:s-1")).toBe(true);
  });

  it("stores an attention card fingerprint and rejects one on other inbox items", async () => {
    const companyId = randomUUID();
    const userId = "board-user";
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });

    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as any).actor = {
        type: "board",
        source: "local_implicit",
        userId,
        companyIds: [companyId],
        isInstanceAdmin: false,
      };
      next();
    });
    app.use("/api", inboxDismissalRoutes(db));
    app.use(errorHandler);

    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "approval:approval-1", fingerprint: "abc.me" })
      .expect(400);

    const dismissed = await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "attention:interaction:1", fingerprint: "abc.me" })
      .expect(201);
    expect(dismissed.body).toMatchObject({ itemKey: "attention:interaction:1", kind: "dismiss", fingerprint: "abc.me" });

    const snoozedUntil = "2099-01-01T00:00:00.000Z";
    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "attention:interaction:1", kind: "snooze", snoozedUntil, fingerprint: "def.other" })
      .expect(201);
    expect((await dismissalsSvc.list(companyId, userId))[0]).toMatchObject({ kind: "snooze", fingerprint: "def.other" });

    // Hiding again without a fingerprint clears it, so the row never compares
    // against content the user did not see.
    await request(app)
      .post(`/api/companies/${companyId}/inbox-dismissals`)
      .send({ itemKey: "attention:interaction:1" })
      .expect(201);
    expect((await dismissalsSvc.list(companyId, userId))[0]?.fingerprint).toBeNull();

    const [logged] = await db.select().from(activityLog)
      .where(eq(activityLog.companyId, companyId))
      .orderBy(asc(activityLog.createdAt))
      .limit(1);
    expect(logged?.details).toMatchObject({ itemKey: "attention:interaction:1", fingerprint: "abc.me" });
  });

  it("honors dismissal timestamps and resurfaces approvals with newer activity", async () => {
    const companyId = randomUUID();
    const userId = "board-user";
    const primaryAgentId = randomUUID();
    const secondaryAgentId = randomUUID();
    const hiddenApprovalId = randomUUID();
    const resurfacedApprovalId = randomUUID();
    const inviteId = randomUUID();
    const hiddenJoinRequestId = randomUUID();
    const hiddenRunId = randomUUID();
    const visibleRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: "PAP",
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values([
      {
        id: primaryAgentId,
        companyId,
        name: "Primary",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
      {
        id: secondaryAgentId,
        companyId,
        name: "Secondary",
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        permissions: {},
      },
    ]);

    await db.insert(approvals).values([
      {
        id: hiddenApprovalId,
        companyId,
        type: "hire_agent",
        status: "pending",
        payload: {},
        updatedAt: new Date("2026-03-11T01:00:00.000Z"),
      },
      {
        id: resurfacedApprovalId,
        companyId,
        type: "hire_agent",
        status: "revision_requested",
        payload: {},
        updatedAt: new Date("2026-03-11T03:00:00.000Z"),
      },
    ]);

    await db.insert(invites).values({
      id: inviteId,
      companyId,
      inviteType: "company_join",
      tokenHash: "hash-1",
      allowedJoinTypes: "both",
      expiresAt: new Date("2026-03-12T00:00:00.000Z"),
    });

    await db.insert(joinRequests).values({
      id: hiddenJoinRequestId,
      inviteId,
      companyId,
      requestType: "human",
      status: "pending_approval",
      requestIp: "127.0.0.1",
      createdAt: new Date("2026-03-11T01:00:00.000Z"),
      updatedAt: new Date("2026-03-11T01:00:00.000Z"),
    });

    await db.insert(heartbeatRuns).values([
      {
        id: hiddenRunId,
        companyId,
        agentId: primaryAgentId,
        invocationSource: "assignment",
        status: "failed",
        createdAt: new Date("2026-03-11T01:00:00.000Z"),
        updatedAt: new Date("2026-03-11T01:00:00.000Z"),
      },
      {
        id: visibleRunId,
        companyId,
        agentId: secondaryAgentId,
        invocationSource: "assignment",
        status: "timed_out",
        createdAt: new Date("2026-03-11T04:00:00.000Z"),
        updatedAt: new Date("2026-03-11T04:00:00.000Z"),
      },
    ]);

    await dismissalsSvc.dismiss(companyId, userId, `approval:${hiddenApprovalId}`, new Date("2026-03-11T02:00:00.000Z"));
    await dismissalsSvc.dismiss(companyId, userId, `approval:${resurfacedApprovalId}`, new Date("2026-03-11T02:00:00.000Z"));
    await dismissalsSvc.dismiss(companyId, userId, `join:${hiddenJoinRequestId}`, new Date("2026-03-11T02:00:00.000Z"));
    await dismissalsSvc.dismiss(companyId, userId, `run:${hiddenRunId}`, new Date("2026-03-11T02:00:00.000Z"));

    const dismissedAtByKey = new Map(
      (await dismissalsSvc.list(companyId, userId)).map((dismissal) => [
        dismissal.itemKey,
        new Date(dismissal.dismissedAt).getTime(),
      ]),
    );

    const badges = await badgesSvc.get(companyId, {
      dismissals: dismissedAtByKey,
      joinRequests: [{
        id: hiddenJoinRequestId,
        createdAt: new Date("2026-03-11T01:00:00.000Z"),
        updatedAt: new Date("2026-03-11T01:00:00.000Z"),
      }],
      unreadTouchedIssues: 1,
    });

    expect(badges).toEqual({
      inbox: 3,
      approvals: 1,
      failedRuns: 1,
      joinRequests: 0,
    });
  });
});
