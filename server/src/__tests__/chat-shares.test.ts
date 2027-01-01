import { randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { eq, inArray, or, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  chatShareItems,
  chatShareRecipients,
  chatShares,
  companies,
  companyMemberships,
  createDb,
  directChatMessages,
  directChats,
  heartbeatRuns,
  instanceSettings,
  issueComments,
  issues,
  principalPermissionGrants,
  projects,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { chatShareRoutes } from "../routes/chat-shares.js";
import { directChatRoutes } from "../routes/direct-chats.js";
import { chatShareService } from "../services/chat-shares.js";
import { loadUnreadSidebarDirectChats } from "../services/sidebar-badges.js";
import { postShareToDirectChats } from "../services/direct-chat-writes.js";
import { directChatService } from "../services/direct-chats.js";
import { createRunSecretRedactionRegistry } from "../services/run-secret-redaction.js";
import { activityService } from "../services/activity.js";
import { agentActionAuditService } from "../services/agent-action-audit.js";
import type { AuthorizationActor } from "../services/authorization.js";
import { authorizationReadScope } from "../services/authorization-read-scope.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { issueService } from "../services/issues.js";
import { ensureHumanRoleDefaultGrants } from "../services/principal-access-compatibility.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;
type Db = ReturnType<typeof createDb>;

function boardActor(companyId: string, userId: string): AuthorizationActor {
  return {
    type: "board",
    userId,
    companyIds: [companyId],
    memberships: [{ companyId, membershipRole: "operator", status: "active" }],
    source: "session",
    isInstanceAdmin: false,
  };
}

function appFor(db: Db, actor: AuthorizationActor) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.actor = actor as typeof req.actor;
    next();
  });
  app.use(authorizationReadScope);
  app.use("/api", chatShareRoutes(db));
  app.use("/api", directChatRoutes(db));
  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(err.status ?? 500).json({ error: err.message ?? "Internal server error", ...(err.details ? { details: err.details } : {}) });
  });
  return app;
}

describeEmbeddedPostgres("chat shares", { concurrent: false }, () => {
  let db!: Db;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-chat-shares-");
    db = createDb(tempDb.connectionString);
  }, 120_000);

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(chatShares);
    await db.delete(directChats);
    await db.delete(issueComments);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(principalPermissionGrants);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.delete(companies);
    await db.delete(instanceSettings);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed(options: { enabled?: boolean } = {}) {
    if (options.enabled !== false) await instanceSettingsService(db).updateExperimental({ enableChatSharing: true });
    const [company] = await db
      .insert(companies)
      .values({ name: `Share Co ${randomUUID().slice(0, 6)}`, issuePrefix: `SH${randomUUID().slice(0, 4).toUpperCase()}` })
      .returning();
    const human = async () => {
      const userId = `user-${randomUUID()}`;
      const now = new Date();
      await db.insert(authUsers).values({ id: userId, name: userId, email: `${userId}@example.test`, emailVerified: true, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ companyId: company!.id, principalType: "user", principalId: userId, status: "active", membershipRole: "operator" });
      await ensureHumanRoleDefaultGrants(db, { companyId: company!.id, principalId: userId, membershipRole: "operator", grantedByUserId: null });
      return userId;
    };
    const sender = await human();
    const recipient = await human();
    const task = async (visibility: "open" | "private") => {
      const issue = await issueService(db).create(company!.id, {
        title: `${visibility} task`,
        visibility,
        createdByUserId: sender,
        responsibleUserId: sender,
        status: "todo",
      });
      const [comment] = await db
        .insert(issueComments)
        .values({ companyId: company!.id, issueId: issue.id, authorUserId: sender, authorType: "user", body: "Approved up to **$2,000**." })
        .returning();
      return { issue, comment: comment! };
    };
    return {
      companyId: company!.id,
      sender,
      recipient,
      human,
      task,
      as: (userId: string) => request(appFor(db, boardActor(company!.id, userId))),
    };
  }

  it("delivers a snapshot of the picked messages to a recipient who can open the task", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;

    const created = await ctx
      .as(ctx.sender)
      .post(base)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }], note: " For Thursday. " });
    expect(created.status).toBe(201);
    expect(created.body.note).toBe("For Thursday.");
    expect(created.body.items).toHaveLength(1);
    expect(created.body.items[0].snapshot).toMatchObject({ authorType: "user", authorUserId: ctx.sender, body: "Approved up to **$2,000**." });

    await db.update(issueComments).set({ body: "edited later" }).where(eq(issueComments.id, comment.id));

    const received = await ctx.as(ctx.recipient).get(`${base}/received`);
    expect(received.status).toBe(200);
    expect(received.body.nextBefore).toBeNull();
    expect(received.body.shares).toEqual([
      expect.objectContaining({ id: created.body.id, issueId: issue.id, readAt: null, createdByUserId: ctx.sender, messageCount: 1, artifactCount: 0, note: "For Thursday." }),
    ]);
    expect(received.body.shares[0]).not.toHaveProperty("items");
    const opened = await ctx.as(ctx.recipient).get(`${base}/${created.body.id}`);
    expect(opened.body.items[0].snapshot.body).toBe("Approved up to **$2,000**.");
    expect((await ctx.as(ctx.sender).get(`${base}/received`)).body.shares).toEqual([]);

    const read = await ctx.as(ctx.recipient).post(`${base}/${created.body.id}/read`);
    expect(read.status).toBe(200);
    expect((await ctx.as(ctx.recipient).get(`${base}/${created.body.id}`)).body.readAt).toBe(read.body.readAt);
    expect((await ctx.as(ctx.sender).post(`${base}/${created.body.id}/read`)).status).toBe(404);
    await ctx.as(ctx.recipient).post(`${base}/${created.body.id}/read`);
    const reads = await db.select().from(activityLog).where(eq(activityLog.action, "chat_share.read"));
    expect(reads).toHaveLength(1);
    expect(reads[0]?.details).toEqual({ recipientUserIds: [ctx.recipient, ctx.sender] });

    // The company's activity feed returns share entries to its sender and recipients only.
    const feed = (viewer: string | null, entityType?: string) =>
      activityService(db).list({ companyId: ctx.companyId, entityType, dashboardUserId: viewer })
        .then((rows) => rows.filter((row) => row.entityType === "chat_share").length);
    expect(await feed(ctx.sender, "chat_share")).toBeGreaterThan(0);
    expect(await feed(ctx.recipient)).toBeGreaterThan(0);
    expect(await feed("user-bystander", "chat_share")).toBe(0);
    expect(await feed("user-bystander")).toBe(0);
    expect(await feed(null, "chat_share")).toBe(0);
    // The audit feed of every actor follows the same rule.
    const audit = (viewer: string | null) =>
      agentActionAuditService(db).list({ companyId: ctx.companyId, actorScope: "all", entityType: "chat_share", limit: 50, dashboardUserId: viewer })
        .then((page) => page.items.length);
    expect(await audit(ctx.sender)).toBeGreaterThan(0);
    expect(await audit("user-bystander")).toBe(0);
    expect(await audit(null)).toBe(0);

    const [logged] = await db.select().from(activityLog).where(eq(activityLog.action, "chat_share.created"));
    expect(logged?.entityId).toBe(created.body.id);
  });

  it("lists what the sender shared with each recipient's read state, and lets a recipient mark it unread", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;
    const created = await ctx
      .as(ctx.sender)
      .post(base)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }], note: "FYI" });

    const sent = await ctx.as(ctx.sender).get(`${base}/sent`);
    expect(sent.status).toBe(200);
    expect(sent.body.nextBefore).toBeNull();
    expect(sent.body.shares).toEqual([
      expect.objectContaining({ id: created.body.id, note: "FYI", messageCount: 1, artifactCount: 0, recipients: [{ type: "user", id: ctx.recipient, readAt: null }] }),
    ]);
    expect(sent.body.shares[0]).not.toHaveProperty("items");
    expect((await ctx.as(ctx.recipient).get(`${base}/sent`)).body.shares).toEqual([]);

    const read = await ctx.as(ctx.recipient).post(`${base}/${created.body.id}/read`);
    expect((await ctx.as(ctx.sender).get(`${base}/sent`)).body.shares[0].recipients[0].readAt).toBe(read.body.readAt);

    expect((await ctx.as(ctx.recipient).delete(`${base}/${created.body.id}/read`)).status).toBe(200);
    expect((await ctx.as(ctx.recipient).get(`${base}/received`)).body.shares[0].readAt).toBeNull();
    await ctx.as(ctx.recipient).delete(`${base}/${created.body.id}/read`);
    const unreadEntries = await db.select().from(activityLog).where(eq(activityLog.action, "chat_share.unread"));
    expect(unreadEntries).toHaveLength(1);
    // The sender is in the live audience, so their open read states refresh.
    expect(unreadEntries[0]!.details).toEqual({ recipientUserIds: [ctx.recipient, ctx.sender] });
    const [readEntry] = await db.select().from(activityLog).where(eq(activityLog.action, "chat_share.read"));
    expect(readEntry!.details).toEqual({ recipientUserIds: [ctx.recipient, ctx.sender] });
    expect((await ctx.as(ctx.sender).delete(`${base}/${created.body.id}/read`)).status).toBe(404);
  });

  it("reports one change when a share is marked unread twice at once", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;
    const created = await ctx
      .as(ctx.sender)
      .post(base)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }] });
    await ctx.as(ctx.recipient).post(`${base}/${created.body.id}/read`);
    const svc = chatShareService(db);
    const results = await Promise.all([
      svc.markUnread(ctx.companyId, created.body.id, ctx.recipient),
      svc.markUnread(ctx.companyId, created.body.id, ctx.recipient),
    ]);
    expect(results.filter((result) => result.changed)).toHaveLength(1);
  });

  it("pages through sent and received shares one at a time without a repeat", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;
    const ids: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      const created = await ctx
        .as(ctx.sender)
        .post(base)
        .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }] });
      ids.unshift(created.body.id);
    }
    // Two shares in one millisecond, apart only below it: neither is skipped.
    await db.update(chatShares).set({ createdAt: sql`'2026-01-01 00:00:00.000100+00'` }).where(eq(chatShares.id, ids[2]!));
    await db.update(chatShares).set({ createdAt: sql`'2026-01-01 00:00:00.000900+00'` }).where(eq(chatShares.id, ids[1]!));
    await db.update(chatShares).set({ createdAt: sql`'2025-12-31 00:00:00+00'` }).where(eq(chatShares.id, ids[3]!));
    for (const [path, actor] of [["sent", ctx.sender], ["received", ctx.recipient]] as const) {
      const seen: string[] = [];
      let before: string | null = null;
      let pages = 0;
      do {
        const page = await ctx.as(actor).get(`${base}/${path}`).query({ limit: 1, ...(before ? { before } : {}) });
        expect(page.status).toBe(200);
        seen.push(...page.body.shares.map((share: { id: string }) => share.id));
        before = page.body.nextBefore;
        pages += 1;
      } while (before && pages < 10);
      expect([...seen].sort()).toEqual([...ids].sort());
      expect(pages).toBeLessThan(10);
    }
    expect((await ctx.as(ctx.sender).get(`${base}/sent`).query({ limit: 1 })).body.shares.map((share: { id: string }) => share.id)).toEqual([ids[0]]);
  });

  it("masks a secret registered for the task in what is shared, also one registered after the share", async () => {
    const previousKey = process.env.PAPERCLIP_SECRETS_MASTER_KEY;
    process.env.PAPERCLIP_SECRETS_MASTER_KEY = randomBytes(32).toString("base64");
    try {
      const ctx = await seed();
      const { issue } = await ctx.task("open");
      const early = "early-secret-4f9a1c77d2";
      const late = "late-secret-8b3e6d05a1";
      const [comment] = await db
        .insert(issueComments)
        .values({ companyId: ctx.companyId, issueId: issue.id, authorUserId: ctx.sender, authorType: "user", body: `Keys: ${early} and ${late}.` })
        .returning();
      const [agent] = await db.insert(agents).values({ companyId: ctx.companyId, name: "Runner", adapterType: "process" }).returning();
      const [run] = await db
        .insert(heartbeatRuns)
        .values({ companyId: ctx.companyId, agentId: agent!.id, scopeKind: "issue", issueId: issue.id, contextSnapshot: { issueId: issue.id }, status: "running" })
        .returning();
      const registry = createRunSecretRedactionRegistry(db);
      await registry.register(ctx.companyId, run!.id, early);

      const created = await ctx
        .as(ctx.sender)
        .post(`/api/companies/${ctx.companyId}/chat-shares`)
        .send({ issueId: issue.id, items: [{ type: "comment", id: comment!.id }], recipients: [{ type: "user", id: ctx.recipient }] });
      expect(created.status).toBe(201);
      expect(created.body.items[0].snapshot.body).not.toContain(early);
      // The stored snapshot does not hold the secret either.
      const [stored] = await db.select().from(chatShareItems).where(eq(chatShareItems.shareId, created.body.id));
      expect(stored!.snapshot.body).not.toContain(early);
      expect(stored!.snapshot.body).toContain(late);

      await registry.register(ctx.companyId, run!.id, late);
      const opened = await ctx.as(ctx.recipient).get(`/api/companies/${ctx.companyId}/chat-shares/${created.body.id}`);
      expect(opened.status).toBe(200);
      expect(opened.body.items[0].snapshot.body).not.toContain(early);
      expect(opened.body.items[0].snapshot.body).not.toContain(late);
    } finally {
      if (previousKey === undefined) delete process.env.PAPERCLIP_SECRETS_MASTER_KEY;
      else process.env.PAPERCLIP_SECRETS_MASTER_KEY = previousKey;
    }
  });

  it("names and refuses a recipient who cannot open a private task", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("private");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;
    const recipients = [{ type: "user", id: ctx.recipient }];

    const check = await ctx.as(ctx.sender).post(`${base}/check-recipients`).send({ issueId: issue.id, recipients });
    expect(check.status).toBe(200);
    expect(check.body.blocked).toEqual([{ ...recipients[0], reason: "no_access" }]);

    const created = await ctx.as(ctx.sender).post(base).send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients });
    expect(created.status).toBe(422);
    expect(created.body.details).toMatchObject({ code: "chat_share_recipients_blocked", blocked: [{ ...recipients[0], reason: "no_access" }] });
    expect(await db.select().from(chatShares)).toHaveLength(0);

    const outsider = await ctx.as(ctx.recipient).post(`${base}/check-recipients`).send({ issueId: issue.id, recipients });
    expect(outsider.status).toBe(404);
  });

  it("hides a received share once its task is no longer readable, and refuses foreign items", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const other = await ctx.task("open");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;
    const recipients = [{ type: "user", id: ctx.recipient }];

    const foreign = await ctx.as(ctx.sender).post(base).send({ issueId: issue.id, items: [{ type: "comment", id: other.comment.id }], recipients });
    expect(foreign.status).toBe(422);

    const created = await ctx.as(ctx.sender).post(base).send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients });
    expect(created.status).toBe(201);
    expect((await ctx.as(ctx.recipient).get(`${base}/received`)).body.shares).toHaveLength(1);

    await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, issue.id));
    expect((await ctx.as(ctx.recipient).get(`${base}/received`)).body.shares).toEqual([]);
    expect((await ctx.as(ctx.recipient).get(`${base}/${created.body.id}`)).status).toBe(404);
  });

  it("pages through received shares so an older one stays reachable", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const base = `/api/companies/${ctx.companyId}/chat-shares`;
    const ids: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const created = await ctx
        .as(ctx.sender)
        .post(base)
        .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }] });
      ids.unshift(created.body.id);
      await db.update(chatShareRecipients).set({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, index)) }).where(eq(chatShareRecipients.shareId, created.body.id));
    }
    const seen: string[] = [];
    let before: string | null = null;
    let pages = 0;
    do {
      const page = await ctx.as(ctx.recipient).get(`${base}/received`).query({ limit: 2, ...(before ? { before } : {}) });
      expect(page.status).toBe(200);
      for (const share of page.body.shares) if (!seen.includes(share.id)) seen.push(share.id);
      before = page.body.nextBefore;
      pages += 1;
    } while (before && pages < 10);
    expect(seen).toEqual(ids);
    expect((await ctx.as(ctx.recipient).get(`${base}/received`).query({ limit: 0 })).status).toBe(400);
  });

  it("holds an agent back from a task the whole company cannot read", async () => {
    const ctx = await seed();
    const [agent] = await db
      .insert(agents)
      .values({ companyId: ctx.companyId, name: "Print Buyer", role: "engineer", status: "idle", adapterType: "process", permissions: {} })
      .returning();
    const open = await ctx.task("open");
    const closed = await ctx.task("private");
    const base = `/api/companies/${ctx.companyId}/chat-shares/check-recipients`;
    const recipients = [{ type: "agent", id: agent!.id }];

    expect((await ctx.as(ctx.sender).post(base).send({ issueId: open.issue.id, recipients })).body.blocked).toEqual([]);
    const blocked = (await ctx.as(ctx.sender).post(base).send({ issueId: closed.issue.id, recipients })).body.blocked;
    expect(blocked).toHaveLength(1);
    expect(blocked[0]).toMatchObject({ type: "agent", id: agent!.id });

    // A reply whose agent is recorded only as the derived author is shared with that agent as its speaker.
    const [derived] = await db
      .insert(issueComments)
      .values({ companyId: ctx.companyId, issueId: open.issue.id, authorUserId: ctx.sender, authorType: "user", derivedAuthorAgentId: agent!.id, body: "Drafted by the agent." })
      .returning();
    const shared = await ctx
      .as(ctx.sender)
      .post(`/api/companies/${ctx.companyId}/chat-shares`)
      .send({ issueId: open.issue.id, items: [{ type: "comment", id: derived!.id }], recipients: [{ type: "user", id: ctx.recipient }] });
    expect(shared.status).toBe(201);
    expect(shared.body.items[0].snapshot).toMatchObject({ authorType: "agent", authorAgentId: agent!.id, authorUserId: null });
    // A share to an agent and a person is one record: both are listed for the
    // sender, only the person gets it in a conversation, and the agent has no read state.
    const shares = `/api/companies/${ctx.companyId}/chat-shares`;
    const both = [...recipients, { type: "user", id: ctx.recipient }];
    const items = [{ type: "comment", id: open.comment.id }];
    const created = await ctx.as(ctx.sender).post(shares).send({ issueId: open.issue.id, items, recipients: both });
    expect(created.status).toBe(201);
    const [sent] = (await ctx.as(ctx.sender).get(`${shares}/sent`)).body.shares;
    expect(sent.recipients).toEqual(expect.arrayContaining([
      { type: "agent", id: agent!.id, readAt: null },
      { type: "user", id: ctx.recipient, readAt: null },
    ]));
    // One conversation message for each of the two shares to the person, none for the agent.
    expect(await db.select().from(directChatMessages)).toHaveLength(2);
    const logged = await db.select().from(activityLog).where(eq(activityLog.entityId, created.body.id));
    expect(logged.find((row) => row.action === "chat_share.created")!.details).toMatchObject({ recipientUserIds: [ctx.recipient] });
    // The private task still refuses the agent, so nothing is recorded for it.
    expect((await ctx.as(ctx.sender).post(shares).send({ issueId: closed.issue.id, items: [{ type: "comment", id: closed.comment.id }], recipients })).status).toBe(422);
  });

  it("reads access for a page of shares in a fixed number of statements, whatever the number of tasks", async () => {
    const ctx = await seed();
    const svc = chatShareService(db);
    const actor = boardActor(ctx.companyId, ctx.sender);
    const share = async () => {
      const { issue, comment } = await ctx.task("open");
      await svc.create(ctx.companyId, actor, ctx.sender, {
        issueId: issue.id,
        items: [{ type: "comment", id: comment.id }],
        recipients: [{ type: "user", id: ctx.recipient }],
      });
    };
    const metered = createDb(tempDb!.connectionString);
    const meter = meterDatabaseStatements(metered, tempDb!.connectionString);
    try {
      const reader = boardActor(ctx.companyId, ctx.recipient);
      const listed = async () => {
        await chatShareService(metered).listReceived(ctx.companyId, reader, ctx.recipient);
        const before = meter.read().statements;
        const page = await chatShareService(metered).listReceived(ctx.companyId, reader, ctx.recipient);
        return { statements: meter.read().statements - before, shares: page.shares.length };
      };

      for (let index = 0; index < 2; index += 1) await share();
      const few = await listed();
      for (let index = 0; index < 20; index += 1) await share();
      const many = await listed();

      expect(few.shares).toBe(2);
      expect(many.shares).toBe(22);
      expect(many.statements).toBe(few.statements);
      expect(many.statements).toBeLessThanOrEqual(8);
    } finally {
      meter.uninstall();
    }
  });

  it("puts a share into the conversation between its sender and recipient, and reading the conversation reads the share", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const chats = `/api/companies/${ctx.companyId}/direct-chats`;
    const created = await ctx
      .as(ctx.sender)
      .post(`/api/companies/${ctx.companyId}/chat-shares`)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }], note: "FYI" });
    expect(created.status).toBe(201);

    const listed = await ctx.as(ctx.recipient).get(chats);
    expect(listed.status).toBe(200);
    expect(listed.body).toEqual([
      expect.objectContaining({ userId: ctx.sender, unreadCount: 1, lastMessage: expect.objectContaining({ authorUserId: ctx.sender, shareId: created.body.id, body: null }) }),
    ]);
    expect((await ctx.as(ctx.sender).get(chats)).body).toEqual([expect.objectContaining({ userId: ctx.recipient, unreadCount: 0 })]);

    const thread = await ctx.as(ctx.recipient).get(`${chats}/${ctx.sender}`);
    expect(thread.body.messages).toHaveLength(1);
    expect(thread.body.messages[0]).toMatchObject({ authorUserId: ctx.sender, shareId: created.body.id, share: { id: created.body.id, note: "FYI" } });
    expect(thread.body.messages[0].share.items[0].snapshot.body).toBe("Approved up to **$2,000**.");

    const read = await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/read`);
    expect(read.body).toEqual({ changed: true });
    expect((await ctx.as(ctx.recipient).get(`/api/companies/${ctx.companyId}/chat-shares/received`)).body.shares[0].readAt).not.toBeNull();
    expect((await ctx.as(ctx.recipient).get(chats)).body[0].unreadCount).toBe(0);
    expect((await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/read`)).body).toEqual({ changed: false });
    const reads = await db.select().from(activityLog).where(eq(activityLog.action, "direct_chat.read"));
    expect(reads.map((row) => row.details)).toEqual([{ recipientUserIds: [ctx.recipient, ctx.sender] }]);

    // Losing the task hides the shared content, not the fact that something was shared.
    await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, issue.id));
    const hidden = await ctx.as(ctx.recipient).get(`${chats}/${ctx.sender}`);
    expect(hidden.body.messages[0]).toMatchObject({ shareId: created.body.id, share: null });
  });

  it("keeps a conversation to its two people and sends a repeated request once", async () => {
    const ctx = await seed();
    const third = await ctx.human();
    const chats = `/api/companies/${ctx.companyId}/direct-chats`;

    expect((await ctx.as(ctx.sender).get(`${chats}/${ctx.recipient}`)).body).toEqual({ chatId: null, userId: ctx.recipient, messages: [], nextBefore: null });
    const first = await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: " Lunch? ", clientRequestId: "r1" });
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ authorUserId: ctx.sender, body: "Lunch?", share: null });
    const repeat = await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "Lunch?", clientRequestId: "r1" });
    expect(repeat.status).toBe(200);
    expect(repeat.body.id).toBe(first.body.id);
    await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/messages`).send({ body: "Yes" });
    // A retry of the first send, after the reply arrived, does not read that reply.
    expect((await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "Lunch?", clientRequestId: "r1" })).body.id).toBe(first.body.id);

    const thread = await ctx.as(ctx.sender).get(`${chats}/${ctx.recipient}`);
    expect(thread.body.messages.map((message: { body: string }) => message.body)).toEqual(["Lunch?", "Yes"]);
    expect((await ctx.as(ctx.sender).get(chats)).body[0]).toMatchObject({
      userId: ctx.recipient, unreadCount: 1, unreadText: { count: 1, latestBody: "Yes", latestBodyCut: false }, lastMessage: { body: "Yes", bodyCut: false },
    });
    expect((await ctx.as(ctx.recipient).get(chats)).body[0]).toMatchObject({ unreadCount: 0, unreadText: null });
    expect(await loadUnreadSidebarDirectChats(db, ctx.companyId, ctx.sender)).toMatchObject([{ userId: ctx.recipient }]);
    expect(await loadUnreadSidebarDirectChats(db, ctx.companyId, ctx.recipient)).toEqual([]);
    expect(await db.select().from(directChats)).toHaveLength(1);

    // Reading up to a message on screen leaves a later one unread.
    expect((await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/read`).send({ through: first.body.createdAt })).status).toBe(200);
    expect((await ctx.as(ctx.sender).get(chats)).body[0]).toMatchObject({ unreadCount: 1 });
    expect((await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/read`).send({ through: "yesterday" })).status).toBeGreaterThanOrEqual(400);

    // One message at a time reaches the oldest and repeats none.
    const paged: string[] = [];
    let before: string | null = null;
    let pages = 0;
    do {
      const page = await ctx.as(ctx.sender).get(`${chats}/${ctx.recipient}`).query({ limit: 1, ...(before ? { before } : {}) });
      paged.push(...page.body.messages.map((message: { body: string }) => message.body));
      before = page.body.nextBefore;
      pages += 1;
    } while (before && pages < 10);
    expect(paged).toEqual(["Yes", "Lunch?"]);

    // A share sent from a task does not read what waits in the conversation.
    const { issue, comment } = await ctx.task("open");
    await ctx
      .as(ctx.sender)
      .post(`/api/companies/${ctx.companyId}/chat-shares`)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }] });
    expect((await ctx.as(ctx.sender).get(chats)).body[0]).toMatchObject({ userId: ctx.recipient, unreadCount: 1 });
    // The share is unread for its recipient, but it is not a text message: its own Inbox row announces it.
    expect((await ctx.as(ctx.recipient).get(chats)).body[0]).toMatchObject({ unreadCount: 1, unreadText: null });

    // A long message arrives as a short preview, never whole.
    await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/messages`).send({ body: "x".repeat(5000) });
    const [withLong] = (await ctx.as(ctx.sender).get(chats)).body;
    expect(withLong.unreadText).toMatchObject({ count: 2 });
    expect(withLong.unreadText.latestBody).toHaveLength(280);
    expect(withLong.lastMessage.body).toHaveLength(280);
    // The cut is reported, so the preview is masked in session replay.
    expect(withLong.unreadText.latestBodyCut).toBe(true);
    expect(withLong.lastMessage.bodyCut).toBe(true);

    expect((await ctx.as(third).get(chats)).body).toEqual([]);
    expect((await ctx.as(third).get(`${chats}/${ctx.sender}`)).body.messages).toEqual([]);
    expect((await ctx.as(ctx.sender).post(`${chats}/${ctx.sender}/messages`).send({ body: "me" })).status).toBe(404);
    expect((await ctx.as(ctx.sender).post(`${chats}/user-nobody/messages`).send({ body: "hi" })).status).toBe(404);
    expect((await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "  " })).status).toBeGreaterThanOrEqual(400);

    const agentApp = appFor(db, { type: "agent", agentId: randomUUID(), companyId: ctx.companyId, source: "agent_key" });
    expect((await request(agentApp).get(chats)).status).toBe(403);

    // The company's activity feed returns these entries to the two people only.
    const feed = (viewer: string | null, entityType?: string) =>
      activityService(db).list({ companyId: ctx.companyId, entityType, dashboardUserId: viewer })
        .then((rows) => rows.filter((row) => row.entityType === "direct_chat").length);
    expect(await feed(ctx.sender, "direct_chat")).toBeGreaterThan(0);
    expect(await feed(ctx.recipient)).toBeGreaterThan(0);
    expect(await feed(third, "direct_chat")).toBe(0);
    expect(await feed(third)).toBe(0);
    expect(await feed(null, "direct_chat")).toBe(0);

    const logged = await db.select().from(activityLog).where(eq(activityLog.action, "direct_chat.message_created"));
    expect(logged).toHaveLength(3);
    expect(JSON.stringify(logged.map((row) => row.details))).not.toContain("Lunch");
  });

  it("drops a repeat of a share that carries the same request id", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const body = { issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }], clientRequestId: "share-r1" };
    const path = `/api/companies/${ctx.companyId}/chat-shares`;
    const first = await ctx.as(ctx.sender).post(path).send(body);
    expect(first.status).toBe(201);
    const repeat = await ctx.as(ctx.sender).post(path).send(body);
    expect(repeat.status).toBe(200);
    expect(repeat.body.id).toBe(first.body.id);
    expect(await db.select().from(chatShares)).toHaveLength(1);
    expect(await db.select().from(directChatMessages)).toHaveLength(1);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "chat_share.created"))).toHaveLength(1);

    // Another request id, and no request id, each make a share of their own.
    expect((await ctx.as(ctx.sender).post(path).send({ ...body, clientRequestId: "share-r2" })).status).toBe(201);
    expect((await ctx.as(ctx.sender).post(path).send({ ...body, clientRequestId: undefined })).status).toBe(201);
    expect((await ctx.as(ctx.sender).post(path).send({ ...body, clientRequestId: undefined })).status).toBe(201);
    // The id belongs to its sender: the same text from another person is another share.
    const other = await ctx.as(ctx.recipient).post(path).send({ ...body, recipients: [{ type: "user", id: ctx.sender }] });
    expect(other.status).toBe(201);
    expect(other.body.id).not.toBe(first.body.id);
    expect(await db.select().from(chatShares)).toHaveLength(5);
  });

  it("does not give a repeat the share back once its sender cannot open the task", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const path = `/api/companies/${ctx.companyId}/chat-shares`;
    // The recipient of the seed is not the creator of the task: they share it while it is open.
    const body = { issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.sender }], clientRequestId: "share-lost-access" };
    const first = await ctx.as(ctx.recipient).post(path).send(body);
    expect(first.status).toBe(201);
    await db.update(issues).set({ visibility: "private" }).where(eq(issues.id, issue.id));

    const repeat = await ctx.as(ctx.recipient).post(path).send(body);
    expect(repeat.status).toBe(404);
    expect(JSON.stringify(repeat.body)).not.toContain("Approved");
    expect(await db.select().from(chatShares)).toHaveLength(1);
  });

  it("saves a share and its activity entry together, so a repeat after a failed entry still records it", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const input = { issueId: issue.id, items: [{ type: "comment" as const, id: comment.id }], recipients: [{ type: "user" as const, id: ctx.recipient }], clientRequestId: "share-activity" };
    const svc = chatShareService(db);
    await expect(
      svc.create(ctx.companyId, boardActor(ctx.companyId, ctx.sender), ctx.sender, input, async () => { throw new Error("activity down"); }),
    ).rejects.toThrow("activity down");
    expect(await db.select().from(chatShares)).toHaveLength(0);

    const retried = await ctx.as(ctx.sender).post(`/api/companies/${ctx.companyId}/chat-shares`).send(input);
    expect(retried.status).toBe(201);
    expect(await db.select().from(activityLog).where(eq(activityLog.action, "chat_share.created"))).toHaveLength(1);
  });

  it("saves a message and its activity entry together, so a retry after a failed entry still records and announces it", async () => {
    const ctx = await seed();
    const svc = directChatService(db);
    const input = { body: "Lunch?", clientRequestId: "r-activity" };
    await expect(
      svc.send(ctx.companyId, ctx.sender, ctx.recipient, input, async () => { throw new Error("activity down"); }),
    ).rejects.toThrow("activity down");
    expect(await db.select().from(directChatMessages)).toHaveLength(0);

    const retried = await ctx.as(ctx.sender).post(`/api/companies/${ctx.companyId}/direct-chats/${ctx.recipient}/messages`).send(input);
    expect(retried.status).toBe(201);
    const logged = await db.select().from(activityLog).where(eq(activityLog.action, "direct_chat.message_created"));
    expect(logged).toHaveLength(1);
    expect(logged[0]!.details).toMatchObject({ messageId: retried.body.id, recipientUserIds: [ctx.recipient] });
  });

  it("saves a read and its activity entry together, so a retry after a failed entry still records it", async () => {
    const ctx = await seed();
    const chats = `/api/companies/${ctx.companyId}/direct-chats`;
    await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "Lunch?" });
    const svc = directChatService(db);
    await expect(
      svc.markRead(ctx.companyId, ctx.recipient, ctx.sender, {}, async () => { throw new Error("activity down"); }),
    ).rejects.toThrow("activity down");

    const retried = await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/read`).send({});
    expect(retried.body).toEqual({ changed: true });
    const logged = await db.select().from(activityLog).where(eq(activityLog.action, "direct_chat.read"));
    expect(logged).toHaveLength(1);
    expect((await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/read`).send({})).body).toEqual({ changed: false });
  });

  it("does not move a conversation's times back when a send lands after a newer write", async () => {
    const ctx = await seed();
    const chats = `/api/companies/${ctx.companyId}/direct-chats`;
    await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "First" });
    // A newer write already stored later times than this request's own clock.
    const later = new Date(Date.now() + 60_000);
    await db.update(directChats).set({ lastMessageAt: later, userLowLastReadAt: later, userHighLastReadAt: later });
    await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "Second" });
    const [chat] = await db.select().from(directChats);
    expect(chat!.lastMessageAt.getTime()).toBe(later.getTime());
    expect(chat!.userLowLastReadAt!.getTime()).toBe(later.getTime());
    expect(chat!.userHighLastReadAt!.getTime()).toBe(later.getTime());
  });

  it("stamps a message after the conversation lock, not at the start of its transaction", async () => {
    const ctx = await seed();
    const { issue, comment } = await ctx.task("open");
    const share = await ctx
      .as(ctx.sender)
      .post(`/api/companies/${ctx.companyId}/chat-shares`)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }] });
    // A share whose transaction started well before it reached the conversation:
    // a read stored in between must not be later than the share's message.
    const startedAt = await db.transaction(async (tx) => {
      const started = (await tx.execute(sql`select now() as at, pg_sleep(0.08)`)) as unknown as Array<{ at: string | Date }>;
      await postShareToDirectChats(tx, { companyId: ctx.companyId, senderUserId: ctx.sender, recipientUserIds: [ctx.recipient], shareId: share.body.id });
      return new Date(started[0]!.at).getTime();
    });
    const messages = await db.select().from(directChatMessages).orderBy(directChatMessages.createdAt);
    const [chat] = await db.select().from(directChats);
    expect(messages).toHaveLength(2);
    expect(messages[1]!.createdAt.getTime() - startedAt).toBeGreaterThanOrEqual(60);
    expect(chat!.lastMessageAt.getTime() - startedAt).toBeGreaterThanOrEqual(60);
  });

  it("counts the conversations that hold something unread, a message or a share", async () => {
    const ctx = await seed();
    const chats = `/api/companies/${ctx.companyId}/direct-chats`;
    const third = await ctx.human();
    const fourth = await ctx.human();
    const count = async (viewer: string) => (await ctx.as(viewer).get(`${chats}/unread-count`)).body;
    expect(await count(ctx.recipient)).toEqual({ count: 0 });

    // A message from one person, a share from another, and a conversation the viewer wrote in last.
    await ctx.as(ctx.sender).post(`${chats}/${ctx.recipient}/messages`).send({ body: "Hello" });
    const { issue, comment } = await ctx.task("open");
    await ctx
      .as(third)
      .post(`/api/companies/${ctx.companyId}/chat-shares`)
      .send({ issueId: issue.id, items: [{ type: "comment", id: comment.id }], recipients: [{ type: "user", id: ctx.recipient }] });
    await ctx.as(ctx.recipient).post(`${chats}/${fourth}/messages`).send({ body: "Mine" });
    expect(await count(ctx.recipient)).toEqual({ count: 2 });
    // The senders have nothing unread, and a read takes a conversation off the count.
    expect(await count(ctx.sender)).toEqual({ count: 0 });
    await ctx.as(ctx.recipient).post(`${chats}/${ctx.sender}/read`).send({});
    expect(await count(ctx.recipient)).toEqual({ count: 1 });

    // A read that landed between a send's two writes: the conversation's time
    // is not after the read time, but its message is. It still counts.
    const [chat] = await db.select().from(directChats).where(or(eq(directChats.userLowId, ctx.sender), eq(directChats.userHighId, ctx.sender)));
    const [message] = await db.select().from(directChatMessages).where(eq(directChatMessages.chatId, chat!.id));
    const before = new Date(message!.createdAt.getTime() - 1000);
    await db.update(directChats).set({ lastMessageAt: before, userLowLastReadAt: before, userHighLastReadAt: before }).where(eq(directChats.id, chat!.id));
    expect(await count(ctx.recipient)).toEqual({ count: 2 });
  });

  it("pages through the caller's conversations, so an older one stays reachable", async () => {
    const ctx = await seed();
    const chats = `/api/companies/${ctx.companyId}/direct-chats`;
    const others = [ctx.recipient, await ctx.human(), await ctx.human(), await ctx.human(), await ctx.human()];
    for (const other of others) await ctx.as(ctx.sender).post(`${chats}/${other}/messages`).send({ body: "Hello" });
    // Two conversations last active in the same millisecond straddle a page boundary.
    const at = new Date("2026-12-01T10:00:00.000Z");
    await db.update(directChats).set({ lastMessageAt: at }).where(inArray(directChats.userHighId, [others[1]!, others[2]!]));
    await db.update(directChats).set({ lastMessageAt: at }).where(inArray(directChats.userLowId, [others[1]!, others[2]!]));

    const seen: string[] = [];
    let before: string | null = null;
    let pages = 0;
    do {
      const page = await ctx.as(ctx.sender).get(chats).query({ limit: 2, ...(before ? { before } : {}) });
      expect(page.status).toBe(200);
      seen.push(...page.body.map((chat: { userId: string }) => chat.userId));
      before = page.body.length >= 2 ? page.body[1].lastMessageAt : null;
      pages += 1;
    } while (before && pages < 10);
    expect([...seen].sort()).toEqual([...others].sort());
    expect((await ctx.as(ctx.sender).get(chats).query({ before: "yesterday" })).status).toBeGreaterThanOrEqual(400);
  });

  it("answers 404 while the experimental setting is off", async () => {
    const ctx = await seed({ enabled: false });
    expect((await ctx.as(ctx.sender).get(`/api/companies/${ctx.companyId}/direct-chats`)).status).toBe(404);
    const res = await ctx.as(ctx.sender).get(`/api/companies/${ctx.companyId}/chat-shares/received`);
    expect(res.status).toBe(404);
  });
});
