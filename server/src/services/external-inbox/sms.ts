import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gte, ilike, lt, or } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { externalInboxItems, externalInboxSources } from "@paperclipai/db";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { externalInboxService } from "./service.js";

/**
 * Texts: messages pushed from a forwarder app on the user's phone (SMS, or
 * message notifications from apps such as Google Messages and WhatsApp).
 * Receive and read only: nothing here can send from the phone. The phone POSTs
 * each message to a private webhook URL whose last path segment is a random
 * token; only a SHA-256 of that token is stored.
 */

export const SMS_WEBHOOK_PATH_PREFIX = "/api/external-inbox/webhooks/sms/";
/** Longest text kept. The request body is capped at 1 MB; images in it are dropped. */
const MAX_TEXT = 8_000;
const MAX_SENDER = 200;

/** 32 random bytes, URL-safe (43 characters). */
export function generateSmsToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashSmsToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

/** Constant-time check of a presented token against one stored hash. */
export function smsTokenMatches(token: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || storedHash.length !== 64) return false;
  const presented = Buffer.from(hashSmsToken(token), "hex");
  const stored = Buffer.from(storedHash, "hex");
  return stored.length === presented.length && timingSafeEqual(presented, stored);
}

export function smsWebhookUrl(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}${SMS_WEBHOOK_PATH_PREFIX}${token}`;
}

export interface ParsedText {
  sender: string;
  text: string;
  receivedAt: Date;
  /** True when the time came from the phone, not from this server's clock. */
  stampFromPhone: boolean;
  /** App the message came through, when the forwarder says (for example "Messages" or "WhatsApp"). */
  app?: string;
  /** The forwarder's own id for this message, kept across its retries. */
  eventId?: string;
}

const MAX_APP = 80;
const MAX_EVENT_ID = 200;

/** True for a forwarder's "send a test" ping (Message487 sends message_type "test"). */
export function isForwarderTest(body: unknown): boolean {
  return Boolean(body && typeof body === "object" && !Array.isArray(body)
    && (body as Record<string, unknown>).message_type === "test");
}

/** The forwarder's event id, if it sent one, for its delivery acknowledgement. */
export function forwarderEventId(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>).event_id;
  return typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_EVENT_ID) : null;
}

function firstString(body: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

/** Epoch seconds, epoch milliseconds (number or digits) or an ISO date. */
export function parseStamp(value: unknown): Date | null {
  let date: Date | null = null;
  const numeric = typeof value === "number" ? value
    : typeof value === "string" && /^\d{9,16}$/.test(value.trim()) ? Number(value.trim())
    : null;
  if (numeric !== null && Number.isFinite(numeric) && numeric > 0) {
    date = new Date(numeric >= 1e12 ? numeric : numeric * 1000);
  } else if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value.trim());
    if (Number.isFinite(parsed)) date = new Date(parsed);
  }
  if (!date || Number.isNaN(date.getTime())) return null;
  // Ignore clocks that are wildly off: before 2000 or more than a day ahead.
  if (date.getTime() < 946_684_800_000 || date.getTime() > Date.now() + 86_400_000) return null;
  return date;
}

/**
 * Reads one forwarded message. Forwarder apps name their fields differently, so
 * several spellings are accepted. A notification forwarder (Message487) sends
 * the conversation as `title` and the app as `source_name`, so `title` stands
 * in for the sender. Returns null when sender or text is missing. Attached
 * images are ignored.
 */
export function parseForwardedText(body: unknown, now: Date = new Date()): ParsedText | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const sender = firstString(record, ["from", "sender", "number", "phone", "phoneNumber", "address", "title"]);
  const text = firstString(record, ["text", "message", "body", "content", "msg"]);
  if (!sender || text === null) return null;
  let stamp: Date | null = null;
  for (const key of ["receivedStamp", "sentStamp", "timestamp", "occurred_at", "receivedAt", "time", "date"]) {
    stamp = parseStamp(record[key]);
    if (stamp) break;
  }
  const app = firstString(record, ["source_name", "app"]);
  const eventId = forwarderEventId(record);
  return {
    sender: sender.trim().slice(0, MAX_SENDER),
    text: text.slice(0, MAX_TEXT),
    receivedAt: stamp ?? now,
    stampFromPhone: stamp !== null,
    ...(app ? { app: app.trim().slice(0, MAX_APP) } : {}),
    ...(eventId ? { eventId } : {}),
  };
}

/**
 * Same text, same sender, same time: same item. A forwarder that sends its own
 * event id keeps it across retries, so that id is the key when present.
 * Without a phone timestamp the server time is rounded to the minute so a
 * quick retry still dedups.
 */
export function smsDedupKey(parsed: ParsedText): string {
  if (parsed.eventId) {
    return `sms:evt:${createHash("sha256").update(parsed.eventId, "utf8").digest("hex")}`;
  }
  const time = parsed.stampFromPhone
    ? parsed.receivedAt.getTime()
    : Math.floor(parsed.receivedAt.getTime() / 60_000) * 60_000;
  return `sms:${createHash("sha256").update(`${parsed.sender}\n${time}\n${parsed.text}`, "utf8").digest("hex")}`;
}

export const MAX_TEXTS_PAGE = 200;

export interface TextsFilters {
  /** Words to find in the message or the sender. */
  q?: string;
  /** Part of a sender name or number. */
  sender?: string;
  since?: Date;
  before?: Date;
  limit?: number;
}

/** One forwarded message as agents and the board read it. */
export interface ForwardedText {
  id: string;
  /** The phone it came from, as named when Texts was turned on. */
  phone: string;
  from: string;
  app: string | null;
  text: string;
  receivedAt: string | null;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, ch => `\\${ch}`);
}

/** Simple fixed-window limiter keyed by token hash. In memory; one server process. */
export function createSmsRateLimiter(options: { limit?: number; windowMs?: number; maxKeys?: number } = {}) {
  const limit = options.limit ?? 30;
  const windowMs = options.windowMs ?? 60_000;
  const maxKeys = options.maxKeys ?? 1_000;
  const windows = new Map<string, { start: number; count: number }>();
  return function allow(key: string, now = Date.now()): boolean {
    let entry = windows.get(key);
    if (!entry || now - entry.start >= windowMs) {
      if (!entry && windows.size >= maxKeys) {
        for (const [k, v] of windows) if (now - v.start >= windowMs) windows.delete(k);
        if (windows.size >= maxKeys) windows.delete(windows.keys().next().value as string);
      }
      entry = { start: now, count: 0 };
      windows.set(key, entry);
    }
    entry.count += 1;
    return entry.count <= limit;
  };
}

export function smsInboxService(db: Db) {
  const base = externalInboxService(db);

  async function status(companyId: string, userId: string, account: string): Promise<ExternalInboxSourceStatus> {
    const rows = await base.listSources(companyId, userId);
    const row = rows.find(s => s.source === "sms" && s.account === account)!;
    return row;
  }

  /** Lists the user's sources, marking Texts rows with whether a token is set. */
  async function listSources(companyId: string, userId: string): Promise<ExternalInboxSourceStatus[]> {
    const rows = await base.listSources(companyId, userId);
    const hashes = await db.select({ account: externalInboxSources.account, hash: externalInboxSources.webhookSecretHash })
      .from(externalInboxSources)
      .where(and(
        eq(externalInboxSources.companyId, companyId),
        eq(externalInboxSources.userId, userId),
        eq(externalInboxSources.source, "sms"),
      ));
    return rows.map(row => row.source === "sms"
      ? { ...row, webhookSet: Boolean(hashes.find(h => h.account === row.account)?.hash) }
      : row);
  }

  /**
   * Turns Texts on or off. Turning it on without a token, or asking to
   * regenerate, makes a new token and returns it once. Turning it off drops the
   * token, so the old URL stops working.
   */
  async function setSmsSource(input: {
    companyId: string; userId: string; account: string; enabled: boolean; regenerate?: boolean;
  }): Promise<{ source: ExternalInboxSourceStatus; token: string | null }> {
    const account = input.account.trim();
    await base.setSource({ companyId: input.companyId, userId: input.userId, source: "sms", account, enabled: input.enabled });
    const where = and(
      eq(externalInboxSources.companyId, input.companyId),
      eq(externalInboxSources.source, "sms"),
      eq(externalInboxSources.account, account),
    );
    let token: string | null = null;
    if (!input.enabled) {
      await db.update(externalInboxSources).set({ webhookSecretHash: null, updatedAt: new Date() }).where(where);
    } else {
      const [row] = await db.select({ hash: externalInboxSources.webhookSecretHash }).from(externalInboxSources).where(where);
      if (!row?.hash || input.regenerate) {
        token = generateSmsToken();
        await db.update(externalInboxSources)
          .set({ webhookSecretHash: hashSmsToken(token), updatedAt: new Date() })
          .where(where);
      }
    }
    const source = await status(input.companyId, input.userId, account);
    return { source: { ...source, webhookSet: input.enabled }, token };
  }

  /** The switched-on Texts source this token belongs to, compared in constant time. */
  async function findSourceByToken(token: string) {
    const rows = await db.select().from(externalInboxSources).where(and(
      eq(externalInboxSources.source, "sms"),
      eq(externalInboxSources.enabled, true),
    ));
    let match: (typeof rows)[number] | null = null;
    // Check every row so the time taken does not depend on which one matches.
    for (const row of rows) if (smsTokenMatches(token, row.webhookSecretHash) && !match) match = row;
    return match;
  }

  /** Stores one text. Returns false when it was already stored. */
  async function receive(source: typeof externalInboxSources.$inferSelect, parsed: ParsedText): Promise<boolean> {
    const now = new Date();
    const inserted = await db.insert(externalInboxItems).values({
      companyId: source.companyId,
      userId: source.userId,
      source: "sms",
      account: source.account,
      externalId: smsDedupKey(parsed),
      threadId: parsed.sender,
      title: parsed.sender,
      sender: parsed.sender,
      snippet: parsed.text,
      url: null,
      receivedAt: parsed.receivedAt,
      payload: parsed.app ? { app: parsed.app } : {},
      status: "open",
      syncedAt: now,
    }).onConflictDoNothing().returning({ id: externalInboxItems.id });
    await db.update(externalInboxSources)
      .set({ lastSyncedAt: now, lastError: null, updatedAt: now })
      .where(eq(externalInboxSources.id, source.id));
    return inserted.length > 0;
  }

  /**
   * Read-only view of the company's forwarded messages, newest first. Used by
   * board users and the company's agents; there is no way to send or reply.
   */
  async function listTexts(companyId: string, filters: TextsFilters = {}): Promise<ForwardedText[]> {
    const limit = Math.min(Math.max(filters.limit ?? 50, 1), MAX_TEXTS_PAGE);
    const conditions = [eq(externalInboxItems.companyId, companyId), eq(externalInboxItems.source, "sms")];
    if (filters.since) conditions.push(gte(externalInboxItems.receivedAt, filters.since));
    if (filters.before) conditions.push(lt(externalInboxItems.receivedAt, filters.before));
    if (filters.sender) conditions.push(ilike(externalInboxItems.sender, `%${escapeLike(filters.sender)}%`));
    if (filters.q) {
      const pattern = `%${escapeLike(filters.q)}%`;
      conditions.push(or(ilike(externalInboxItems.snippet, pattern), ilike(externalInboxItems.sender, pattern))!);
    }
    const rows = await db.select({
      id: externalInboxItems.id,
      account: externalInboxItems.account,
      sender: externalInboxItems.sender,
      snippet: externalInboxItems.snippet,
      payload: externalInboxItems.payload,
      receivedAt: externalInboxItems.receivedAt,
    }).from(externalInboxItems)
      .where(and(...conditions))
      .orderBy(desc(externalInboxItems.receivedAt), desc(externalInboxItems.id))
      .limit(limit);
    return rows.map(row => ({
      id: row.id,
      phone: row.account,
      from: row.sender ?? "",
      app: typeof row.payload?.app === "string" ? row.payload.app : null,
      text: row.snippet ?? "",
      receivedAt: row.receivedAt ? row.receivedAt.toISOString() : null,
    }));
  }

  return { listSources, setSmsSource, findSourceByToken, receive, listTexts };
}
