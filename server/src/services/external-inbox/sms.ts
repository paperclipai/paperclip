import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, gte, ilike, inArray, lt, or, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { externalInboxItems, externalInboxSources } from "@paperclipai/db";
import type { ExternalInboxSourceStatus } from "@paperclipai/shared";
import { externalInboxService } from "./service.js";

/**
 * Texts: phone activity pushed from a forwarder app on the user's phone.
 * MacroDroid sends texts in and out and calls; Message487 forwards message
 * notifications (Google Messages texts and RCS, WhatsApp and other chat apps).
 * Receive and read only: nothing here can send from the phone. The phone POSTs
 * each event to a private webhook URL whose last path segment is a random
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

/** What the phone reports. Only sms_in and call_missed land in the inbox; the rest is context for agents. */
export const PHONE_EVENT_TYPES = ["sms_in", "sms_out", "call_in", "call_out", "call_missed"] as const;
export type PhoneEventType = (typeof PHONE_EVENT_TYPES)[number];
const INBOX_EVENT_TYPES: readonly PhoneEventType[] = ["sms_in", "call_missed"];

export function phoneEventNeedsUser(type: PhoneEventType): boolean {
  return INBOX_EVENT_TYPES.includes(type);
}

export function phoneEventDirection(type: PhoneEventType): "in" | "out" {
  return type === "sms_out" || type === "call_out" ? "out" : "in";
}

export interface ParsedText {
  type: PhoneEventType;
  /** The other party: who texted or called in, or who was texted or called. */
  sender: string;
  /** Message text; empty for calls. */
  text: string;
  /** Call length in seconds, when the phone sent one. */
  durationSeconds: number | null;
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

/** The forwarder's event id, if it sent one, for dedup and its delivery acknowledgement. */
export function forwarderEventId(body: unknown): string | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const value = (body as Record<string, unknown>).event_id;
  return typeof value === "string" && value.trim() ? value.trim().slice(0, MAX_EVENT_ID) : null;
}

export type ParsedPhoneEvent = { ok: true; event: ParsedText } | { ok: false; error: string };

/** MacroDroid leaves unfilled magic-text tags in place, e.g. "[call_duration]". */
const UNFILLED_TAG = /\[[a-z0-9_]+\]/gi;
/** MacroDroid's newer magic text ({sms_number}) is left as-is when the trigger didn't fill it. */
const UNFILLED_CURLY_TAG = /\{[a-z][a-z0-9]*(?:_[a-z0-9]+)+\}/g;

function cleanValue(value: unknown, stripTags: boolean): string | null {
  let text: string | null = null;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" && Number.isFinite(value)) text = String(value);
  if (text === null) return null;
  text = text.replace(UNFILLED_CURLY_TAG, "");
  // A value that is only a tag was never filled in.
  if (/^\s*\[[^\]]*\]\s*$/.test(text)) return null;
  if (stripTags) text = text.replace(UNFILLED_TAG, "");
  return text.trim() ? text : null;
}

function firstString(body: Record<string, unknown>, keys: readonly string[], stripTags = true): string | null {
  for (const key of keys) {
    const value = cleanValue(body[key], stripTags);
    if (value !== null) return value;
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

/** Seconds as a number or digits, or "mm:ss" / "hh:mm:ss". */
export function parseDuration(value: unknown): number | null {
  const raw = cleanValue(value, true);
  if (raw === null) return null;
  const text = raw.trim();
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text));
  if (/^\d+(:\d{1,2}){1,2}$/.test(text)) {
    return text.split(":").map(Number).reduce((total, part) => total * 60 + part, 0);
  }
  return null;
}

/**
 * Maps a MacroDroid trigger name ("SMS Received", "Call Incoming (Ended)",
 * "Call Missed"...) to an event type. Null when it says nothing we know.
 */
export function phoneEventFromTrigger(value: string): PhoneEventType | null {
  const text = value.toLowerCase();
  const has = (...words: string[]) => words.some(word => text.includes(word));
  if (has("missed")) return "call_missed";
  const incoming = has("received", "incoming", "inbound");
  const outgoing = has("sent", "outgoing", "outbound", "dialed", "dialled");
  if (has("call")) {
    if (incoming && !outgoing) return "call_in";
    if (outgoing && !incoming) return "call_out";
    return null;
  }
  if (has("sms", "text", "message", "mms")) {
    if (incoming && !outgoing) return "sms_in";
    if (outgoing && !incoming) return "sms_out";
  }
  return null;
}

/**
 * Message487 sends the conversation as `title` (its SMS source sends `sender`),
 * so `title` is the last resort for who a message is from.
 */
const FROM_KEYS = ["from", "sender", "number", "phone", "phoneNumber", "address", "title"] as const;
const TO_KEYS = ["to", "recipient", "number", "phone", "phoneNumber", "address"] as const;
const TEXT_KEYS = ["text", "message", "body", "content", "msg"] as const;

/**
 * Reads one phone event. A `type` field names it exactly; MacroDroid's single
 * macro sends `event` with the trigger's name instead. With neither, a text
 * with no duration is an incoming message: a plain SMS forwarder, or a
 * Message487 notification (title, source_name, occurred_at, event_id).
 * Attached images are ignored.
 */
export function parsePhoneEvent(body: unknown, now: Date = new Date()): ParsedPhoneEvent {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Send JSON with a type, a number and a text or duration" };
  }
  const record = body as Record<string, unknown>;
  const text = firstString(record, TEXT_KEYS, false);
  const durationSeconds = parseDuration(record.duration);
  let type: PhoneEventType | null = null;
  const rawType = cleanValue(record.type, false);
  if (rawType !== null) {
    const normalized = rawType.trim().toLowerCase();
    if (!(PHONE_EVENT_TYPES as readonly string[]).includes(normalized)) {
      return { ok: false, error: `Unknown type "${rawType.trim().slice(0, 40)}". Use one of: ${PHONE_EVENT_TYPES.join(", ")}` };
    }
    type = normalized as PhoneEventType;
  } else {
    const rawEvent = cleanValue(record.event, false);
    if (rawEvent !== null) type = phoneEventFromTrigger(rawEvent);
    if (!type) {
      if (text !== null && durationSeconds === null) type = "sms_in";
      else {
        return {
          ok: false,
          error: rawEvent !== null
            ? `Unknown event "${rawEvent.trim().slice(0, 60)}". Name it like SMS Received, SMS Sent, Call Incoming, Call Outgoing or Call Missed`
            : durationSeconds === null
              ? "Send JSON with a sender (from) and a message (text)"
              : `Send a type (${PHONE_EVENT_TYPES.join(", ")}) with a call duration`,
        };
      }
    }
  }

  const isCall = type.startsWith("call_");
  const party = firstString(record, phoneEventDirection(type) === "out" ? TO_KEYS : FROM_KEYS);
  if (!party && !isCall) {
    return { ok: false, error: type === "sms_out" ? "Send JSON with a recipient (to) and a message (text)" : "Send JSON with a sender (from) and a message (text)" };
  }
  if (!isCall && text === null) return { ok: false, error: "Send JSON with a sender (from) and a message (text)" };

  let stamp: Date | null = null;
  for (const key of ["receivedStamp", "sentStamp", "timestamp", "occurred_at", "receivedAt", "time", "date"]) {
    stamp = parseStamp(record[key]);
    if (stamp) break;
  }
  const app = firstString(record, ["source_name", "app"]);
  const eventId = forwarderEventId(record);
  return {
    ok: true,
    event: {
      type,
      // A hidden caller ID still matters for a missed call.
      sender: (party ?? "Unknown number").trim().slice(0, MAX_SENDER),
      text: isCall ? "" : text!.slice(0, MAX_TEXT),
      durationSeconds: type === "call_in" || type === "call_out" ? durationSeconds : null,
      receivedAt: stamp ?? now,
      stampFromPhone: stamp !== null,
      ...(app ? { app: app.trim().slice(0, MAX_APP) } : {}),
      ...(eventId ? { eventId } : {}),
    },
  };
}

/** Incoming-text-only reader kept for callers that predate phone events. */
export function parseForwardedText(body: unknown, now: Date = new Date()): ParsedText | null {
  const parsed = parsePhoneEvent(body, now);
  return parsed.ok ? parsed.event : null;
}

/**
 * Same text, same sender, same time: same item. A forwarder that sends its own
 * event id (Message487) keeps it across retries, so that id is the key when
 * present. Without a phone timestamp the server time is rounded to the minute
 * so a quick retry still dedups. Incoming texts keep the original key format
 * so old rows still dedup.
 */
export function smsDedupKey(parsed: ParsedText): string {
  if (parsed.eventId) {
    return `sms:evt:${createHash("sha256").update(parsed.eventId, "utf8").digest("hex")}`;
  }
  const time = parsed.stampFromPhone
    ? parsed.receivedAt.getTime()
    : Math.floor(parsed.receivedAt.getTime() / 60_000) * 60_000;
  if (parsed.type === "sms_in") {
    return `sms:${createHash("sha256").update(`${parsed.sender}\n${time}\n${parsed.text}`, "utf8").digest("hex")}`;
  }
  const hash = createHash("sha256")
    .update(`${parsed.sender}\n${time}\n${parsed.text}\n${parsed.durationSeconds ?? ""}`, "utf8")
    .digest("hex");
  return `${parsed.type}:${hash}`;
}

function formatDuration(seconds: number | null): string {
  if (seconds === null) return "";
  const m = Math.floor(seconds / 60);
  const s = String(seconds % 60).padStart(2, "0");
  return ` (${m}:${s})`;
}

/** The one-line title stored for each kind of event. */
export function phoneEventTitle(event: ParsedText): string {
  switch (event.type) {
    case "sms_in": return event.sender;
    case "sms_out": return `Text to ${event.sender}`;
    case "call_in": return `Call from ${event.sender}${formatDuration(event.durationSeconds)}`;
    case "call_out": return `Call to ${event.sender}${formatDuration(event.durationSeconds)}`;
    case "call_missed": return `Missed call from ${event.sender}`;
  }
}

export const MAX_ACTIVITY_PAGE = 200;

/** Filters for reading phone activity. */
export interface PhoneActivityFilters {
  companyId: string;
  /** Only this owner's phone, when given. */
  userId?: string | null;
  /** Only these kinds of event. */
  types?: readonly PhoneEventType[];
  /** Words to find in the message or the other party. */
  q?: string;
  /** Part of the other party's name or number. */
  from?: string;
  since?: Date;
  before?: Date;
  limit?: number;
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

  /**
   * Stores one phone event. Incoming texts and missed calls are open inbox
   * items; everything else is stored as context, which the inbox never shows.
   * Returns false when it was already stored.
   */
  async function receive(source: typeof externalInboxSources.$inferSelect, parsed: ParsedText): Promise<boolean> {
    const now = new Date();
    const needsUser = phoneEventNeedsUser(parsed.type);
    const inserted = await db.insert(externalInboxItems).values({
      companyId: source.companyId,
      userId: source.userId,
      source: "sms",
      account: source.account,
      externalId: smsDedupKey(parsed),
      threadId: parsed.sender,
      title: phoneEventTitle(parsed),
      sender: parsed.sender,
      snippet: parsed.text || null,
      url: null,
      receivedAt: parsed.receivedAt,
      payload: {
        type: parsed.type,
        direction: phoneEventDirection(parsed.type),
        ...(parsed.durationSeconds !== null ? { durationSeconds: parsed.durationSeconds } : {}),
        ...(parsed.app ? { app: parsed.app } : {}),
      },
      status: needsUser ? "open" : "context",
      syncedAt: now,
    }).onConflictDoNothing().returning({ id: externalInboxItems.id });
    await db.update(externalInboxSources)
      .set({ lastSyncedAt: now, lastError: null, updatedAt: now })
      .where(eq(externalInboxSources.id, source.id));
    return inserted.length > 0;
  }

  /**
   * Recent phone activity, newest first: every text, chat message and call the
   * phone sent, whether or not it went to the inbox. Scoped to one owner when
   * given. Read only; there is no way to send or reply.
   */
  async function recentActivity(input: PhoneActivityFilters) {
    // Rows stored before phone events existed have no type: they are incoming texts.
    const typeOf = sql<string>`coalesce(${externalInboxItems.payload}->>'type', 'sms_in')`;
    const conditions = [
      eq(externalInboxItems.companyId, input.companyId),
      eq(externalInboxItems.source, "sms"),
    ];
    if (input.userId) conditions.push(eq(externalInboxItems.userId, input.userId));
    if (input.types?.length) conditions.push(inArray(typeOf, [...input.types]));
    if (input.since) conditions.push(gte(externalInboxItems.receivedAt, input.since));
    if (input.before) conditions.push(lt(externalInboxItems.receivedAt, input.before));
    if (input.from) conditions.push(ilike(externalInboxItems.sender, `%${escapeLike(input.from)}%`));
    if (input.q) {
      const pattern = `%${escapeLike(input.q)}%`;
      conditions.push(or(ilike(externalInboxItems.snippet, pattern), ilike(externalInboxItems.sender, pattern))!);
    }
    const rows = await db.select().from(externalInboxItems).where(and(...conditions))
      .orderBy(desc(externalInboxItems.receivedAt), desc(externalInboxItems.id))
      .limit(Math.min(Math.max(input.limit ?? 50, 1), MAX_ACTIVITY_PAGE));
    return rows.map(row => {
      const payload = row.payload ?? {};
      const type = (PHONE_EVENT_TYPES as readonly unknown[]).includes(payload.type) ? payload.type as PhoneEventType : "sms_in";
      return {
        id: row.id,
        type,
        direction: phoneEventDirection(type),
        number: row.sender,
        /** The app a message came through (Message487), else null. */
        app: typeof payload.app === "string" ? payload.app : null,
        text: type.startsWith("sms_") ? row.snippet : null,
        durationSeconds: typeof payload.durationSeconds === "number" ? payload.durationSeconds : null,
        at: (row.receivedAt ?? row.createdAt).toISOString(),
        inInbox: row.status !== "context",
        account: row.account,
      };
    });
  }

  return { listSources, setSmsSource, findSourceByToken, receive, recentActivity };
}
