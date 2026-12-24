import { chatDeliveries, type Db } from "@paperclipai/db";
import { and, desc, eq, inArray, ne, or, sql } from "drizzle-orm";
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
      lastModifiedDateTime:
        typeof raw.lastModifiedDateTime === "string"
          ? raw.lastModifiedDateTime
          : null,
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

interface AdmittedDmDeliveryCandidate {
  id: string;
  providerEventId: string;
  conversationId: string | null;
  normalizedEvent: Record<string, unknown>;
  receivedAt: Date;
}

interface DmLifecycleDeliveryRow {
  id: string;
  conversationId: string | null;
  principalId: string | null;
  eventKind: string;
  state: string;
  normalizedEvent: Record<string, unknown>;
  receivedAt: Date;
  processedAt: Date | null;
}

function extractDeliveryBaseTeamsConversationId(
  normalizedEvent: unknown,
): string {
  const event = teamsObject(normalizedEvent);
  const conv = teamsObject(event.conversation);
  const externalThread =
    typeof conv.externalThreadId === "string" ? conv.externalThreadId : "";
  const externalConv =
    typeof conv.externalConversationId === "string"
      ? conv.externalConversationId
      : "";
  return normalizeBaseTeamsConversationId(
    teamsConversationId(externalThread) ??
      teamsConversationId(externalConv) ??
      externalConv,
  );
}

function runtimeContextsCompatible(
  origNormalized: unknown,
  lcNormalized: unknown,
): boolean {
  const origRt = teamsObject(teamsObject(origNormalized).runtimeContext);
  const lcRt = teamsObject(teamsObject(lcNormalized).runtimeContext);
  if (
    typeof origRt.generation !== "number" ||
    typeof origRt.credentialFingerprint !== "string" ||
    typeof lcRt.generation !== "number" ||
    typeof lcRt.credentialFingerprint !== "string"
  ) {
    return true;
  }
  return (
    origRt.generation === lcRt.generation &&
    origRt.credentialFingerprint === lcRt.credentialFingerprint
  );
}

function lifecycleTimestampMs(row: DmLifecycleDeliveryRow): number {
  const msg = teamsObject(teamsObject(row.normalizedEvent).message);
  if (typeof msg.providerSentAt === "string" && msg.providerSentAt.length > 0) {
    const parsed = Date.parse(msg.providerSentAt);
    if (Number.isFinite(parsed)) return parsed;
  }
  return (row.processedAt ?? row.receivedAt).getTime();
}

function compareLifecycleRowsNewestFirst(
  a: DmLifecycleDeliveryRow,
  b: DmLifecycleDeliveryRow,
): number {
  const timeDiff = lifecycleTimestampMs(b) - lifecycleTimestampMs(a);
  if (timeDiff !== 0) return timeDiff;
  const rank = (kind: string) =>
    kind === "message_restored" ? 2 : kind === "message_updated" ? 1 : 0;
  const rankDiff = rank(b.eventKind) - rank(a.eventKind);
  if (rankDiff !== 0) return rankDiff;
  const procA = (a.processedAt ?? a.receivedAt).getTime();
  const procB = (b.processedAt ?? b.receivedAt).getTime();
  if (procB !== procA) return procB - procA;
  const recDiff = b.receivedAt.getTime() - a.receivedAt.getTime();
  if (recDiff !== 0) return recDiff;
  return b.id.localeCompare(a.id);
}

function unwrapTeamsLifecycleMessageText(
  eventKind: string,
  text: string,
): string {
  if (eventKind === "message_updated") {
    return text.replace(/^An external message was edited:\n\n/, "");
  }
  if (eventKind === "message_restored") {
    return text.replace(/^An external message was restored:\n\n/, "");
  }
  return text;
}

async function resolveAdmittedDmCandidatesWithLifecycle(
  db: Db,
  authority: MicrosoftTeamsTaskAuthority,
  baseId: string,
  candidates: readonly AdmittedDmDeliveryCandidate[],
): Promise<Array<{ row: AdmittedDmDeliveryCandidate; message: TeamsObject }>> {
  const validCandidates = candidates.filter((row) => {
    if (extractDeliveryBaseTeamsConversationId(row.normalizedEvent) !== baseId) {
      return false;
    }
    const msg = teamsObject(teamsObject(row.normalizedEvent).message);
    return (
      typeof msg.providerMessageId === "string" &&
      msg.providerMessageId.length > 0 &&
      typeof msg.text === "string"
    );
  });
  if (validCandidates.length === 0) return [];

  const targetProviderEventIds = [
    ...new Set(validCandidates.map((row) => row.providerEventId)),
  ];
  const providerMessageIds = [
    ...new Set(
      validCandidates.map((row) =>
        String(
          teamsObject(teamsObject(row.normalizedEvent).message)
            .providerMessageId,
        ),
      ),
    ),
  ];

  const lifecycleRows: DmLifecycleDeliveryRow[] = await db
    .select({
      id: chatDeliveries.id,
      conversationId: chatDeliveries.conversationId,
      principalId: chatDeliveries.principalId,
      eventKind: chatDeliveries.eventKind,
      state: chatDeliveries.state,
      normalizedEvent: chatDeliveries.normalizedEvent,
      receivedAt: chatDeliveries.receivedAt,
      processedAt: chatDeliveries.processedAt,
    })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.companyId, authority.endpoint.companyId),
        eq(chatDeliveries.endpointId, authority.endpoint.id),
        ne(chatDeliveries.state, "filtered"),
        inArray(chatDeliveries.eventKind, [
          "message_updated",
          "message_deleted",
          "message_restored",
        ]),
        or(
          inArray(
            sql<string>`${chatDeliveries.normalizedEvent}->'message'->>'targetProviderEventId'`,
            targetProviderEventIds,
          ),
          inArray(
            sql<string>`${chatDeliveries.normalizedEvent}->'message'->>'providerMessageId'`,
            providerMessageIds,
          ),
        ),
      ),
    );

  const resolved: Array<{
    row: AdmittedDmDeliveryCandidate;
    message: TeamsObject;
  }> = [];

  for (const row of validCandidates) {
    const origEvent = teamsObject(row.normalizedEvent);
    const origMsg = teamsObject(origEvent.message);
    const origMessageId = String(origMsg.providerMessageId);

    const matching = lifecycleRows.filter((lc) => {
      if (!runtimeContextsCompatible(row.normalizedEvent, lc.normalizedEvent)) {
        return false;
      }
      if (
        row.conversationId &&
        lc.conversationId &&
        row.conversationId !== lc.conversationId
      ) {
        return false;
      }
      const lcMsg = teamsObject(teamsObject(lc.normalizedEvent).message);
      const targetId =
        typeof lcMsg.targetProviderEventId === "string"
          ? lcMsg.targetProviderEventId
          : null;
      if (targetId) {
        return targetId === row.providerEventId;
      }
      return (
        lcMsg.providerMessageId === origMessageId &&
        extractDeliveryBaseTeamsConversationId(lc.normalizedEvent) === baseId
      );
    });

    const createdAt =
      typeof origMsg.providerSentAt === "string"
        ? origMsg.providerSentAt
        : row.receivedAt.toISOString();

    if (matching.length === 0) {
      resolved.push({
        row,
        message: {
          id: origMessageId,
          createdDateTime: createdAt,
          lastModifiedDateTime: null,
          user: authority.teamsUserId,
          text: String(origMsg.text),
          reactions: [],
          attachments: Array.isArray(origMsg.attachments)
            ? origMsg.attachments
            : [],
          source: "admitted_paperclip_dm",
        },
      });
      continue;
    }

    // Fail closed if any lifecycle correction is still pending, retrying, or failed.
    if (matching.some((lc) => lc.state !== "processed")) {
      continue;
    }

    const deleteTransitions = matching
      .filter(
        (lc) =>
          lc.eventKind === "message_deleted" ||
          lc.eventKind === "message_restored",
      )
      .sort(compareLifecycleRowsNewestFirst);
    if (deleteTransitions[0]?.eventKind === "message_deleted") {
      continue;
    }

    const sorted = [...matching].sort(compareLifecycleRowsNewestFirst);
    const latest = sorted[0]!;
    if (latest.eventKind === "message_deleted") {
      continue;
    }

    const latestEvent = teamsObject(latest.normalizedEvent);
    const latestFiltering = teamsObject(latestEvent.filtering);
    if (
      latestFiltering.contentRetained === false ||
      latest.principalId !== authority.principalId
    ) {
      continue;
    }

    const latestMsg = teamsObject(latestEvent.message);
    if (typeof latestMsg.text !== "string") {
      continue;
    }

    const lastModifiedDateTime =
      typeof latestMsg.providerSentAt === "string" &&
      latestMsg.providerSentAt.length > 0
        ? latestMsg.providerSentAt
        : (latest.processedAt ?? latest.receivedAt).toISOString();

    resolved.push({
      row,
      message: {
        id: origMessageId,
        createdDateTime: createdAt,
        lastModifiedDateTime,
        user: authority.teamsUserId,
        text: unwrapTeamsLifecycleMessageText(latest.eventKind, latestMsg.text),
        reactions: [],
        // Edits and restores revoke pre-edit attachments unless explicitly carried on the lifecycle record.
        attachments: Array.isArray(latestMsg.attachments)
          ? latestMsg.attachments
          : [],
        source: "admitted_paperclip_dm",
      },
    });
  }

  return resolved;
}

/**
 * Retrieve admitted Paperclip DM transcript messages for a 1:1 personal DM
 * without requiring tenant-wide Graph Chat.Read.All admin consent.
 * Applies subsequent edit/delete/restore lifecycle deliveries fail-closed.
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

  let activeCursor: { receivedAt: Date; id: string } | null = null;
  if (typeof options.cursor === "string" && options.cursor.trim().length > 0) {
    activeCursor = decodeDmHistoryCursor(options.cursor.trim());
    if (!activeCursor) {
      throw forbidden("Invalid Microsoft Teams DM history pagination cursor", {
        code: "teams_invalid_cursor",
      });
    }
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

  const batchSize = maxItems + 1;
  const collected: Array<{
    row: AdmittedDmDeliveryCandidate;
    message: TeamsObject;
  }> = [];
  let exhausted = false;
  let lastScannedRow: AdmittedDmDeliveryCandidate | null = null;

  for (let scanRound = 0; scanRound < 20; scanRound += 1) {
    const cursorFilter = activeCursor
      ? sql`(${chatDeliveries.receivedAt} < ${activeCursor.receivedAt.toISOString()}::timestamptz
        or (${chatDeliveries.receivedAt} = ${activeCursor.receivedAt.toISOString()}::timestamptz
          and ${chatDeliveries.id} < ${activeCursor.id}::uuid))`
      : sql`true`;

    const rows = await db
      .select({
        id: chatDeliveries.id,
        providerEventId: chatDeliveries.providerEventId,
        conversationId: chatDeliveries.conversationId,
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
          oldestDate
            ? sql`${sentAtExpr} >= ${oldestDate.toISOString()}::timestamptz`
            : undefined,
          latestDate
            ? sql`${sentAtExpr} <= ${latestDate.toISOString()}::timestamptz`
            : undefined,
          cursorFilter,
        ),
      )
      .orderBy(desc(chatDeliveries.receivedAt), desc(chatDeliveries.id))
      .limit(batchSize);

    if (rows.length === 0) {
      exhausted = true;
      break;
    }
    lastScannedRow = rows.at(-1)!;
    const live = await resolveAdmittedDmCandidatesWithLifecycle(
      db,
      authority,
      baseId,
      rows,
    );
    collected.push(...live);
    if (rows.length < batchSize) {
      exhausted = true;
      break;
    }
    if (collected.length > maxItems) {
      break;
    }
    activeCursor = {
      receivedAt: lastScannedRow.receivedAt,
      id: lastScannedRow.id.toLowerCase(),
    };
  }

  if (collected.length > maxItems) {
    const pageItems = collected.slice(0, maxItems);
    const lastItem = pageItems.at(-1)!;
    return {
      messages: pageItems.map((entry) => entry.message),
      nextCursor: encodeDmHistoryCursor(
        lastItem.row.receivedAt,
        lastItem.row.id,
      ),
      hasMore: true,
    };
  }
  if (!exhausted && lastScannedRow !== null) {
    return {
      messages: collected.map((entry) => entry.message),
      nextCursor: encodeDmHistoryCursor(
        lastScannedRow.receivedAt,
        lastScannedRow.id,
      ),
      hasMore: true,
    };
  }
  return {
    messages: collected.map((entry) => entry.message),
    nextCursor: "",
    hasMore: false,
  };
}

/**
 * Look up a single admitted Paperclip 1:1 DM message directly by providerMessageId
 * and apply any subsequent edit/delete/restore lifecycle deliveries fail-closed.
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
      providerEventId: chatDeliveries.providerEventId,
      conversationId: chatDeliveries.conversationId,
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
  const resolved = await resolveAdmittedDmCandidatesWithLifecycle(
    db,
    authority,
    baseId,
    [row],
  );
  return resolved[0]?.message ?? null;
}
