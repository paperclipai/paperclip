import { randomUUID } from "node:crypto";
import { channelMembers, channels, channelThreads, channelThreadStates, companies, createDb, issueComments, issues } from "@paperclipai/db";
import type { ChannelThreadsInboxPage, ChannelTimelineEntry } from "@paperclipai/shared";
import { eq, sql } from "drizzle-orm";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/index.js";
import { channelRoutes } from "../routes/channels.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const userId = "threads-board";
const companyId = randomUUID();
const otherCompanyId = randomUUID();
const channelIds = { general: randomUUID(), launch: randomUUID(), private: randomUUID() };
const inboxPath = `/api/companies/${companyId}/channel-threads`;

describe.skipIf(!support.supported)("Channels board thread inbox and timeline", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let app: ReturnType<typeof express>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-channels-inbox-");
    db = createDb(database.connectionString);
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = req.header("x-test-agent")
        ? { type: "agent", source: "agent_key", companyId, agentId: randomUUID() }
        : { type: "board", source: "session", companyIds: [companyId], userId };
      next();
    });
    app.use("/api", channelRoutes(db));
    app.use(errorHandler);
    await db.insert(companies).values([
      { id: companyId, name: "Threads", issuePrefix: "THR" },
      { id: otherCompanyId, name: "Other", issuePrefix: "OTH" },
    ]);
    await db.insert(channels).values(Object.entries(channelIds).map(([name, id]) => ({
      id, name, companyId, isPrivate: name === "private",
    })));
    await db.insert(channelMembers).values({ channelId: channelIds.general, companyId, userId });
  }, 60_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seedThread(channelId: string, title: string, authorUserId: string) {
    const id = randomUUID();
    const issueId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title, scope: "channel", originKind: "channel_thread", originId: id });
    await db.insert(channelThreads).values({ id, issueId, channelId, title, companyId, createdByUserId: authorUserId });
    await db.insert(issueComments).values({
      issueId, companyId, authorUserId, body: `Opening post for ${title}`, createdAt: new Date("2026-11-01T00:00:00Z"),
    });
    return { id, issueId };
  }

  it("returns participating threads across visible channels, with stable keyset paging through exact and sub-millisecond ties", async () => {
    const rows = [];
    for (let index = 0; index < 33; index++) {
      rows.push(await seedThread(index % 2 ? channelIds.general : channelIds.launch, `Thread ${index}`, userId));
    }
    const timestamps = ["2026-11-02T00:00:00.000001Z", "2026-11-02T00:00:00.000002Z"];
    await db.update(channelThreads).set({ lastActivityAt: sql`${timestamps[0]}::timestamptz` });
    await db.update(channelThreads).set({ lastActivityAt: sql`${timestamps[1]}::timestamptz` }).where(eq(channelThreads.id, rows[0]!.id));
    const firstThread = rows[0]!;
    await db.insert(issueComments).values({
      companyId, issueId: firstThread.issueId, body: "Later reply", authorUserId: "other-user",
      createdAt: new Date("2026-11-02T00:00:00Z"),
    });
    await db.insert(channelThreadStates).values({ companyId, threadId: firstThread.id, userId, muted: true });
    const joinedOnly = await seedThread(channelIds.general, "Joined only", "other-user");
    const privateThread = await seedThread(channelIds.private, "Private", userId);
    const saved = await seedThread(channelIds.launch, "Saved", "other-user");
    await db.insert(channelThreadStates).values({ companyId, threadId: saved.id, userId, saved: true });
    const archived = await seedThread(channelIds.launch, "Archived", userId);
    await db.update(channelThreads).set({ archivedAt: new Date() }).where(eq(channelThreads.id, archived.id));

    const first: ChannelThreadsInboxPage = (await request(app).get(inboxPath).query({ view: "inbox" }).expect(200)).body;
    expect(first.threads).toHaveLength(30);
    expect(first.threads[0]).toMatchObject({ id: saved.id, saved: true });
    expect(first.threads[1]).toMatchObject({
      id: firstThread.id, preview: "Opening post for Thread 0", replyCount: 1, unreadCount: 1, muted: true,
    });
    expect(first.nextCursor?.before).toBe(timestamps[0]);

    const next: ChannelThreadsInboxPage = (await request(app).get(inboxPath).query({ view: "inbox", ...first.nextCursor }).expect(200)).body;
    const ids = [...first.threads, ...next.threads].map(thread => thread.id);
    const expectedTies = rows.slice(1).map(row => row.id).sort().reverse();
    expect(ids).toEqual([saved.id, firstThread.id, ...expectedTies]);
    expect(ids).not.toContain(joinedOnly.id);
    expect(ids).not.toContain(privateThread.id);
    expect(next.nextCursor).toBeNull();

    await request(app).get(inboxPath).query({ view: "inbox", beforeId: rows[0]!.id }).expect(400);
    await request(app).get(inboxPath).query({ view: "inbox" }).set("x-test-agent", "1").expect(403);
    await request(app).get(`/api/companies/${otherCompanyId}/channel-threads?view=inbox`).expect(403);
    await request(app).get(`/api/channel-threads/${privateThread.id}`).expect(404);
  });

  it("projects only opted-in replies, keeps retries idempotent, and advances read state through the displayed message", async () => {
    const thread = await seedThread(channelIds.general, "Launch notes", "other-user");
    const base = `/api/channel-threads/${thread.id}`;
    await request(app).post(`${base}/messages`).send({ body: "Thread only" }).expect(201);
    const input = { body: "Shared reply", alsoSendToChannel: true, clientRequestId: randomUUID() };
    const shared = await request(app).post(`${base}/messages`).send(input).expect(201);
    await request(app).post(`${base}/messages`).send(input).expect(201, shared.body);
    const [later] = await db.insert(issueComments).values({
      companyId, issueId: thread.issueId, authorUserId: "other-user", body: "New reply",
      createdAt: new Date(Date.now() + 1_000),
    }).returning({ id: issueComments.id });
    await request(app).put(`${base}/state`).send({ read: true, throughMessageId: shared.body.id }).expect(200);
    const detail = await request(app).get(base).expect(200);
    expect(detail.body.firstUnreadMessageId).toBe(later!.id);

    const timeline: ChannelTimelineEntry[] = (await request(app).get(inboxPath)
      .query({ view: "timeline", channelId: channelIds.general }).expect(200)).body;
    const sharedReplies = timeline.filter(entry => entry.kind === "sharedReply");
    expect(sharedReplies).toMatchObject([{
      threadId: thread.id, unread: false, message: { id: shared.body.id, body: input.body },
    }]);
    expect(timeline).toContainEqual(expect.objectContaining({
      kind: "thread", unread: false, thread: expect.objectContaining({ id: thread.id }),
    }));
    expect(timeline.some(entry => entry.kind === "thread" && entry.unread)).toBe(true);
  });
});
