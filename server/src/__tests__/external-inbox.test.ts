import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { companies, createDb, externalInboxItems, externalInboxSources, inboxDismissals } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { attentionService } from "../services/attention.ts";
import { externalInboxService, type ExternalInboxDeps } from "../services/external-inbox/service.ts";
import type { ExternalInboxFetchResult } from "../services/external-inbox/catalog.ts";
import { mapGmailThread } from "../services/external-inbox/gmail.ts";
import { mapCalendarInvite } from "../services/external-inbox/calendar.ts";

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const OWNER = "board-owner";
const OTHER = "board-other";
const ACCOUNT = "owner@example.com";

function thread(id: string, at: string, subject = `Subject ${id}`) {
  return {
    externalId: id, threadId: id, title: subject, sender: "Ana <ana@example.com>", snippet: null,
    url: `https://mail.google.com/mail/u/?authuser=owner#all/${id}`, receivedAt: new Date(at),
    payload: { labels: ["INBOX", "UNREAD"], unread: true },
  };
}

function fakeDeps(results: ExternalInboxFetchResult[]) {
  const queue = [...results];
  const deps: ExternalInboxDeps = {
    fetch: {
      gmail: vi.fn(async () => queue.shift() ?? { items: [], complete: true }),
      calendar: vi.fn(async () => ({ items: [], complete: true })),
      linear: vi.fn(async () => ({ items: [], complete: true })),
    },
    gmail: { archive: vi.fn(async () => {}), markRead: vi.fn(async () => {}), reply: vi.fn(async () => {}) },
    calendar: { respond: vi.fn(async () => {}) },
    linear: { comment: vi.fn(async () => {}) },
  };
  return deps;
}

describe("external inbox mapping", () => {
  it("maps a gog Gmail thread", () => {
    const item = mapGmailThread(ACCOUNT, {
      id: "t1", subject: "Lunch?", from: "Ana", internalDateIso: "2026-11-30T10:00:00Z", labels: ["INBOX", "UNREAD"], messageCount: 2,
    });
    expect(item).toMatchObject({ externalId: "t1", threadId: "t1", title: "Lunch?", sender: "Ana" });
    expect(item?.receivedAt?.toISOString()).toBe("2026-11-30T10:00:00.000Z");
    expect(item?.payload).toMatchObject({ unread: true, messageCount: 2 });
  });

  it("keeps only invites the user has not answered", () => {
    const base = { id: "e1", summary: "Sync", start: { dateTime: "2026-12-02T15:00:00Z" }, organizer: { email: "boss@example.com" } };
    expect(mapCalendarInvite(ACCOUNT, { ...base, attendees: [{ email: ACCOUNT, self: true, responseStatus: "needsAction" }] }))
      .toMatchObject({ externalId: "e1", title: "Sync", sender: "boss@example.com" });
    expect(mapCalendarInvite(ACCOUNT, { ...base, attendees: [{ email: ACCOUNT, self: true, responseStatus: "accepted" }] }))
      .toBeNull();
    expect(mapCalendarInvite(ACCOUNT, base)).toBeNull();
  });
});

describeEmbeddedPostgres("external inbox", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let companyId = "";

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-external-inbox-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    if (externalUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  }, 20_000);

  afterEach(async () => {
    await db.delete(externalInboxItems);
    await db.delete(externalInboxSources);
    await db.delete(inboxDismissals);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function setup(results: ExternalInboxFetchResult[]) {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Veto", issuePrefix: "VET" });
    const deps = fakeDeps(results);
    const svc = externalInboxService(db, deps);
    await svc.setSource({ companyId, userId: OWNER, source: "gmail", account: ACCOUNT, enabled: true });
    return { svc, deps };
  }

  it("does nothing for accounts that are switched off", async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Veto", issuePrefix: "VET" });
    const deps = fakeDeps([{ items: [thread("t1", "2026-11-30T10:00:00Z")], complete: true }]);
    const svc = externalInboxService(db, deps);
    await svc.setSource({ companyId, userId: OWNER, source: "gmail", account: ACCOUNT, enabled: false });
    expect(await svc.syncEnabled()).toBe(0);
    expect(deps.fetch.gmail).not.toHaveBeenCalled();
  });

  it("shows synced mail in the owner's inbox only", async () => {
    const { svc } = await setup([{ items: [thread("t1", "2026-11-30T10:00:00Z")], complete: true }]);
    await svc.syncEnabled();

    const feed = await attentionService(db).list(companyId, { userId: OWNER });
    const external = feed.items.filter(item => item.sourceKind === "external_item");
    expect(external).toHaveLength(1);
    expect(external[0]).toMatchObject({
      subject: { kind: "external", title: "Subject t1" },
      detail: { kind: "external", source: "gmail", account: ACCOUNT, actions: ["reply", "archive", "mark_read"] },
      audience: { kind: "user", userId: OWNER },
    });

    const otherFeed = await attentionService(db).list(companyId, { userId: OTHER });
    expect(otherFeed.items.filter(item => item.sourceKind === "external_item")).toHaveLength(0);
  });

  it("closes items that left the source and reopens them when they change", async () => {
    const { svc } = await setup([
      { items: [thread("t1", "2026-11-30T10:00:00Z"), thread("t2", "2026-11-30T11:00:00Z")], complete: true },
      { items: [thread("t2", "2026-11-30T11:00:00Z")], complete: true },
    ]);
    await svc.syncEnabled();
    await svc.syncEnabled();
    const rows = await db.select().from(externalInboxItems);
    expect(Object.fromEntries(rows.map(row => [row.externalId, row.status]))).toEqual({ t1: "done", t2: "open" });
  });

  it("runs only the clicked action, for the owner, and keeps it handled", async () => {
    const { svc, deps } = await setup([
      { items: [thread("t1", "2026-11-30T10:00:00Z")], complete: true },
      { items: [thread("t1", "2026-11-30T10:00:00Z")], complete: true },
      { items: [thread("t1", "2099-01-01T00:00:00Z")], complete: true },
    ]);
    await svc.syncEnabled();
    const [row] = await db.select().from(externalInboxItems);

    await expect(svc.runAction({ companyId, userId: OTHER, itemId: row.id, request: { action: "archive" } }))
      .rejects.toThrow(/not found/i);
    await expect(svc.runAction({ companyId, userId: OWNER, itemId: row.id, request: { action: "accept" } }))
      .rejects.toThrow(/not available/i);
    await expect(svc.runAction({ companyId, userId: OWNER, itemId: row.id, request: { action: "reply", body: "  " } }))
      .rejects.toThrow(/write something/i);
    expect(deps.gmail.archive).not.toHaveBeenCalled();
    expect(deps.gmail.reply).not.toHaveBeenCalled();

    const result = await svc.runAction({ companyId, userId: OWNER, itemId: row.id, request: { action: "reply", body: "On it" } });
    expect(result).toMatchObject({ ok: true, status: "done" });
    expect(deps.gmail.reply).toHaveBeenCalledWith(ACCOUNT, "t1", "On it");
    expect(deps.gmail.markRead).toHaveBeenCalledWith(ACCOUNT, "t1");

    // Seen again unchanged: stays handled. A newer message reopens it.
    await svc.syncEnabled();
    expect((await db.select().from(externalInboxItems))[0].status).toBe("done");
    await svc.syncEnabled();
    expect((await db.select().from(externalInboxItems))[0].status).toBe("open");
  });

  it("refuses actions once the account is switched off", async () => {
    const { svc, deps } = await setup([{ items: [thread("t1", "2026-11-30T10:00:00Z")], complete: true }]);
    await svc.syncEnabled();
    const [row] = await db.select().from(externalInboxItems);
    await svc.setSource({ companyId, userId: OWNER, source: "gmail", account: ACCOUNT, enabled: false });
    await expect(svc.runAction({ companyId, userId: OWNER, itemId: row.id, request: { action: "archive" } }))
      .rejects.toThrow(/switched off/i);
    expect(deps.gmail.archive).not.toHaveBeenCalled();
  });

  it("lets only one person connect an account", async () => {
    const { svc } = await setup([]);
    await expect(svc.setSource({ companyId, userId: OTHER, source: "gmail", account: ACCOUNT, enabled: true }))
      .rejects.toThrow(/someone else/i);
  });
});
