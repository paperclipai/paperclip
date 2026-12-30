import {
  assets,
  chatActions,
  chatConversations,
  chatDeliveries,
  chatEndpointResources,
  chatExternalPrincipals,
  chatMessageLinks,
  chatPublications,
  issueAttachments,
  issueComments,
  type Db,
} from "@paperclipai/db";
import { and, asc, desc, eq, gt, gte, inArray, lte, sql } from "drizzle-orm";
import { forbidden, notFound } from "../../errors.js";
import { getStorageService } from "../../storage/index.js";
import type { TelegramTaskAuthority } from "./telegram-authority.js";
import {
  enforceAndRecordTelegramPrivateSource,
  enforceAndRecordTelegramPrivateSources,
  enforceTelegramAttachmentSourceAccess,
  normalizeTelegramChatId,
  normalizeTelegramThreadId,
  telegramBotApiCall,
  telegramChatIdCandidates,
  verifyTelegramChatMembership,
  type TelegramChatMemberInfo,
} from "./telegram-access.js";

const MAX_INLINE_TEXT_BYTES = 256 * 1024;

function isUtf8TextContentType(contentType: string): boolean {
  const lower = contentType.toLowerCase().split(";")[0]?.trim() ?? "";
  return (
    lower.startsWith("text/") ||
    lower === "application/json" ||
    lower === "application/xml" ||
    lower === "application/javascript" ||
    lower === "application/typescript" ||
    lower === "application/x-yaml" ||
    lower === "application/yaml"
  );
}

export async function executeTelegramDelivery(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { actionId: string },
) {
  const [action] = await db
    .select()
    .from(chatActions)
    .where(
      and(
        eq(chatActions.id, args.actionId),
        eq(chatActions.companyId, authority.endpoint.companyId),
        eq(chatActions.endpointId, authority.endpoint.id),
        eq(chatActions.kind, "telegram_tool_write"),
        sql`${chatActions.payload}->'binding'->>'issueId' = ${authority.issueId}`,
        sql`${chatActions.payload}->>'userId' = ${authority.userId}`,
      ),
    )
    .limit(1);
  if (!action) {
    throw notFound("Telegram operation receipt not found");
  }
  const deliveryState =
    action.status === "processed"
      ? "delivered"
      : action.status === "failed"
        ? "failed"
        : action.status === "uncertain"
          ? "uncertain"
          : "queued";
  return {
    actionId: action.id,
    tool: action.payload.name,
    deliveryState,
    status: action.status,
    result: action.result,
  };
}

export async function executeTelegramChats(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { cursor?: string; limit?: number },
  fetchImpl: typeof fetch = fetch,
) {
  const limit = args.limit ?? 25;
  const cursorId = args.cursor?.trim() || null;
  const scanLimit = Math.min(limit * 4 + 25, 200);
  const [resources, conversations] = await Promise.all([
    db
      .select({
        providerResourceId: chatEndpointResources.providerResourceId,
        label: chatEndpointResources.label,
        type: chatEndpointResources.type,
        enabled: chatEndpointResources.enabled,
        availability: chatEndpointResources.availability,
      })
      .from(chatEndpointResources)
      .where(
        and(
          eq(chatEndpointResources.companyId, authority.endpoint.companyId),
          eq(chatEndpointResources.endpointId, authority.endpoint.id),
          ...(cursorId
            ? [gt(chatEndpointResources.providerResourceId, cursorId)]
            : []),
        ),
      )
      .orderBy(asc(chatEndpointResources.providerResourceId))
      .limit(scanLimit),
    db
      .select({
        externalConversationId: chatConversations.externalConversationId,
        externalThreadId: chatConversations.externalThreadId,
        isDirectMessage: chatConversations.isDirectMessage,
      })
      .from(chatConversations)
      .where(
        and(
          eq(chatConversations.companyId, authority.endpoint.companyId),
          eq(chatConversations.endpointId, authority.endpoint.id),
          ...(cursorId
            ? [gt(chatConversations.externalConversationId, cursorId)]
            : []),
        ),
      )
      .orderBy(asc(chatConversations.externalConversationId))
      .limit(scanLimit),
  ]);

  const candidates = new Map<
    string,
    {
      chatId: string;
      rawSortKey: string;
      title: string | null;
      type: string;
      writeAllowed: boolean;
      forumTopicIds: number[];
    }
  >();

  // Include the linked requester's own 1:1 DM on the first page.
  if (!cursorId) {
    candidates.set(authority.telegramUserId, {
      chatId: authority.telegramUserId,
      rawSortKey: authority.telegramUserId,
      title: "Direct Message (linked requester)",
      type: "private",
      writeAllowed: authority.endpoint.allowDirectMessages,
      forumTopicIds: [],
    });
  }

  for (const res of resources) {
    const normalizedId = normalizeTelegramChatId(res.providerResourceId);
    if (!normalizedId) continue;
    if (res.type === "direct_message" && normalizedId !== authority.telegramUserId) {
      continue;
    }
    candidates.set(normalizedId, {
      chatId: normalizedId,
      rawSortKey: res.providerResourceId,
      title: res.label ?? null,
      type: res.type,
      writeAllowed:
        res.type === "direct_message"
          ? authority.endpoint.allowDirectMessages
          : authority.endpoint.allowGroupChats && res.enabled && res.availability === "available",
      forumTopicIds: [],
    });
  }

  for (const conv of conversations) {
    const normalizedId = normalizeTelegramChatId(conv.externalConversationId);
    if (!normalizedId) continue;
    if (conv.isDirectMessage && normalizedId !== authority.telegramUserId) {
      continue;
    }
    const existing = candidates.get(normalizedId);
    const normalizedThread = normalizeTelegramThreadId(conv.externalThreadId);
    const threadNum = normalizedThread ? Number(normalizedThread) : null;
    if (existing) {
      if (threadNum && !existing.forumTopicIds.includes(threadNum)) {
        existing.forumTopicIds.push(threadNum);
      }
    } else {
      candidates.set(normalizedId, {
        chatId: normalizedId,
        rawSortKey: conv.externalConversationId,
        title: null,
        type: conv.isDirectMessage ? "private" : "group",
        writeAllowed: conv.isDirectMessage
          ? authority.endpoint.allowDirectMessages
          : false,
        forumTopicIds: threadNum ? [threadNum] : [],
      });
    }
  }

  // Verify requester live membership before returning any group metadata,
  // advancing the cursor past rejected candidates so callers can reach all chats.
  const originatingChatId = normalizeTelegramChatId(
    authority.conversation?.externalConversationId,
  );
  const verified: Array<{
    chatId: string;
    title: string | null;
    type: string;
    writeAllowed: boolean;
    forumTopicIds: number[];
  }> = [];
  const privateSourcesToRecord: Array<{ chatId: string; isPrivateSource: boolean }> = [];
  let lastScannedKey: string | null = null;
  let reachedLimit = false;
  for (const item of candidates.values()) {
    lastScannedKey = item.rawSortKey;
    if (item.chatId === authority.telegramUserId) {
      verified.push({
        chatId: item.chatId,
        title: item.title,
        type: item.type,
        writeAllowed: item.writeAllowed,
        forumTopicIds: item.forumTopicIds,
      });
    } else {
      try {
        const { isPrivateSource } = await verifyTelegramChatMembership(
          authority,
          item.chatId,
          fetchImpl,
        );
        if (
          isPrivateSource &&
          authority.conversation &&
          !authority.conversation.isDirectMessage &&
          originatingChatId !== normalizeTelegramChatId(item.chatId)
        ) {
          continue;
        }
        if (isPrivateSource) {
          privateSourcesToRecord.push({ chatId: item.chatId, isPrivateSource });
        }
        verified.push({
          chatId: item.chatId,
          title: item.title,
          type: item.type,
          writeAllowed: item.writeAllowed,
          forumTopicIds: item.forumTopicIds,
        });
      } catch {
        // Omit groups where the requester/bot is not a member or cross-chat private read is forbidden.
      }
    }
    if (verified.length >= limit) {
      reachedLimit = true;
      break;
    }
  }

  // Record all private-source markers in a single batched DB insert before returning metadata.
  await enforceAndRecordTelegramPrivateSources(db, authority, privateSourcesToRecord);

  const hasMoreRows =
    reachedLimit ||
    resources.length >= scanLimit ||
    conversations.length >= scanLimit;
  const nextCursor = hasMoreRows && lastScannedKey ? lastScannedKey : null;

  return {
    chats: verified,
    nextCursor,
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramChatInfo(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { chatId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const { chat, isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const [resource] = await db
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, authority.endpoint.companyId),
        eq(chatEndpointResources.endpointId, authority.endpoint.id),
        inArray(
          chatEndpointResources.providerResourceId,
          telegramChatIdCandidates(args.chatId),
        ),
      ),
    )
    .limit(1);

  return {
    chatId: String(chat.id),
    type: chat.type,
    title: chat.title ?? null,
    username: chat.username ?? null,
    isForum: Boolean(chat.is_forum),
    description: chat.description ?? null,
    isPrivateSource,
    writeAllowed:
      chat.type === "private"
        ? authority.endpoint.allowDirectMessages
        : Boolean(
            authority.endpoint.allowGroupChats &&
              resource?.enabled &&
              resource.availability === "available",
          ),
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramChatMember(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { chatId: string; userId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const { isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const member = await telegramBotApiCall<TelegramChatMemberInfo>(
    authority.botToken,
    "getChatMember",
    { chat_id: args.chatId, user_id: Number(args.userId) },
    fetchImpl,
  );

  return {
    chatId: args.chatId,
    status: member.status,
    user: {
      id: String(member.user.id),
      isBot: Boolean(member.user.is_bot),
      firstName: member.user.first_name ?? null,
      lastName: member.user.last_name ?? null,
      username: member.user.username ?? null,
    },
    customTitle: member.custom_title ?? null,
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramChatAdmins(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { chatId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const { chat, isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  if (chat.type === "private") {
    throw forbidden("getChatAdministrators is only supported for groups and supergroups", {
      code: "telegram_admins_group_only",
    });
  }
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const admins = await telegramBotApiCall<TelegramChatMemberInfo[]>(
    authority.botToken,
    "getChatAdministrators",
    { chat_id: args.chatId },
    fetchImpl,
  );

  return {
    chatId: args.chatId,
    administrators: admins.map((a) => ({
      status: a.status,
      customTitle: a.custom_title ?? null,
      user: {
        id: String(a.user.id),
        isBot: Boolean(a.user.is_bot),
        firstName: a.user.first_name ?? null,
        lastName: a.user.last_name ?? null,
        username: a.user.username ?? null,
      },
    })),
    sourceTrust: "untrusted" as const,
  };
}

type AdmittedMessage = {
  id: string;
  direction: "inbound" | "outbound";
  chatId: string;
  messageThreadId: number | null;
  providerMessageId: string | null;
  authorId: string | null;
  text: string;
  createdAt: string;
};

async function loadAdmittedMessagesBatch(
  db: Db,
  authority: TelegramTaskAuthority,
  chatIds: string[],
  opts?: {
    messageThreadId?: number;
    oldest?: string;
    latest?: string;
    beforeCursor?: string;
    scanLimit?: number;
  },
): Promise<Map<string, AdmittedMessage[]>> {
  const normalizedChatIds = Array.from(
    new Set(chatIds.map((id) => normalizeTelegramChatId(id)).filter(Boolean)),
  );
  const byChat = new Map<string, AdmittedMessage[]>(
    normalizedChatIds.map((id) => [id, []]),
  );
  if (normalizedChatIds.length === 0) return byChat;

  const allCandidates = Array.from(
    new Set(normalizedChatIds.flatMap((id) => telegramChatIdCandidates(id))),
  );
  const convs = await db
    .select({
      id: chatConversations.id,
      externalConversationId: chatConversations.externalConversationId,
      externalThreadId: chatConversations.externalThreadId,
    })
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, authority.endpoint.companyId),
        eq(chatConversations.endpointId, authority.endpoint.id),
        inArray(chatConversations.externalConversationId, allCandidates),
      ),
    );
  const targetThread = normalizeTelegramThreadId(opts?.messageThreadId);
  const filteredConvs = targetThread
    ? convs.filter((c) => normalizeTelegramThreadId(c.externalThreadId) === targetThread)
    : convs;

  const convIds = filteredConvs.map((c) => c.id);
  const convIdCsv = convIds.join(",");
  const convById = new Map(filteredConvs.map((c) => [c.id, c]));
  const perChatScan = Math.min(Math.max(opts?.scanLimit ?? 50, 1), 250);
  const batchScanLimit = Math.min(perChatScan * normalizedChatIds.length, 500);
  const oldestDate = opts?.oldest ? new Date(opts.oldest) : null;
  const latestDate = opts?.latest ? new Date(opts.latest) : null;
  const [cursorTsRaw, cursorTieId] = opts?.beforeCursor
    ? opts.beforeCursor.split("|")
    : [undefined, undefined];
  const cursorDate = cursorTsRaw ? new Date(cursorTsRaw) : null;
  const hasValidCursor = Boolean(cursorDate && !Number.isNaN(cursorDate.getTime()));
  const normalizedChatCsv = normalizedChatIds.join(",");

  const [deliveries, publications, explicitSends] = await Promise.all([
    convIds.length > 0
      ? db
          .select({
            id: chatDeliveries.id,
            conversationId: chatDeliveries.conversationId,
            providerEventId: chatDeliveries.providerEventId,
            principalId: chatDeliveries.principalId,
            normalizedEvent: chatDeliveries.normalizedEvent,
            createdAt: chatDeliveries.createdAt,
          })
          .from(chatDeliveries)
          .where(
            and(
              eq(chatDeliveries.companyId, authority.endpoint.companyId),
              eq(chatDeliveries.endpointId, authority.endpoint.id),
              sql`${chatDeliveries.conversationId} = any(string_to_array(${convIdCsv}, ',')::uuid[])`,
              ...(oldestDate && !Number.isNaN(oldestDate.getTime())
                ? [gte(chatDeliveries.createdAt, oldestDate)]
                : []),
              ...(latestDate && !Number.isNaN(latestDate.getTime())
                ? [lte(chatDeliveries.createdAt, latestDate)]
                : []),
              ...(hasValidCursor ? [lte(chatDeliveries.createdAt, cursorDate!)] : []),
            ),
          )
          .orderBy(desc(chatDeliveries.createdAt))
          .limit(batchScanLimit)
      : Promise.resolve([]),
    convIds.length > 0
      ? db
          .select({
            id: chatPublications.id,
            conversationId: chatPublications.conversationId,
            commentId: chatPublications.commentId,
            providerMessageId: chatPublications.providerMessageId,
            payload: chatPublications.payload,
            publishedAt: chatPublications.publishedAt,
            createdAt: chatPublications.createdAt,
          })
          .from(chatPublications)
          .where(
            and(
              eq(chatPublications.companyId, authority.endpoint.companyId),
              eq(chatPublications.endpointId, authority.endpoint.id),
              sql`${chatPublications.conversationId} = any(string_to_array(${convIdCsv}, ',')::uuid[])`,
              eq(chatPublications.state, "published"),
              ...(oldestDate && !Number.isNaN(oldestDate.getTime())
                ? [gte(chatPublications.createdAt, oldestDate)]
                : []),
              ...(latestDate && !Number.isNaN(latestDate.getTime())
                ? [lte(chatPublications.createdAt, latestDate)]
                : []),
              ...(hasValidCursor ? [lte(chatPublications.createdAt, cursorDate!)] : []),
            ),
          )
          .orderBy(desc(chatPublications.createdAt))
          .limit(batchScanLimit)
      : Promise.resolve([]),
    db
      .select({
        id: chatActions.id,
        text: sql<string | null>`${chatActions.payload}->'args'->>'text'`,
        targetChatId: sql<string | null>`${chatActions.payload}->>'targetChatId'`,
        targetThreadId: sql<string | null>`${chatActions.payload}->>'targetThreadId'`,
        messageId: sql<string | null>`${chatActions.result}->>'messageId'`,
        createdAt: chatActions.createdAt,
      })
      .from(chatActions)
      .where(
        and(
          eq(chatActions.companyId, authority.endpoint.companyId),
          eq(chatActions.endpointId, authority.endpoint.id),
          eq(chatActions.kind, "telegram_tool_write"),
          eq(chatActions.status, "processed"),
          sql`${chatActions.payload}->>'name' = 'telegram_post_message'`,
          sql`split_part(regexp_replace(coalesce(${chatActions.payload}->>'targetChatId', ''), '^telegram:', ''), ':', 1) = any(string_to_array(${normalizedChatCsv}, ','))`,
          ...(targetThread
            ? [
                sql`coalesce(nullif(regexp_replace(coalesce(${chatActions.payload}->>'targetThreadId', ''), '^.*:', ''), ''), '') = ${targetThread}`,
              ]
            : []),
          ...(oldestDate && !Number.isNaN(oldestDate.getTime())
            ? [gte(chatActions.createdAt, oldestDate)]
            : []),
          ...(latestDate && !Number.isNaN(latestDate.getTime())
            ? [lte(chatActions.createdAt, latestDate)]
            : []),
          ...(hasValidCursor ? [lte(chatActions.createdAt, cursorDate!)] : []),
        ),
      )
      .orderBy(desc(chatActions.createdAt))
      .limit(batchScanLimit),
  ]);

  const deliveryIds = deliveries.map((d) => d.id);
  const principalIds = Array.from(
    new Set(
      deliveries
        .map((d) => d.principalId)
        .filter((id): id is string => Boolean(id)),
    ),
  );

  const [inboundLinks, principals] = await Promise.all([
    deliveryIds.length > 0
      ? db
          .select({
            deliveryId: chatMessageLinks.deliveryId,
            commentId: chatMessageLinks.commentId,
          })
          .from(chatMessageLinks)
          .where(
            and(
              eq(chatMessageLinks.companyId, authority.endpoint.companyId),
              eq(chatMessageLinks.endpointId, authority.endpoint.id),
              eq(chatMessageLinks.direction, "inbound"),
              sql`${chatMessageLinks.deliveryId} = any(string_to_array(${deliveryIds.join(",")}, ',')::uuid[])`,
            ),
          )
      : Promise.resolve([]),
    principalIds.length > 0
      ? db
          .select({
            id: chatExternalPrincipals.id,
            externalId: chatExternalPrincipals.externalId,
          })
          .from(chatExternalPrincipals)
          .where(
            and(
              eq(chatExternalPrincipals.companyId, authority.endpoint.companyId),
              sql`${chatExternalPrincipals.id} = any(string_to_array(${principalIds.join(",")}, ',')::uuid[])`,
            ),
          )
      : Promise.resolve([]),
  ]);

  const principalExternalById = new Map(
    principals.map((p) => [p.id, p.externalId]),
  );
  const commentIdByDeliveryId = new Map<string, string>();
  for (const link of inboundLinks) {
    if (link.deliveryId && link.commentId) {
      commentIdByDeliveryId.set(link.deliveryId, link.commentId);
    }
  }

  const neededCommentIds = Array.from(
    new Set([
      ...commentIdByDeliveryId.values(),
      ...publications
        .map((p) => p.commentId)
        .filter((id): id is string => Boolean(id)),
    ]),
  );
  const comments =
    neededCommentIds.length > 0
      ? await db
          .select({
            id: issueComments.id,
            body: issueComments.body,
          })
          .from(issueComments)
          .where(
            and(
              eq(issueComments.companyId, authority.endpoint.companyId),
              sql`${issueComments.id} = any(string_to_array(${neededCommentIds.join(",")}, ',')::uuid[])`,
            ),
          )
      : [];
  const commentById = new Map(comments.map((c) => [c.id, c.body]));

  for (const d of deliveries) {
    const conv = d.conversationId ? convById.get(d.conversationId) : undefined;
    const chatKey = normalizeTelegramChatId(conv?.externalConversationId);
    const bucket = byChat.get(chatKey);
    if (!bucket) continue;
    const eventObj =
      d.normalizedEvent && typeof d.normalizedEvent === "object"
        ? (d.normalizedEvent as Record<string, unknown>)
        : null;
    const eventMessage =
      eventObj?.message && typeof eventObj.message === "object"
        ? (eventObj.message as Record<string, unknown>)
        : null;
    const linkedCommentId = commentIdByDeliveryId.get(d.id);
    const text =
      (typeof eventMessage?.text === "string" ? eventMessage.text : "") ||
      (typeof eventMessage?.body === "string" ? eventMessage.body : "") ||
      (typeof eventObj?.text === "string" ? eventObj.text : "") ||
      (linkedCommentId ? commentById.get(linkedCommentId) ?? "" : "");
    if (!text) continue;
    const normalizedThread = normalizeTelegramThreadId(conv?.externalThreadId);
    const threadId = normalizedThread ? Number(normalizedThread) : null;
    bucket.push({
      id: d.id,
      direction: "inbound",
      chatId: chatKey,
      messageThreadId: threadId,
      providerMessageId: d.providerEventId,
      authorId: d.principalId
        ? principalExternalById.get(d.principalId) ?? d.principalId
        : null,
      text,
      createdAt: d.createdAt.toISOString(),
    });
  }

  for (const p of publications) {
    const conv = convById.get(p.conversationId);
    const chatKey = normalizeTelegramChatId(conv?.externalConversationId);
    const bucket = byChat.get(chatKey);
    if (!bucket) continue;
    const text =
      (typeof p.payload.text === "string" ? p.payload.text : "") ||
      (p.commentId ? commentById.get(p.commentId) ?? "" : "");
    if (!text) continue;
    const normalizedThread = normalizeTelegramThreadId(conv?.externalThreadId);
    const threadId = normalizedThread ? Number(normalizedThread) : null;
    bucket.push({
      id: p.id,
      direction: "outbound",
      chatId: chatKey,
      messageThreadId: threadId,
      providerMessageId: p.providerMessageId,
      authorId: authority.botUserId,
      text,
      createdAt: p.createdAt.toISOString(),
    });
  }

  for (const s of explicitSends) {
    const chatKey = normalizeTelegramChatId(s.targetChatId);
    const bucket = byChat.get(chatKey);
    if (!bucket) continue;
    const text = typeof s.text === "string" ? s.text : "";
    if (!text) continue;
    const normalizedThread = normalizeTelegramThreadId(s.targetThreadId);
    const threadId = normalizedThread ? Number(normalizedThread) : null;
    bucket.push({
      id: s.id,
      direction: "outbound",
      chatId: chatKey,
      messageThreadId: threadId,
      providerMessageId: s.messageId,
      authorId: authority.botUserId,
      text,
      createdAt: s.createdAt.toISOString(),
    });
  }

  const cursorMs = hasValidCursor ? cursorDate!.getTime() : null;
  for (const [chatKey, bucket] of byChat.entries()) {
    bucket.sort(
      (a, b) =>
        Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
        b.id.localeCompare(a.id),
    );
    if (cursorMs !== null) {
      byChat.set(
        chatKey,
        bucket.filter((m) => {
          const ts = Date.parse(m.createdAt);
          if (ts < cursorMs) return true;
          if (ts > cursorMs) return false;
          return cursorTieId ? m.id.localeCompare(cursorTieId) < 0 : false;
        }),
      );
    }
  }
  return byChat;
}

async function loadAdmittedMessages(
  db: Db,
  authority: TelegramTaskAuthority,
  chatId: string,
  opts?: {
    messageThreadId?: number;
    oldest?: string;
    latest?: string;
    beforeCursor?: string;
    scanLimit?: number;
  },
): Promise<AdmittedMessage[]> {
  const normalizedChatId = normalizeTelegramChatId(chatId);
  if (!normalizedChatId) return [];
  const byChat = await loadAdmittedMessagesBatch(db, authority, [normalizedChatId], opts);
  return byChat.get(normalizedChatId) ?? [];
}

export async function executeTelegramHistory(
  db: Db,
  authority: TelegramTaskAuthority,
  args: {
    chatId: string;
    messageThreadId?: number;
    oldest?: string;
    latest?: string;
    cursor?: string;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
) {
  const { isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    args.chatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(db, authority, args.chatId, isPrivateSource);

  const limit = args.limit ?? 25;
  const all = await loadAdmittedMessages(db, authority, args.chatId, {
    messageThreadId: args.messageThreadId,
    oldest: args.oldest,
    latest: args.latest,
    beforeCursor: args.cursor,
    scanLimit: limit + 1,
  });

  const hasMore = all.length > limit;
  const slice = all.slice(0, limit);
  const lastMsg = slice[slice.length - 1];
  const nextCursor =
    hasMore && lastMsg ? `${lastMsg.createdAt}|${lastMsg.id}` : null;

  return {
    chatId: args.chatId,
    messageThreadId: args.messageThreadId ?? null,
    messages: slice,
    nextCursor,
    coverage:
      "Telegram Bot API does not provide arbitrary chat history; only Paperclip-admitted messages (deliveries and published bot replies) are stored and returned.",
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramSearch(
  db: Db,
  authority: TelegramTaskAuthority,
  args: {
    chatIds: string[];
    query?: string;
    fromUserId?: string;
    oldest?: string;
    latest?: string;
    cursor?: string;
    limit?: number;
  },
  fetchImpl: typeof fetch = fetch,
) {
  const perChatLimit = args.limit ?? 20;
  const queryLower = args.query?.toLowerCase();

  // Verify membership across all requested chats in parallel, then enforce
  // private-source boundaries and load transcripts concurrently.
  const verifiedChats = await Promise.all(
    args.chatIds.map(async (chatId) => {
      const { isPrivateSource } = await verifyTelegramChatMembership(
        authority,
        chatId,
        fetchImpl,
      );
      return { chatId, isPrivateSource };
    }),
  );

  await enforceAndRecordTelegramPrivateSources(db, authority, verifiedChats);

  const transcriptsByChat = await loadAdmittedMessagesBatch(
    db,
    authority,
    verifiedChats.map((c) => c.chatId),
    {
      oldest: args.oldest,
      latest: args.latest,
      scanLimit: 100,
    },
  );

  const results = verifiedChats.map(({ chatId }) => {
    const all = transcriptsByChat.get(normalizeTelegramChatId(chatId)) ?? [];
    const matched = all.filter((m) => {
      if (args.fromUserId && m.authorId !== args.fromUserId) return false;
      if (queryLower && !m.text.toLowerCase().includes(queryLower)) return false;
      return true;
    });
    return {
      chatId,
      scannedCount: all.length,
      matches: matched.slice(0, perChatLimit),
    };
  });

  return {
    results,
    coverage:
      "Bounded search over Paperclip-admitted Telegram transcripts only (up to 5 chats, <=20 matches per chat). Telegram Bot API has no arbitrary history search; results are not exhaustive.",
    sourceTrust: "untrusted" as const,
  };
}

export async function executeTelegramFile(
  db: Db,
  authority: TelegramTaskAuthority,
  args: { attachmentId: string },
  fetchImpl: typeof fetch = fetch,
) {
  const [row] = await db
    .select({
      attachment: issueAttachments,
      asset: assets,
    })
    .from(issueAttachments)
    .innerJoin(
      assets,
      and(
        eq(assets.id, issueAttachments.assetId),
        eq(assets.companyId, authority.endpoint.companyId),
      ),
    )
    .where(
      and(
        eq(issueAttachments.id, args.attachmentId),
        eq(issueAttachments.companyId, authority.endpoint.companyId),
        eq(issueAttachments.issueId, authority.issueId),
      ),
    )
    .limit(1);

  if (!row) {
    throw notFound("Attachment not found on this task");
  }

  // Follow issueCommentId back to any inbound Telegram source chat, verify live
  // membership, and commit private-source taint BEFORE returning file bytes.
  await enforceTelegramAttachmentSourceAccess(
    db,
    authority,
    row.attachment.issueCommentId,
    fetchImpl,
  );

  const contentType = row.asset.contentType;
  const byteSize = row.asset.byteSize;
  const filename = row.asset.originalFilename ?? "attachment";

  if (!isUtf8TextContentType(contentType) || byteSize > MAX_INLINE_TEXT_BYTES) {
    return {
      attachmentId: row.attachment.id,
      filename,
      contentType,
      byteSize,
      content: null,
      limitation:
        byteSize > MAX_INLINE_TEXT_BYTES
          ? `Metadata only: file exceeds ${MAX_INLINE_TEXT_BYTES} bytes inline UTF-8 limit; do not claim to have read its contents.`
          : `Metadata only: binary content type (${contentType}) cannot be inlined as UTF-8 text; do not claim to have read its contents.`,
      sourceTrust: "untrusted" as const,
    };
  }

  const storage = getStorageService();
  const obj = await storage.getObject(authority.endpoint.companyId, row.asset.objectKey);
  const chunks: Buffer[] = [];
  for await (const chunk of obj.stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const content = Buffer.concat(chunks).toString("utf8");

  return {
    attachmentId: row.attachment.id,
    filename,
    contentType,
    byteSize,
    content,
    limitation: null,
    sourceTrust: "untrusted" as const,
  };
}
