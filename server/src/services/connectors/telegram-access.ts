import {
  chatActions,
  chatConversations,
  chatEndpointResources,
  chatEndpoints,
  chatMessageLinks,
  type Db,
} from "@paperclipai/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import { conflict, forbidden, unprocessable } from "../../errors.js";
import type { TelegramTaskAuthority } from "./telegram-authority.js";

export type TelegramApiResult<T = unknown> = {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
};

export class TelegramBotApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAfterSeconds?: number;
  readonly transportUncertain: boolean;

  constructor(
    status: number,
    message: string,
    code: string,
    opts?: { retryAfterSeconds?: number; transportUncertain?: boolean },
  ) {
    super(message);
    this.name = "TelegramBotApiError";
    this.status = status;
    this.code = code;
    this.retryAfterSeconds = opts?.retryAfterSeconds;
    this.transportUncertain = opts?.transportUncertain ?? false;
  }
}

export function parseRetryAfterSeconds(
  headerValue: string | null,
  bodyRetryAfter?: number,
): number | undefined {
  if (typeof bodyRetryAfter === "number" && Number.isFinite(bodyRetryAfter) && bodyRetryAfter > 0) {
    return Math.ceil(bodyRetryAfter);
  }
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  const asNum = Number(trimmed);
  if (Number.isFinite(asNum) && asNum > 0) return Math.ceil(asNum);
  const asDate = Date.parse(trimmed);
  if (!Number.isNaN(asDate)) {
    const delta = Math.ceil((asDate - Date.now()) / 1000);
    return delta > 0 ? delta : 1;
  }
  return undefined;
}

const DEFAULT_TELEGRAM_API_TIMEOUT_MS = 25_000;

export async function telegramBotApiCall<T = unknown>(
  botToken: string,
  method: string,
  payload: Record<string, unknown> | FormData,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<T> {
  const effectiveSignal = signal ?? AbortSignal.timeout(DEFAULT_TELEGRAM_API_TIMEOUT_MS);
  if (effectiveSignal.aborted) {
    throw new TelegramBotApiError(
      504,
      `Telegram ${method} aborted before dispatch`,
      "telegram_transport_uncertain",
      { transportUncertain: true },
    );
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/${method}`;
  let response: Response;
  try {
    response =
      payload instanceof FormData
        ? await fetchImpl(url, { method: "POST", body: payload, signal: effectiveSignal })
        : await fetchImpl(url, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(payload),
            signal: effectiveSignal,
          });
  } catch (err) {
    throw new TelegramBotApiError(
      502,
      `Telegram transport error during ${method}: ${err instanceof Error ? err.message : String(err)}`,
      "telegram_transport_uncertain",
      { transportUncertain: true },
    );
  }

  let body: TelegramApiResult<T> | null = null;
  try {
    body = (await response.json()) as TelegramApiResult<T>;
  } catch {
    body = null;
  }

  if (response.status === 429 || body?.error_code === 429) {
    const retryAfterSeconds =
      parseRetryAfterSeconds(
        response.headers.get("retry-after"),
        body?.parameters?.retry_after,
      ) ?? 5;
    throw new TelegramBotApiError(
      429,
      body?.description ?? `Telegram rate limited ${method}`,
      "telegram_rate_limited",
      { retryAfterSeconds },
    );
  }

  if (response.ok && body === null) {
    throw new TelegramBotApiError(
      502,
      `Telegram ${method} returned an unreadable response body`,
      "telegram_transport_uncertain",
      { transportUncertain: true },
    );
  }

  if (!response.ok || !body?.ok) {
    const status = response.status >= 500 ? 502 : response.status >= 400 ? response.status : 400;
    throw new TelegramBotApiError(
      status,
      body?.description ?? `Telegram ${method} failed with HTTP ${response.status}`,
      status === 502 ? "telegram_transport_uncertain" : "telegram_api_error",
      { transportUncertain: status === 502 },
    );
  }

  return body.result as T;
}

export type TelegramChatInfo = {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  is_forum?: boolean;
  description?: string;
};

export type TelegramChatMemberInfo = {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
  is_member?: boolean;
  user: {
    id: number;
    is_bot?: boolean;
    first_name?: string;
    last_name?: string;
    username?: string;
  };
  custom_title?: string;
};

function isActiveMember(member: TelegramChatMemberInfo | null | undefined): boolean {
  if (!member) return false;
  if (member.status === "creator" || member.status === "administrator" || member.status === "member") {
    return true;
  }
  if (member.status === "restricted") {
    return member.is_member !== false;
  }
  return false;
}

export function normalizeTelegramChatId(raw: string | null | undefined): string {
  if (!raw) return "";
  let value = raw.trim();
  if (value.startsWith("telegram:")) {
    value = value.slice("telegram:".length);
  }
  const colonIndex = value.indexOf(":");
  if (colonIndex !== -1) {
    value = value.slice(0, colonIndex);
  }
  return value.trim();
}

export function normalizeTelegramThreadId(
  raw: string | number | null | undefined,
): string | null {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (value.includes(":")) {
    const parts = value.split(":");
    const last = parts[parts.length - 1]?.trim();
    return last && /^\d+$/.test(last) ? last : null;
  }
  return /^\d+$/.test(value) ? value : null;
}

export function telegramChatIdCandidates(chatId: string): string[] {
  const normalized = normalizeTelegramChatId(chatId);
  if (!normalized) return [];
  return Array.from(new Set([normalized, `telegram:${normalized}`]));
}

export function isTelegramPrivateChatId(chatId: string): boolean {
  const normalized = normalizeTelegramChatId(chatId);
  return normalized.length > 0 && !normalized.startsWith("-");
}

export function isTelegramChatPrivateSource(chat: Pick<TelegramChatInfo, "type" | "username">): boolean {
  if (chat.type === "private") return true;
  return !chat.username || chat.username.trim().length === 0;
}

export async function verifyTelegramChatMembership(
  authority: TelegramTaskAuthority,
  chatId: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{
  chat: TelegramChatInfo;
  isPrivateSource: boolean;
}> {
  if (isTelegramPrivateChatId(chatId)) {
    if (chatId !== authority.telegramUserId) {
      throw forbidden(
        "Cannot access another person's 1:1 Telegram DM with the bot",
        { code: "telegram_dm_access_denied" },
      );
    }
    let chat: TelegramChatInfo;
    try {
      chat = await telegramBotApiCall<TelegramChatInfo>(
        authority.botToken,
        "getChat",
        { chat_id: chatId },
        fetchImpl,
      );
    } catch {
      chat = { id: Number(chatId), type: "private" };
    }
    return { chat, isPrivateSource: true };
  }

  let chat: TelegramChatInfo;
  try {
    chat = await telegramBotApiCall<TelegramChatInfo>(
      authority.botToken,
      "getChat",
      { chat_id: chatId },
      fetchImpl,
    );
  } catch (err) {
    if (err instanceof TelegramBotApiError && err.status === 429) throw err;
    throw forbidden("Telegram chat is not accessible to this bot", {
      code: "telegram_chat_inaccessible",
    });
  }

  if (chat.type === "private") {
    if (String(chat.id) !== authority.telegramUserId) {
      throw forbidden(
        "Cannot access another person's 1:1 Telegram DM with the bot",
        { code: "telegram_dm_access_denied" },
      );
    }
    return { chat, isPrivateSource: true };
  }

  const [botMember, requesterMember] = await Promise.all([
    telegramBotApiCall<TelegramChatMemberInfo>(
      authority.botToken,
      "getChatMember",
      { chat_id: chatId, user_id: Number(authority.botUserId) },
      fetchImpl,
    ).catch(() => null),
    telegramBotApiCall<TelegramChatMemberInfo>(
      authority.botToken,
      "getChatMember",
      { chat_id: chatId, user_id: Number(authority.telegramUserId) },
      fetchImpl,
    ).catch(() => null),
  ]);

  if (!isActiveMember(botMember)) {
    throw forbidden("Bot is not an active member of this Telegram chat", {
      code: "telegram_bot_not_member",
    });
  }
  if (!isActiveMember(requesterMember)) {
    throw forbidden("Linked requester is not an active member of this Telegram chat", {
      code: "telegram_requester_not_member",
    });
  }

  return {
    chat,
    isPrivateSource: isTelegramChatPrivateSource(chat),
  };
}

/**
 * Enforces cross-chat private research boundaries and commits durable
 * `telegram_private_source` markers in a single batched insert BEFORE returning
 * retrieved private content.
 */
export async function enforceAndRecordTelegramPrivateSources(
  db: Db,
  authority: TelegramTaskAuthority,
  sources: Array<{ chatId: string; isPrivateSource: boolean }>,
): Promise<void> {
  const originatingChatId = normalizeTelegramChatId(
    authority.conversation?.externalConversationId,
  );
  const privateChatIds: string[] = [];
  const seen = new Set<string>();

  for (const { chatId, isPrivateSource } of sources) {
    if (!isPrivateSource) continue;
    const normalizedChatId = normalizeTelegramChatId(chatId);
    if (!normalizedChatId || seen.has(normalizedChatId)) continue;
    // Refuse cross-chat private reads from a shared group-origin task.
    if (
      authority.conversation &&
      !authority.conversation.isDirectMessage &&
      originatingChatId !== normalizedChatId
    ) {
      throw forbidden(
        "Cross-chat private reads are forbidden from a shared Telegram group task. Move to a 1:1 DM with the bot for private research.",
        { code: "telegram_cross_chat_private_research_forbidden" },
      );
    }
    seen.add(normalizedChatId);
    privateChatIds.push(normalizedChatId);
  }

  if (privateChatIds.length === 0) return;

  await db
    .insert(chatActions)
    .values(
      privateChatIds.map((normalizedChatId) => ({
        companyId: authority.endpoint.companyId,
        endpointId: authority.endpoint.id,
        conversationId: authority.conversation?.id ?? null,
        principalId: authority.principalId,
        kind: "telegram_private_source" as const,
        providerActionId: `telegram-private:${authority.issueId}:${normalizedChatId}:${authority.telegramUserId}`,
        status: "processed" as const,
        payload: {
          issueId: authority.issueId,
          chatId: normalizedChatId,
          requesterId: authority.telegramUserId,
        },
        result: null,
      })),
    )
    .onConflictDoNothing();
}

export async function enforceAndRecordTelegramPrivateSource(
  db: Db,
  authority: TelegramTaskAuthority,
  chatId: string,
  isPrivateSource: boolean,
): Promise<void> {
  await enforceAndRecordTelegramPrivateSources(db, authority, [
    { chatId, isPrivateSource },
  ]);
}

/**
 * Checks whether publishing/writing to `targetChatId` is allowed under the
 * private-source taint boundary for `(companyId, endpointId, issueId)`.
 *
 * When any `telegram_private_source` marker exists for this issue, writes and
 * automatic `chat_publications` are restricted to:
 *   - that exact source chat (when only a single source chat is tainted), OR
 *   - the linked requester's 1:1 DM (`requesterTelegramUserId`).
 */
export async function telegramPublicationAllowed(
  db: Pick<Db, "select">,
  companyId: string,
  _endpointId: string,
  issueId: string,
  targetChatId: string,
  requesterTelegramUserId: string | null,
): Promise<boolean> {
  // Check private-source markers across ALL Telegram endpoints for this task
  // and filter by issueId in SQL without loading full JSONB payloads.
  const issueMarkers = await db
    .select({
      chatId: sql<string | null>`${chatActions.payload}->>'chatId'`,
      requesterId: sql<string | null>`${chatActions.payload}->>'requesterId'`,
    })
    .from(chatActions)
    .where(
      and(
        eq(chatActions.companyId, companyId),
        eq(chatActions.kind, "telegram_private_source"),
        eq(chatActions.status, "processed"),
        sql`${chatActions.payload}->>'issueId' = ${issueId}`,
      ),
    );

  if (issueMarkers.length === 0) return true;

  const normalizedTarget = normalizeTelegramChatId(targetChatId);
  const normalizedRequester = requesterTelegramUserId
    ? normalizeTelegramChatId(requesterTelegramUserId)
    : null;

  const sourceChatIds = new Set(
    issueMarkers
      .map((m) => (typeof m.chatId === "string" ? normalizeTelegramChatId(m.chatId) : ""))
      .filter(Boolean),
  );
  const requesterIds = new Set(
    issueMarkers
      .map((m) =>
        typeof m.requesterId === "string"
          ? normalizeTelegramChatId(m.requesterId)
          : "",
      )
      .filter(Boolean),
  );

  // Target is the linked requester's 1:1 DM.
  if (normalizedRequester && normalizedTarget === normalizedRequester) {
    return true;
  }
  if (requesterIds.size === 1 && requesterIds.has(normalizedTarget)) {
    return true;
  }

  // Target is the exact single tainted source chat.
  if (sourceChatIds.size === 1 && sourceChatIds.has(normalizedTarget)) {
    return true;
  }

  return false;
}

/**
 * Follows an attachment's `issueCommentId` back to any inbound Telegram source
 * chat, verifies live membership, and commits private-source taint BEFORE
 * returning or re-uploading bytes.
 */
export async function enforceTelegramAttachmentSourceAccess(
  db: Db,
  authority: TelegramTaskAuthority,
  issueCommentId: string | null | undefined,
  fetchImpl: typeof fetch = fetch,
): Promise<void> {
  if (!issueCommentId) return;
  const [inboundSource] = await db
    .select({
      externalConversationId: chatConversations.externalConversationId,
    })
    .from(chatMessageLinks)
    .innerJoin(
      chatConversations,
      and(
        eq(chatConversations.id, chatMessageLinks.conversationId),
        eq(chatConversations.companyId, authority.endpoint.companyId),
      ),
    )
    .innerJoin(
      chatEndpoints,
      and(
        eq(chatEndpoints.id, chatConversations.endpointId),
        eq(chatEndpoints.companyId, authority.endpoint.companyId),
        eq(chatEndpoints.provider, "telegram"),
      ),
    )
    .where(
      and(
        eq(chatMessageLinks.companyId, authority.endpoint.companyId),
        eq(chatMessageLinks.direction, "inbound"),
        eq(chatMessageLinks.commentId, issueCommentId),
      ),
    )
    .limit(1);

  if (!inboundSource) return;
  const sourceChatId = normalizeTelegramChatId(
    inboundSource.externalConversationId,
  );
  if (!sourceChatId) return;

  const { isPrivateSource } = await verifyTelegramChatMembership(
    authority,
    sourceChatId,
    fetchImpl,
  );
  await enforceAndRecordTelegramPrivateSource(
    db,
    authority,
    sourceChatId,
    isPrivateSource,
  );
}

/**
 * Allowed Chats & Groups controls writes and responses, NOT reads.
 */
export async function assertTelegramWriteDestinationAllowed(
  db: Db,
  authority: TelegramTaskAuthority,
  chatId: string,
): Promise<void> {
  const allowedByTaint = await telegramPublicationAllowed(
    db,
    authority.endpoint.companyId,
    authority.endpoint.id,
    authority.issueId,
    chatId,
    authority.telegramUserId,
  );
  if (!allowedByTaint) {
    throw forbidden(
      "Destination blocked by private-source taint boundary; private content may only be sent to its exact source chat or the linked requester's 1:1 DM",
      { code: "telegram_private_source_taint_blocked" },
    );
  }

  if (isTelegramPrivateChatId(chatId)) {
    if (chatId !== authority.telegramUserId) {
      throw forbidden(
        "Cannot send 1:1 Telegram DMs to another person",
        { code: "telegram_dm_access_denied" },
      );
    }
    if (!authority.endpoint.allowDirectMessages) {
      throw forbidden(
        "Direct messages are disabled for this Telegram bot",
        { code: "telegram_dm_disabled" },
      );
    }
    return;
  }

  if (!authority.endpoint.allowGroupChats) {
    throw forbidden(
      "Group chats are disabled for this Telegram bot",
      { code: "telegram_group_chats_disabled" },
    );
  }

  const [resource] = await db
    .select()
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.companyId, authority.endpoint.companyId),
        eq(chatEndpointResources.endpointId, authority.endpoint.id),
        inArray(
          chatEndpointResources.providerResourceId,
          telegramChatIdCandidates(chatId),
        ),
      ),
    )
    .limit(1);

  if (!resource || !resource.enabled || resource.availability !== "available") {
    throw forbidden(
      "Telegram chat is not enabled in Allowed Chats & Groups for bot writes",
      { code: "telegram_destination_not_allowed" },
    );
  }
}

export async function findTelegramConversationForChat(
  db: Db,
  authority: TelegramTaskAuthority,
  chatId: string,
  messageThreadId?: number,
) {
  const threadKey = normalizeTelegramThreadId(messageThreadId);
  const rows = await db
    .select()
    .from(chatConversations)
    .where(
      and(
        eq(chatConversations.companyId, authority.endpoint.companyId),
        eq(chatConversations.endpointId, authority.endpoint.id),
        inArray(
          chatConversations.externalConversationId,
          telegramChatIdCandidates(chatId),
        ),
      ),
    );
  if (threadKey) {
    return (
      rows.find(
        (r) => normalizeTelegramThreadId(r.externalThreadId) === threadKey,
      ) ??
      rows[0] ??
      null
    );
  }
  return rows[0] ?? null;
}

export { conflict, unprocessable };
