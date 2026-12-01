import { and, eq, gte, inArray, notInArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { externalInboxItems, externalInboxSources } from "@paperclipai/db";
import type {
  ExternalInboxActionRequest,
  ExternalInboxActionResult,
  ExternalInboxSource,
  ExternalInboxSourceStatus,
} from "@paperclipai/shared";
import { badRequest, conflict, notFound } from "../../errors.js";
import { externalInboxActions, type ExternalInboxFetchResult } from "./catalog.js";
import { calendarRespond, fetchCalendarInvites } from "./calendar.js";
import { fetchGmailInbox, gmailArchive, gmailMarkRead, gmailReply } from "./gmail.js";
import { fetchLinearNeedsMe, linearComment } from "./linear.js";

/** Sources that can be switched on today. Slack and AgentMail come later. */
export const SYNCABLE_SOURCES = ["gmail", "calendar", "linear"] as const satisfies readonly ExternalInboxSource[];
type SyncableSource = (typeof SYNCABLE_SOURCES)[number];

export interface ExternalInboxDeps {
  fetch: Record<SyncableSource, (account: string) => Promise<ExternalInboxFetchResult>>;
  gmail: {
    archive: (account: string, threadId: string) => Promise<void>;
    markRead: (account: string, threadId: string) => Promise<void>;
    reply: (account: string, threadId: string, body: string) => Promise<void>;
  };
  calendar: { respond: (account: string, eventId: string, status: "accepted" | "declined" | "tentative") => Promise<void> };
  linear: { comment: (account: string, issueId: string, body: string) => Promise<void> };
}

export const defaultExternalInboxDeps: ExternalInboxDeps = {
  fetch: {
    gmail: account => fetchGmailInbox(account),
    calendar: account => fetchCalendarInvites(account),
    linear: account => fetchLinearNeedsMe(account),
  },
  gmail: {
    archive: (account, threadId) => gmailArchive(account, threadId),
    markRead: (account, threadId) => gmailMarkRead(account, threadId),
    reply: (account, threadId, body) => gmailReply(account, threadId, body),
  },
  calendar: { respond: (account, eventId, status) => calendarRespond(account, eventId, status) },
  linear: { comment: (account, issueId, body) => linearComment(account, issueId, body) },
};

const MAX_BODY = 20_000;

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

export function externalInboxService(db: Db, deps: ExternalInboxDeps = defaultExternalInboxDeps) {
  async function listSources(companyId: string, userId: string): Promise<ExternalInboxSourceStatus[]> {
    const rows = await db.select().from(externalInboxSources)
      .where(and(eq(externalInboxSources.companyId, companyId), eq(externalInboxSources.userId, userId)));
    const counts = await db
      .select({ source: externalInboxItems.source, account: externalInboxItems.account, count: sql<number>`count(*)::int` })
      .from(externalInboxItems)
      .where(and(
        eq(externalInboxItems.companyId, companyId),
        eq(externalInboxItems.userId, userId),
        eq(externalInboxItems.status, "open"),
      ))
      .groupBy(externalInboxItems.source, externalInboxItems.account);
    return rows.map(row => ({
      source: row.source,
      account: row.account,
      enabled: row.enabled,
      lastSyncedAt: row.lastSyncedAt?.toISOString() ?? null,
      lastError: row.lastError,
      openCount: counts.find(c => c.source === row.source && c.account === row.account)?.count ?? 0,
    }));
  }

  /** Turn one account on or off for its owner. An account belongs to one user. */
  async function setSource(input: {
    companyId: string; userId: string; source: SyncableSource | "sms"; account: string; enabled: boolean;
  }) {
    const account = input.account.trim();
    if (!account) throw badRequest("account is required");
    const [claimed] = await db.select({ userId: externalInboxSources.userId, companyId: externalInboxSources.companyId })
      .from(externalInboxSources)
      .where(and(eq(externalInboxSources.source, input.source), eq(externalInboxSources.account, account)))
      .limit(1);
    if (claimed && (claimed.userId !== input.userId || claimed.companyId !== input.companyId)) {
      throw conflict("That account is already connected for someone else");
    }
    await db.insert(externalInboxSources)
      .values({ companyId: input.companyId, userId: input.userId, source: input.source, account, enabled: input.enabled })
      .onConflictDoUpdate({
        target: [externalInboxSources.companyId, externalInboxSources.source, externalInboxSources.account],
        set: { enabled: input.enabled, updatedAt: new Date() },
      });
    if (!input.enabled) {
      await db.update(externalInboxItems)
        .set({ status: "done", updatedAt: new Date() })
        .where(and(
          eq(externalInboxItems.companyId, input.companyId),
          eq(externalInboxItems.source, input.source),
          eq(externalInboxItems.account, account),
          eq(externalInboxItems.status, "open"),
        ));
    }
    return (await listSources(input.companyId, input.userId)).find(s => s.source === input.source && s.account === account)!;
  }

  async function storeFetch(
    source: typeof externalInboxSources.$inferSelect,
    result: ExternalInboxFetchResult,
  ) {
    const now = new Date();
    for (const item of result.items) {
      await db.insert(externalInboxItems).values({
        companyId: source.companyId,
        userId: source.userId,
        source: source.source,
        account: source.account,
        externalId: item.externalId,
        threadId: item.threadId,
        title: item.title,
        sender: item.sender,
        snippet: item.snippet,
        url: item.url,
        receivedAt: item.receivedAt,
        payload: item.payload,
        status: "open",
        syncedAt: now,
      }).onConflictDoUpdate({
        target: [externalInboxItems.companyId, externalInboxItems.source, externalInboxItems.account, externalInboxItems.externalId],
        set: {
          threadId: item.threadId,
          title: item.title,
          sender: item.sender,
          snippet: item.snippet,
          url: item.url,
          receivedAt: item.receivedAt,
          payload: item.payload,
          syncedAt: now,
          updatedAt: now,
          // Something the user handled here stays handled until it changes again.
          status: sql`case when ${externalInboxItems.doneAt} is not null
            and coalesce(excluded.received_at, 'epoch'::timestamptz) <= ${externalInboxItems.doneAt}
            then 'done' else 'open' end`,
        },
      });
    }
    // Anything no longer returned has been handled elsewhere (read in Gmail, closed in Linear).
    const seen = result.items.map(item => item.externalId);
    const oldest = result.items.reduce<Date | null>((min, item) =>
      item.receivedAt && (!min || item.receivedAt < min) ? item.receivedAt : min, null);
    if (!result.complete && !oldest) return;
    const scope = [
      eq(externalInboxItems.companyId, source.companyId),
      eq(externalInboxItems.source, source.source),
      eq(externalInboxItems.account, source.account),
      eq(externalInboxItems.status, "open"),
    ];
    if (seen.length) scope.push(notInArray(externalInboxItems.externalId, seen));
    if (!result.complete && oldest) scope.push(gte(externalInboxItems.receivedAt, oldest));
    await db.update(externalInboxItems).set({ status: "done", updatedAt: now }).where(and(...scope));
  }

  async function syncSource(source: typeof externalInboxSources.$inferSelect) {
    if (!(SYNCABLE_SOURCES as readonly string[]).includes(source.source)) return;
    try {
      const result = await deps.fetch[source.source as SyncableSource](source.account);
      await storeFetch(source, result);
      await db.update(externalInboxSources)
        .set({ lastSyncedAt: new Date(), lastError: null, updatedAt: new Date() })
        .where(eq(externalInboxSources.id, source.id));
    } catch (error) {
      await db.update(externalInboxSources)
        .set({ lastError: errorText(error), updatedAt: new Date() })
        .where(eq(externalInboxSources.id, source.id));
    }
  }

  async function syncEnabled(filter?: { companyId: string; userId: string }) {
    const rows = await db.select().from(externalInboxSources).where(and(
      eq(externalInboxSources.enabled, true),
      ...(filter ? [eq(externalInboxSources.companyId, filter.companyId), eq(externalInboxSources.userId, filter.userId)] : []),
    ));
    for (const row of rows) await syncSource(row);
    return rows.length;
  }

  /** Runs one action the board user clicked. Never called for agents. */
  async function runAction(input: {
    companyId: string; userId: string; itemId: string; request: ExternalInboxActionRequest;
  }): Promise<ExternalInboxActionResult> {
    const [item] = await db.select().from(externalInboxItems).where(and(
      eq(externalInboxItems.id, input.itemId),
      eq(externalInboxItems.companyId, input.companyId),
      eq(externalInboxItems.userId, input.userId),
    ));
    if (!item) throw notFound("Inbox item not found");
    const { action } = input.request;
    if (!externalInboxActions(item.source).includes(action)) {
      throw badRequest(`${action} is not available for ${item.source}`);
    }
    const [source] = await db.select({ enabled: externalInboxSources.enabled }).from(externalInboxSources).where(and(
      eq(externalInboxSources.companyId, item.companyId),
      eq(externalInboxSources.source, item.source),
      eq(externalInboxSources.account, item.account),
    ));
    if (!source?.enabled) throw conflict("This account is switched off");
    const body = input.request.body?.trim() ?? "";
    if ((action === "reply" || action === "comment") && !body) throw badRequest("Write something first");
    if (body.length > MAX_BODY) throw badRequest("That message is too long");

    const threadId = item.threadId ?? item.externalId;
    switch (action) {
      case "archive": await deps.gmail.archive(item.account, threadId); break;
      case "mark_read": await deps.gmail.markRead(item.account, threadId); break;
      case "reply":
        await deps.gmail.reply(item.account, threadId, body);
        await deps.gmail.markRead(item.account, threadId);
        break;
      case "accept": await deps.calendar.respond(item.account, item.externalId, "accepted"); break;
      case "decline": await deps.calendar.respond(item.account, item.externalId, "declined"); break;
      case "tentative": await deps.calendar.respond(item.account, item.externalId, "tentative"); break;
      case "comment": await deps.linear.comment(item.account, item.externalId, body); break;
    }
    const now = new Date();
    await db.update(externalInboxItems)
      .set({ status: "done", doneAt: now, updatedAt: now })
      .where(eq(externalInboxItems.id, item.id));
    return { ok: true, action, itemId: item.id, status: "done", message: null };
  }

  async function openItems(companyId: string, userId: string, limit = 200) {
    return db.select().from(externalInboxItems).where(and(
      eq(externalInboxItems.companyId, companyId),
      eq(externalInboxItems.userId, userId),
      eq(externalInboxItems.status, "open"),
      inArray(externalInboxItems.source, [...SYNCABLE_SOURCES, "sms"]),
    )).limit(limit);
  }

  return { listSources, setSource, syncSource, syncEnabled, runAction, openItems, storeFetch };
}
