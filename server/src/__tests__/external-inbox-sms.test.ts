import { randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import express from "express";
import pino from "pino";
import request from "supertest";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { companies, createDb, externalInboxItems, externalInboxSources } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { errorHandler } from "../middleware/error-handler.js";
import { HTTP_LOG_REDACT_PATHS } from "../middleware/http-log-redaction.js";
import { isPrivateWebhookHttpRequest } from "../middleware/http-log-policy.js";
import { createHttpLogger } from "../middleware/logger.js";
import { actorMiddleware } from "../middleware/auth.js";
import { externalInboxSmsRoutes, SMS_WEBHOOK_MOUNT, smsWebhookBodyParser } from "../routes/external-inbox-sms.js";
import { attentionService } from "../services/attention.ts";
import {
  createSmsRateLimiter,
  generateSmsToken,
  hashSmsToken,
  parseDuration,
  parseForwardedText,
  parsePhoneEvent,
  phoneEventFromTrigger,
  smsDedupKey,
  smsInboxService,
  smsTokenMatches,
} from "../services/external-inbox/sms.ts";

const NOW = new Date("2026-12-01T12:00:00Z");

describe("Texts webhook parsing", () => {
  it("accepts the field names different forwarder apps use", () => {
    const variants = [
      { from: "+15551234567", text: "hi", sentStamp: 1764590400000 },
      { sender: "+15551234567", message: "hi", receivedStamp: "1764590400000" },
      { number: "+15551234567", body: "hi", timestamp: 1764590400 },
      { from: "+15551234567", content: "hi", timestamp: "2025-12-01T12:00:00Z" },
    ];
    for (const body of variants) {
      expect(parseForwardedText(body, NOW)).toMatchObject({
        sender: "+15551234567",
        text: "hi",
        receivedAt: new Date("2025-12-01T12:00:00Z"),
        stampFromPhone: true,
      });
    }
  });

  it("falls back to the server time and rejects texts with no sender", () => {
    expect(parseForwardedText({ from: "Mom", text: "call me" }, NOW)).toMatchObject({ receivedAt: NOW, stampFromPhone: false });
    expect(parseForwardedText({ text: "orphan" }, NOW)).toBeNull();
    expect(parseForwardedText({ from: "Mom" }, NOW)).toBeNull();
    expect(parseForwardedText(["from", "text"], NOW)).toBeNull();
    expect(parseForwardedText(null, NOW)).toBeNull();
  });

  it("gives the same text the same dedup key, and a different text a different one", () => {
    const a = parseForwardedText({ from: "Mom", text: "call me", timestamp: 1764590400000 })!;
    const b = parseForwardedText({ sender: "Mom", message: "call me", sentStamp: "1764590400000" })!;
    const c = parseForwardedText({ from: "Mom", text: "call me now", timestamp: 1764590400000 })!;
    expect(smsDedupKey(a)).toBe(smsDedupKey(b));
    expect(smsDedupKey(a)).not.toBe(smsDedupKey(c));
    const noStamp1 = parseForwardedText({ from: "Mom", text: "x" }, new Date("2026-12-01T12:00:05Z"))!;
    const noStamp2 = parseForwardedText({ from: "Mom", text: "x" }, new Date("2026-12-01T12:00:40Z"))!;
    expect(smsDedupKey(noStamp1)).toBe(smsDedupKey(noStamp2));
  });

  it("reads a Message487 notification: the conversation as sender, the app, and its event id", () => {
    const body = {
      schema_version: 1,
      event_id: "evt-123",
      device_id: "dev",
      message_type: "notification",
      occurred_at: "2025-12-01T12:00:00Z",
      source: "com.google.android.apps.messaging",
      source_name: "Messages",
      title: "Escrow Officer",
      text: "Docs are ready to sign",
      images: [{ mime_type: "image/png", data_base64: "AAAA" }],
    };
    const parsed = parseForwardedText(body, NOW)!;
    expect(parsed).toMatchObject({
      sender: "Escrow Officer",
      text: "Docs are ready to sign",
      app: "Messages",
      eventId: "evt-123",
      receivedAt: new Date("2025-12-01T12:00:00Z"),
      stampFromPhone: true,
    });
    // A retry carries the same event id, so it dedups even if the text changed in between.
    expect(smsDedupKey(parsed)).toBe(smsDedupKey(parseForwardedText({ ...body, text: "Docs are ready" }, NOW)!));
    expect(smsDedupKey(parsed)).not.toBe(smsDedupKey(parseForwardedText({ ...body, event_id: "evt-124" }, NOW)!));
    // An SMS from the same app keeps its number as the sender.
    expect(parseForwardedText({ message_type: "sms", source: "android", sender: "+15551234567", text: "hi" }, NOW))
      .toMatchObject({ sender: "+15551234567" });
  });

  it("checks tokens against the stored hash", () => {
    const token = generateSmsToken();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hash = hashSmsToken(token);
    expect(hash).not.toContain(token);
    expect(smsTokenMatches(token, hash)).toBe(true);
    expect(smsTokenMatches(generateSmsToken(), hash)).toBe(false);
    expect(smsTokenMatches(token, null)).toBe(false);
    expect(smsTokenMatches(token, "short")).toBe(false);
  });

  it("rate-limits per token", () => {
    const allow = createSmsRateLimiter({ limit: 2, windowMs: 1000 });
    expect([allow("a", 0), allow("a", 1), allow("a", 2), allow("b", 2), allow("a", 1001)]).toEqual([true, true, false, true, true]);
  });

  it("treats the webhook path as private in request logs", () => {
    expect(isPrivateWebhookHttpRequest("POST", "/api/external-inbox/webhooks/sms/abc")).toBe(true);
    expect(isPrivateWebhookHttpRequest("POST", "/api/companies/c/external-inbox/sms")).toBe(false);
  });
});


describe("Phone events", () => {
  function ok(body: unknown) {
    const parsed = parsePhoneEvent(body, NOW);
    if (!parsed.ok) throw new Error(parsed.error);
    return parsed.event;
  }

  it("reads each type from the five-macro bodies", () => {
    expect(ok({ type: "sms_in", from: "+1555", text: "hi" })).toMatchObject({ type: "sms_in", sender: "+1555", text: "hi", durationSeconds: null });
    expect(ok({ type: "sms_out", to: "+1555", text: "on my way" })).toMatchObject({ type: "sms_out", sender: "+1555", text: "on my way" });
    expect(ok({ type: "sms_out", recipient: "+1666", text: "x" }).sender).toBe("+1666");
    expect(ok({ type: "sms_out", number: "+1777", text: "x" }).sender).toBe("+1777");
    expect(ok({ type: "call_in", from: "+1555", duration: "2:05" })).toMatchObject({ type: "call_in", sender: "+1555", text: "", durationSeconds: 125 });
    expect(ok({ type: "call_out", to: "+1555", duration: 42 })).toMatchObject({ type: "call_out", sender: "+1555", durationSeconds: 42 });
    expect(ok({ type: "CALL_MISSED", from: "+1555" })).toMatchObject({ type: "call_missed", sender: "+1555", text: "", durationSeconds: null });
  });

  it("drops MacroDroid {magic_text} the trigger didn't fill", () => {
    expect(ok({ event: "Notification Received", number: "{sms_number}{call_number}Mom", text: "{sms_message}see you at 5", name: "{sms_name}{call_name}Mom" }))
      .toMatchObject({ type: "sms_in", sender: "Mom", text: "see you at 5" });
    expect(ok({ event: "Call Incoming", number: "{sms_number}+15550001111{not_title}", text: "{sms_message}{notification}" }))
      .toMatchObject({ type: "call_in", sender: "+15550001111", text: "" });
    expect(ok({ from: "Mom", text: "use {curly} braces" }).text).toBe("use {curly} braces");
  });

  it("treats a body with no type as an incoming text, as before", () => {
    expect(ok({ from: "Mom", text: "call me" })).toMatchObject({ type: "sms_in", sender: "Mom", text: "call me" });
    const missing = parsePhoneEvent({ from: "Mom" }, NOW);
    expect(missing).toEqual({ ok: false, error: "Send JSON with a sender (from) and a message (text)" });
  });

  it("rejects an unknown type with a clear message", () => {
    const parsed = parsePhoneEvent({ type: "fax_in", from: "+1555" }, NOW);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toMatch(/Unknown type "fax_in".*sms_in, sms_out, call_in, call_out, call_missed/);
    expect(parsePhoneEvent({ type: "sms_out", text: "no recipient" }, NOW)).toEqual({ ok: false, error: "Send JSON with a recipient (to) and a message (text)" });
  });

  it("reads durations as seconds, mm:ss or hh:mm:ss", () => {
    expect([parseDuration(90), parseDuration("90"), parseDuration("01:30"), parseDuration("1:00:05"), parseDuration("[call_duration]"), parseDuration(""), parseDuration("soon")])
      .toEqual([90, 90, 90, 3605, null, null, null]);
  });

  it("maps MacroDroid trigger names", () => {
    expect(phoneEventFromTrigger("SMS Received")).toBe("sms_in");
    expect(phoneEventFromTrigger("Incoming Text Message")).toBe("sms_in");
    expect(phoneEventFromTrigger("sms sent")).toBe("sms_out");
    expect(phoneEventFromTrigger("SMS Outgoing")).toBe("sms_out");
    expect(phoneEventFromTrigger("Call Incoming (Ended)")).toBe("call_in");
    expect(phoneEventFromTrigger("Call Outgoing (Ended)")).toBe("call_out");
    expect(phoneEventFromTrigger("Call Missed")).toBe("call_missed");
    expect(phoneEventFromTrigger("Battery Low")).toBeNull();
  });

  it("reads the single-macro body, ignoring tags MacroDroid left unfilled", () => {
    const single = (event: string, number: string, text: string, duration: string) => ({ event, number, text, duration });
    expect(ok(single("SMS Received", "+1555[call_number]", "hi there", "[call_duration]")))
      .toMatchObject({ type: "sms_in", sender: "+1555", text: "hi there", durationSeconds: null });
    expect(ok(single("SMS Sent", "[sms_number]+1666", "ok", "")))
      .toMatchObject({ type: "sms_out", sender: "+1666", text: "ok" });
    expect(ok(single("Call Incoming (Ended)", "[sms_number]+1777", "[sms_message]", "0:45")))
      .toMatchObject({ type: "call_in", sender: "+1777", text: "", durationSeconds: 45 });
    expect(ok(single("Call Outgoing", "+1888", "[sms_message]", "75")))
      .toMatchObject({ type: "call_out", sender: "+1888", durationSeconds: 75 });
    expect(ok(single("Call Missed", "+1999", "", "[call_duration]")))
      .toMatchObject({ type: "call_missed", sender: "+1999" });
    expect(ok(single("Call Missed", "[sms_number][call_number]", "", ""))).toMatchObject({ type: "call_missed", sender: "Unknown number" });
  });

  it("falls back to an incoming text when the event is unknown, else 400", () => {
    expect(ok({ event: "Something", number: "+1555", text: "hello", duration: "[call_duration]" })).toMatchObject({ type: "sms_in", text: "hello" });
    const call = parsePhoneEvent({ event: "Something", number: "+1555", text: "[sms_message]", duration: "1:00" }, NOW);
    expect(call.ok).toBe(false);
    expect(!call.ok && call.error).toMatch(/Unknown event "Something"/);
    expect(parsePhoneEvent({ event: "[trigger_that_fired]", number: "+1555", text: "[sms_message]" }, NOW).ok).toBe(false);
  });

  it("dedups by type: the same number and time can be a text and a call", () => {
    const text = ok({ type: "sms_out", to: "+1555", text: "x", timestamp: 1764590400000 });
    const call = ok({ type: "call_out", to: "+1555", duration: 5, timestamp: 1764590400000 });
    expect(smsDedupKey(text)).not.toBe(smsDedupKey(call));
    expect(smsDedupKey(call)).toMatch(/^call_out:/);
  });
});

const externalUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_ATTENTION_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalUrl ? { supported: true, reason: undefined } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const OWNER = "board-owner";

describeEmbeddedPostgres("Texts webhook", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    if (!externalUrl) tempDb = await startEmbeddedPostgresTestDatabase("paperclip-external-inbox-sms-");
    db = createDb(externalUrl ?? tempDb!.connectionString);
    if (externalUrl) await db.execute(sql`TRUNCATE TABLE companies CASCADE`);
  }, 20_000);

  afterEach(async () => {
    await db.delete(externalInboxItems);
    await db.delete(externalInboxSources);
    await db.delete(companies);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  /** The app as mounted in production: 16 KB parser, request logger, actor middleware (local_trusted), routes. */
  function buildApp(logs: string[], options: { limit?: number; board?: boolean } = {}) {
    const stream = new Writable({ write(chunk, _encoding, callback) { logs.push(chunk.toString()); callback(); } });
    const app = express();
    app.use(SMS_WEBHOOK_MOUNT, smsWebhookBodyParser);
    app.use(express.json());
    app.use(createHttpLogger(pino({ redact: [...HTTP_LOG_REDACT_PATHS] }, stream)));
    app.use(actorMiddleware(db, {
      deploymentMode: "local_trusted",
      localAgentProcessBoundary: options.board
        ? { grantsImplicitBoard: async () => true } as unknown as Parameters<typeof actorMiddleware>[1]["localAgentProcessBoundary"]
        : null,
    }));
    const api = express.Router();
    api.use((req, _res, next) => {
      // In local_trusted every other request is the board; the webhook must not be.
      if (req.path.startsWith("/external-inbox/webhooks/") && req.actor.type !== "none") throw new Error("webhook got an actor");
      next();
    });
    api.use(externalInboxSmsRoutes(db, { rateLimit: createSmsRateLimiter({ limit: options.limit ?? 5 }) }));
    app.use("/api", api);
    app.use(errorHandler);
    return app;
  }

  async function enable(userId = OWNER) {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Veto", issuePrefix: "VET" });
    const { token, source } = await smsInboxService(db).setSmsSource({ companyId, userId, account: "Pixel", enabled: true });
    expect(source).toMatchObject({ source: "sms", account: "Pixel", enabled: true, webhookSet: true });
    return { companyId, token: token! };
  }

  it("stores a text once for a good token, and shows it in the owner's inbox", async () => {
    const { companyId, token } = await enable();
    const app = buildApp([]);
    const body = { from: "+15551234567", text: "Running late, 10 min", sentStamp: 1764590400000 };
    const first = await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send(body);
    expect(first.status).toBe(201);
    const again = await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send({ sender: body.from, message: body.text, timestamp: body.sentStamp });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ ok: true, duplicate: true, status: "accepted" });

    const rows = await db.select().from(externalInboxItems);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "sms", account: "Pixel", sender: "+15551234567", snippet: "Running late, 10 min", status: "open" });

    const feed = await attentionService(db).list(companyId, { userId: OWNER });
    const texts = feed.items.filter(item => item.sourceKind === "external_item");
    expect(texts).toHaveLength(1);
    expect(texts[0]!.detail).toMatchObject({ kind: "external", source: "sms", from: "+15551234567", snippet: "Running late, 10 min", actions: [] });
  });

  it("puts incoming texts and missed calls in the inbox, and keeps the rest as context", async () => {
    const { companyId, token } = await enable();
    const app = buildApp([], { limit: 20 });
    const url = `/api/external-inbox/webhooks/sms/${token}`;
    const bodies = [
      { type: "sms_in", from: "+1111", text: "in", timestamp: 1764590400000 },
      { type: "sms_out", to: "+2222", text: "out", timestamp: 1764590460000 },
      { type: "call_in", from: "+3333", duration: "1:05", timestamp: 1764590520000 },
      { type: "call_out", to: "+4444", duration: "30", timestamp: 1764590580000 },
      { type: "call_missed", from: "+5555", timestamp: 1764590640000 },
      { from: "+6666", text: "no type", timestamp: 1764590700000 },
    ];
    for (const body of bodies) expect((await request(app).post(url).send(body)).status).toBe(201);
    expect((await request(app).post(url).send(bodies[3])).status).toBe(200);
    const bad = await request(app).post(url).send({ type: "fax_in", from: "+1" });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain("Unknown type");

    const rows = await db.select().from(externalInboxItems);
    expect(rows).toHaveLength(6);
    const byNumber = Object.fromEntries(rows.map(row => [row.sender, row]));
    expect(byNumber["+1111"]).toMatchObject({ status: "open", title: "+1111", snippet: "in", payload: { type: "sms_in", direction: "in" } });
    expect(byNumber["+2222"]).toMatchObject({ status: "context", title: "Text to +2222", payload: { type: "sms_out", direction: "out" } });
    expect(byNumber["+3333"]).toMatchObject({ status: "context", title: "Call from +3333 (1:05)", snippet: null, payload: { type: "call_in", durationSeconds: 65 } });
    expect(byNumber["+4444"]).toMatchObject({ status: "context", title: "Call to +4444 (0:30)", payload: { type: "call_out", durationSeconds: 30 } });
    expect(byNumber["+5555"]).toMatchObject({ status: "open", title: "Missed call from +5555", snippet: null, payload: { type: "call_missed" } });
    expect(byNumber["+6666"]).toMatchObject({ status: "open", payload: { type: "sms_in" } });

    const feed = await attentionService(db).list(companyId, { userId: OWNER });
    const titles = feed.items.filter(item => item.sourceKind === "external_item").map(item => item.subject.title).sort();
    expect(titles).toEqual(["+1111", "+6666", "Missed call from +5555"]);
    const [status] = (await smsInboxService(db).listSources(companyId, OWNER));
    expect(status!.openCount).toBe(3);

    const activity = await smsInboxService(db).recentActivity({ companyId, userId: OWNER });
    expect(activity.map(item => item.type)).toEqual(["sms_in", "call_missed", "call_out", "call_in", "sms_out", "sms_in"]);
    expect(activity[2]).toMatchObject({ direction: "out", number: "+4444", text: null, durationSeconds: 30, inInbox: false });
    expect(activity[4]).toMatchObject({ direction: "out", number: "+2222", text: "out", inInbox: false });
    expect(await smsInboxService(db).recentActivity({ companyId, userId: "someone-else" })).toEqual([]);
    expect(await smsInboxService(db).recentActivity({ companyId, limit: 2 })).toHaveLength(2);
  });

  it("serves recent phone activity to the signed-in board user", async () => {
    const { companyId, token } = await enable("local-board");
    const app = buildApp([], { board: true });
    await request(app).post(`/api/external-inbox/webhooks/sms/${token}`)
      .send({ event: "Call Outgoing (Ended)", number: "[sms_number]+15550001111", text: "[sms_message]", duration: "3:00" });
    const res = await request(app).get(`/api/companies/${companyId}/phone-activity?limit=10`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body.items).toEqual([expect.objectContaining({
      type: "call_out", direction: "out", number: "+15550001111", text: null, durationSeconds: 180, inInbox: false,
    })]);
    expect((await request(app).get(`/api/companies/${companyId}/phone-activity?limit=0`)).status).toBe(400);
  });

  it("returns the same 401 for a malformed, unknown, old or switched-off token", async () => {
    const { companyId, token } = await enable();
    const app = buildApp([]);
    const body = { from: "Mom", text: "hi" };
    const malformed = await request(app).post("/api/external-inbox/webhooks/sms/nope").send(body);
    const unknown = await request(app).post(`/api/external-inbox/webhooks/sms/${generateSmsToken()}`).send(body);
    const { token: fresh } = await smsInboxService(db).setSmsSource({ companyId, userId: OWNER, account: "Pixel", enabled: true, regenerate: true });
    const old = await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send(body);
    expect((await request(app).post(`/api/external-inbox/webhooks/sms/${fresh}`).send(body)).status).toBe(201);
    await smsInboxService(db).setSmsSource({ companyId, userId: OWNER, account: "Pixel", enabled: false });
    const off = await request(app).post(`/api/external-inbox/webhooks/sms/${fresh}`).send(body);
    for (const res of [malformed, unknown, old, off]) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(malformed.body);
    }
    const [row] = await db.select().from(externalInboxSources);
    expect(row!.webhookSecretHash).toBeNull();
  });

  it("acknowledges a forwarder test without storing it, and accepts a message with small images", async () => {
    const { token } = await enable();
    const app = buildApp([]);
    const ping = await request(app).post(`/api/external-inbox/webhooks/sms/${token}`)
      .set("Authorization", `Bearer ${token}`)
      .send({ schema_version: 1, event_id: "evt-test", message_type: "test", text: "Test" });
    expect(ping.status).toBe(200);
    expect(ping.body).toEqual({ ok: true, test: true, status: "accepted", event_id: "evt-test" });
    expect(await db.select().from(externalInboxItems)).toHaveLength(0);

    const withImages = {
      event_id: "evt-img", message_type: "notification", source_name: "WhatsApp", title: "Dana",
      text: "Photo of the counter", occurred_at: "2025-12-01T12:00:00Z",
      images: [{ mime_type: "image/jpeg", data_base64: "A".repeat(400_000) }],
    };
    const posted = await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send(withImages);
    expect(posted.status).toBe(201);
    expect(posted.body).toEqual({ ok: true, duplicate: false, status: "accepted", event_id: "evt-img" });
    const [row] = await db.select().from(externalInboxItems);
    expect(row).toMatchObject({ sender: "Dana", snippet: "Photo of the counter", payload: { app: "WhatsApp" } });
    expect(JSON.stringify(row!.payload)).not.toContain("AAAA");
  });

  it("rejects bodies over 1 MB and rate-limits a token", async () => {
    const { token } = await enable();
    const app = buildApp([]);
    const big = await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send({ from: "x", text: "a".repeat(1_100_000) });
    expect(big.status).toBe(413);
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      statuses.push((await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send({ from: "x", text: `n${i}` })).status);
    }
    expect(statuses.slice(0, 5).every(status => status === 201)).toBe(true);
    expect(statuses[5]).toBe(429);
  });

  /** Routes behind a fixed actor, to read the texts as an agent. */
  function buildAppAs(actor: Record<string, unknown>) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      (req as unknown as { actor: unknown }).actor = actor;
      next();
    });
    app.use("/api", externalInboxSmsRoutes(db));
    app.use(errorHandler);
    return app;
  }

  it("lets the company's agents read texts, newest first and filtered, and nothing else", async () => {
    const { companyId, token } = await enable();
    const webhook = buildApp([]);
    const send = (body: Record<string, unknown>) => request(webhook).post(`/api/external-inbox/webhooks/sms/${token}`).send(body);
    await send({ event_id: "e1", title: "Dana", source_name: "Messages", text: "Lockbox code changed", occurred_at: "2025-12-01T10:00:00Z" });
    await send({ event_id: "e2", title: "Sam", source_name: "WhatsApp", text: "Inspection moved to Friday", occurred_at: "2025-12-01T11:00:00Z" });
    await send({ from: "+15551234567", text: "Your code is 123456", timestamp: "2025-12-01T12:00:00Z" });

    const agent = buildAppAs({ type: "agent", agentId: randomUUID(), companyId, source: "agent_key" });
    const all = await request(agent).get(`/api/companies/${companyId}/texts`);
    expect(all.status).toBe(200);
    expect(all.body.readOnly).toBe(true);
    expect(all.body.texts.map((t: { from: string }) => t.from)).toEqual(["+15551234567", "Sam", "Dana"]);
    expect(all.body.texts[1]).toMatchObject({ phone: "Pixel", from: "Sam", app: "WhatsApp", text: "Inspection moved to Friday", receivedAt: "2025-12-01T11:00:00.000Z" });

    const byWord = await request(agent).get(`/api/companies/${companyId}/texts`).query({ q: "lockbox" });
    expect(byWord.body.texts.map((t: { from: string }) => t.from)).toEqual(["Dana"]);
    const bySender = await request(agent).get(`/api/companies/${companyId}/texts`).query({ from: "sa", limit: 1 });
    expect(bySender.body.texts.map((t: { from: string }) => t.from)).toEqual(["Sam"]);
    const since = await request(agent).get(`/api/companies/${companyId}/texts`).query({ since: "2025-12-01T10:30:00Z", before: "2025-12-01T11:30:00Z" });
    expect(since.body.texts.map((t: { from: string }) => t.from)).toEqual(["Sam"]);
    expect((await request(agent).get(`/api/companies/${companyId}/texts`).query({ limit: 999 })).status).toBe(400);
    // A wildcard in the search is matched literally.
    expect((await request(agent).get(`/api/companies/${companyId}/texts`).query({ q: "%" })).body.texts).toEqual([]);

    // /texts is phone-activity limited to messages: a missed call shows in one, not the other.
    await send({ type: "call_missed", from: "+15559990000", timestamp: "2025-12-01T13:00:00Z" });
    expect((await request(agent).get(`/api/companies/${companyId}/texts`)).body.texts).toHaveLength(3);
    const activity = await request(agent).get(`/api/companies/${companyId}/phone-activity`).query({ q: "inspection" });
    expect(activity.status).toBe(200);
    expect(activity.body.items).toEqual([expect.objectContaining({ type: "sms_in", number: "Sam", app: "WhatsApp", inInbox: true })]);
    const calls = await request(agent).get(`/api/companies/${companyId}/phone-activity`).query({ type: "call_missed,call_in" });
    expect(calls.body.items.map((i: { number: string }) => i.number)).toEqual(["+15559990000"]);
    expect((await request(agent).get(`/api/companies/${companyId}/phone-activity`).query({ type: "fax" })).status).toBe(400);

    const otherCompanyAgent = buildAppAs({ type: "agent", agentId: randomUUID(), companyId: randomUUID(), source: "agent_key" });
    expect((await request(otherCompanyAgent).get(`/api/companies/${companyId}/texts`)).status).toBe(403);
    // Agents cannot turn Texts on, mint a URL or see the sources.
    expect((await request(agent).put(`/api/companies/${companyId}/external-inbox/sms`).send({ account: "Pixel", enabled: true })).status).toBe(403);
    expect((await request(agent).get(`/api/companies/${companyId}/external-inbox/sms`)).status).toBe(403);
  });

  it("has no route that could send, reply or forward", () => {
    const router = externalInboxSmsRoutes(db) as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> };
    const routes = router.stack.filter(layer => layer.route).map(layer => ({
      path: layer.route!.path,
      methods: Object.keys(layer.route!.methods).sort(),
    }));
    expect(routes).toEqual([
      { path: "/companies/:companyId/external-inbox/sms", methods: ["get"] },
      { path: "/companies/:companyId/external-inbox/sms", methods: ["put"] },
      { path: "/companies/:companyId/phone-activity", methods: ["get"] },
      { path: "/companies/:companyId/texts", methods: ["get"] },
      { path: "/external-inbox/webhooks/sms/:token", methods: ["post"] },
    ]);
  });

  it("never logs the token or the message body", async () => {
    const { token } = await enable();
    const logs: string[] = [];
    const app = buildApp(logs);
    const secret = "the-private-message-canary";
    await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send({ from: "+15550000000", text: secret });
    await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).send({ from: "+15550000000" });
    await request(app).post(`/api/external-inbox/webhooks/sms/${token}x`).send({ from: "+15550000000", text: secret });
    await request(app).post(`/api/external-inbox/webhooks/sms/${token}`).set("Content-Type", "application/json").send(`{"text":"${secret}",`);
    const output = logs.join("");
    expect(output).toContain("/api/external-inbox/webhooks/sms/:token");
    expect(output).not.toContain(token);
    expect(output).not.toContain(secret);
    expect(output).not.toContain("+15550000000");
  });
});
