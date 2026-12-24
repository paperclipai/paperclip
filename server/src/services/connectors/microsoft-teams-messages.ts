import { chatDeliveries, type Db } from "@paperclipai/db";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { isCanonicalUuid } from "../../database-id-filter.js";
import { forbidden } from "../../errors.js";
import { teamsConversationId } from "../chat-control-chronology.js";
import type { MicrosoftTeamsTaskAuthority } from "./microsoft-teams-authority.js";
import {
  normalizeBaseTeamsConversationId,
  teamsObject,
  teamsObjects,
  type TeamsObject,
} from "./microsoft-teams-client.js";

function stripSimpleHtml(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .trim();
}

export function teamsDmAttachmentId(att: TeamsObject, idx: number): string {
  return typeof att.id === "string" && att.id.length > 0
    ? att.id
    : `dm-attachment-${idx + 1}`;
}

export function toTeamsMessageView(raw: TeamsObject, conversationId: string) {
  if (raw.source === "admitted_paperclip_dm") {
    return {
      id: typeof raw.id === "string" ? raw.id : null,
      replyToId: null,
      createdDateTime:
        typeof raw.createdDateTime === "string" ? raw.createdDateTime : null,
      deletedDateTime: null,
      user: typeof raw.user === "string" ? raw.user : null,
      displayName: null,
      isBot: false,
      subject: null,
      text: typeof raw.text === "string" ? raw.text : "",
      reactions: [],
      attachments: teamsObjects(raw.attachments).map((att, idx) => ({
        id: teamsDmAttachmentId(att, idx),
        name: typeof att.name === "string" ? att.name : null,
        contentType:
          typeof att.mimeType === "string"
            ? att.mimeType
            : typeof att.contentType === "string"
              ? att.contentType
              : null,
      })),
      webUrl: null,
      conversation: conversationId,
    };
  }

  const from = teamsObject(raw.from);
  const fromUser = teamsObject(from.user);
  const fromApp = teamsObject(from.application);
  const body = teamsObject(raw.body);
  const rawContent = typeof body.content === "string" ? body.content : "";
  const text =
    body.contentType === "html" ? stripSimpleHtml(rawContent) : rawContent;

  const reactionsSummary = new Map<string, number>();
  for (const reaction of teamsObjects(raw.reactions)) {
    const kind =
      typeof reaction.reactionType === "string"
        ? reaction.reactionType
        : "unknown";
    reactionsSummary.set(kind, (reactionsSummary.get(kind) ?? 0) + 1);
  }

  const attachments = teamsObjects(raw.attachments).map((att, idx) => ({
    id: typeof att.id === "string" ? att.id : `att-${idx + 1}`,
    name: typeof att.name === "string" ? att.name : null,
    contentType: typeof att.contentType === "string" ? att.contentType : null,
    contentUrl: typeof att.contentUrl === "string" ? att.contentUrl : null,
  }));

  return {
    id: raw.id,
    replyToId: typeof raw.replyToId === "string" ? raw.replyToId : null,
    createdDateTime:
      typeof raw.createdDateTime === "string" ? raw.createdDateTime : null,
    lastModifiedDateTime:
      typeof raw.lastModifiedDateTime === "string"
        ? raw.lastModifiedDateTime
        : null,
    deletedDateTime:
      typeof raw.deletedDateTime === "string" ? raw.deletedDateTime : null,
    user:
      typeof fromUser.id === "string"
        ? fromUser.id.toLowerCase()
        : typeof fromApp.id === "string"
          ? fromApp.id.toLowerCase()
          : null,
    displayName:
      typeof fromUser.displayName === "string"
        ? fromUser.displayName
        : typeof fromApp.displayName === "string"
          ? fromApp.displayName
          : null,
    isBot: Boolean(!fromUser.id && fromApp.id),
    subject: typeof raw.subject === "string" ? raw.subject : null,
    text,
    reactions: [...reactionsSummary.entries()].map(([reactionType, count]) => ({
      reactionType,
      count,
    })),
    attachments,
    webUrl: typeof raw.webUrl === "string" ? raw.webUrl : null,
    conversation: conversationId,
  };
}

function encodeDmHistoryCursor(receivedAt: Date, id: string): string {
  return Buffer.from(
    JSON.stringify({ t: receivedAt.toISOString(), id: id.toLowerCase() }),
    "utf8",
  ).toString("base64url");
}

function decodeDmHistoryCursor(
  cursor: string,
): { receivedAt: Date; id: string } | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as { t?: unknown; id?: unknown };
    if (typeof parsed.t !== "string" || typeof parsed.id !== "string") {
      return null;
    }
    const normalizedId = parsed.id.toLowerCase();
    if (!isCanonicalUuid(normalizedId)) return null;
    const receivedAt = new Date(parsed.t);
    if (Number.isNaN(receivedAt.getTime())) return null;
    return { receivedAt, id: normalizedId };
  } catch {
    return null;
  }
}

/**
 * Retrieve admitted Paperclip DM transcript messages for a 1:1 personal DM
 * without requiring tenant-wide Graph Chat.Read.All admin consent.
 */
export async function readAdmittedTeamsPersonalHistory(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  conversationId: string,
  options: {
    cursor?: string;
    limit?: number;
    oldest?: string;
    latest?: string;
  } = {},
): Promise<{
  messages: TeamsObject[];
  nextCursor: string;
  hasMore: boolean;
}> {
  const baseId = normalizeBaseTeamsConversationId(conversationId);
  const encodedPersonalThread = `teams:${Buffer.from(baseId, "utf8").toString("base64url")}:personal`;
  const encodedBareThread = `teams:${Buffer.from(baseId, "utf8").toString("base64url")}`;
  const maxItems = Math.max(1, Math.min(50, options.limit ?? 50));

  let cursorFilter = sql`true`;
  if (typeof options.cursor === "string" && options.cursor.trim().length > 0) {
    const decoded = decodeDmHistoryCursor(options.cursor.trim());
    if (!decoded) {
      throw forbidden("Invalid Microsoft Teams DM history pagination cursor", {
        code: "teams_invalid_cursor",
      });
    }
    cursorFilter = sql`(${chatDeliveries.receivedAt} < ${decoded.receivedAt.toISOString()}::timestamptz
      or (${chatDeliveries.receivedAt} = ${decoded.receivedAt.toISOString()}::timestamptz
        and ${chatDeliveries.id} < ${decoded.id}::uuid))`;
  }

  const oldestDate =
    options.oldest && !Number.isNaN(Date.parse(options.oldest))
      ? new Date(options.oldest)
      : null;
  const latestDate =
    options.latest && !Number.isNaN(Date.parse(options.latest))
      ? new Date(options.latest)
      : null;

  const sentAtExpr = sql`case
    when (${chatDeliveries.normalizedEvent}->'message'->>'providerSentAt') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?(Z|[+-][0-9]{2}:[0-9]{2})$'
    then (${chatDeliveries.normalizedEvent}->'message'->>'providerSentAt')::timestamptz
    else ${chatDeliveries.receivedAt}
  end`;

  const rows = await db
    .select({
      id: chatDeliveries.id,
      normalizedEvent: chatDeliveries.normalizedEvent,
      receivedAt: chatDeliveries.receivedAt,
    })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.companyId, authority.endpoint.companyId),
        eq(chatDeliveries.endpointId, authority.endpoint.id),
        eq(chatDeliveries.principalId, authority.principalId),
        eq(chatDeliveries.state, "processed"),
        inArray(chatDeliveries.eventKind, [
          "direct_message",
          "mention",
          "message",
        ]),
        sql`(${chatDeliveries.normalizedEvent}->'conversation'->>'externalConversationId' = ${baseId}
          or ${chatDeliveries.normalizedEvent}->'conversation'->>'externalThreadId' in (${encodedPersonalThread}, ${encodedBareThread}))`,
        sql`jsonb_typeof(${chatDeliveries.normalizedEvent}->'message'->'providerMessageId') = 'string'`,
        sql`jsonb_typeof(${chatDeliveries.normalizedEvent}->'message'->'text') = 'string'`,
        oldestDate ? sql`${sentAtExpr} >= ${oldestDate.toISOString()}::timestamptz` : undefined,
        latestDate ? sql`${sentAtExpr} <= ${latestDate.toISOString()}::timestamptz` : undefined,
        cursorFilter,
      ),
    )
    .orderBy(desc(chatDeliveries.receivedAt), desc(chatDeliveries.id))
    .limit(maxItems + 1);

  const hasMore = rows.length > maxItems;
  const pageRows = hasMore ? rows.slice(0, maxItems) : rows;
  const messages: TeamsObject[] = pageRows.map((row) => {
    const event = teamsObject(row.normalizedEvent);
    const msg = teamsObject(event.message);
    const createdAt =
      typeof msg.providerSentAt === "string"
        ? msg.providerSentAt
        : row.receivedAt.toISOString();
    return {
      id: String(msg.providerMessageId),
      createdDateTime: createdAt,
      user: authority.teamsUserId,
      text: String(msg.text),
      reactions: [],
      attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
      source: "admitted_paperclip_dm",
    };
  });

  const lastRow = pageRows.at(-1) ?? null;
  return {
    messages,
    nextCursor:
      hasMore && lastRow
        ? encodeDmHistoryCursor(lastRow.receivedAt, lastRow.id)
        : "",
    hasMore,
  };
}

/**
 * Look up a single admitted Paperclip 1:1 DM message directly by providerMessageId
 * in one SQL query without walking history pages.
 */
export async function readAdmittedTeamsPersonalMessageById(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  conversationId: string,
  messageId: string,
): Promise<TeamsObject | null> {
  const baseId = normalizeBaseTeamsConversationId(conversationId);
  const encodedPersonalThread = `teams:${Buffer.from(baseId, "utf8").toString("base64url")}:personal`;
  const encodedBareThread = `teams:${Buffer.from(baseId, "utf8").toString("base64url")}`;

  const [row] = await db
    .select({
      id: chatDeliveries.id,
      normalizedEvent: chatDeliveries.normalizedEvent,
      receivedAt: chatDeliveries.receivedAt,
    })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.companyId, authority.endpoint.companyId),
        eq(chatDeliveries.endpointId, authority.endpoint.id),
        eq(chatDeliveries.principalId, authority.principalId),
        eq(chatDeliveries.state, "processed"),
        inArray(chatDeliveries.eventKind, [
          "direct_message",
          "mention",
          "message",
        ]),
        sql`(${chatDeliveries.normalizedEvent}->'conversation'->>'externalConversationId' = ${baseId}
          or ${chatDeliveries.normalizedEvent}->'conversation'->>'externalThreadId' in (${encodedPersonalThread}, ${encodedBareThread}))`,
        sql`${chatDeliveries.normalizedEvent}->'message'->>'providerMessageId' = ${messageId}`,
        sql`jsonb_typeof(${chatDeliveries.normalizedEvent}->'message'->'text') = 'string'`,
      ),
    )
    .orderBy(desc(chatDeliveries.receivedAt), desc(chatDeliveries.id))
    .limit(1);

  if (!row) return null;
  const event = teamsObject(row.normalizedEvent);
  const conv = teamsObject(event.conversation);
  const externalThread =
    typeof conv.externalThreadId === "string" ? conv.externalThreadId : "";
  const externalConv =
    typeof conv.externalConversationId === "string"
      ? conv.externalConversationId
      : "";
  const rowBaseId = normalizeBaseTeamsConversationId(
    teamsConversationId(externalThread) ??
      teamsConversationId(externalConv) ??
      externalConv,
  );
  if (rowBaseId !== baseId) return null;

  const msg = teamsObject(event.message);
  if (
    typeof msg.providerMessageId !== "string" ||
    typeof msg.text !== "string"
  ) {
    return null;
  }
  const createdAt =
    typeof msg.providerSentAt === "string"
      ? msg.providerSentAt
      : row.receivedAt.toISOString();
  return {
    id: msg.providerMessageId,
    createdDateTime: createdAt,
    user: authority.teamsUserId,
    text: msg.text,
    reactions: [],
    attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
    source: "admitted_paperclip_dm",
  };
}
