import { and, desc, eq, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { inUuidArray } from "../database-id-filter.js";
import type { Db } from "@paperclipai/db";
import { chatShareRecipients, companyMemberships, directChatMessages, directChats } from "@paperclipai/db";
import type {
  MarkDirectChatReadInput,
  DirectChatMessage,
  DirectChatSummary,
  DirectChatThread,
  ListDirectChatMessagesQuery, ListDirectChatsQuery,
  SendDirectChatMessageInput,
} from "@paperclipai/shared";
import { DIRECT_CHAT_LIST_LIMIT, DIRECT_CHAT_PAGE_SIZE } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import type { AuthorizationActor } from "./authorization.js";
import { chatShareService } from "./chat-shares.js";
import { directChatPair, touchDirectChats } from "./direct-chat-writes.js";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

type MessageRow = typeof directChatMessages.$inferSelect;

/**
 * Conversations between two people of one company. Only the two people can
 * read or write one; agents have no route to it. It is part of Chat sharing
 * and is off unless that setting is on.
 */
export function directChatService(db: Db) {
  const shares = chatShareService(db);

  /** The other person must be an active member of this company, and not the caller. */
  async function assertPeer(companyId: string, userId: string, otherUserId: string) {
    if (otherUserId === userId) throw notFound("Person not found");
    const [member] = await db
      .select({ id: companyMemberships.principalId })
      .from(companyMemberships)
      .where(
        and(
          eq(companyMemberships.companyId, companyId),
          eq(companyMemberships.principalType, "user"),
          eq(companyMemberships.status, "active"),
          eq(companyMemberships.principalId, otherUserId),
        ),
      );
    if (!member) throw notFound("Person not found");
  }

  function pairCondition(companyId: string, userId: string, otherUserId: string) {
    const pair = directChatPair(userId, otherUserId);
    return and(
      eq(directChats.companyId, companyId),
      eq(directChats.userLowId, pair.userLowId),
      eq(directChats.userHighId, pair.userHighId),
    );
  }

  async function toMessages(companyId: string, actor: AuthorizationActor, rows: MessageRow[]): Promise<DirectChatMessage[]> {
    const shareIds = [...new Set(rows.flatMap((row) => (row.chatShareId ? [row.chatShareId] : [])))];
    const shareById = await shares.readableByIds(companyId, shareIds, actor);
    return rows.map((row) => ({
      id: row.id,
      authorUserId: row.authorUserId,
      body: row.body,
      shareId: row.chatShareId,
      share: row.chatShareId ? (shareById.get(row.chatShareId) ?? null) : null,
      createdAt: row.createdAt.toISOString(),
    }));
  }

  return {
    /**
     * One page of the caller's conversations, most recently active first. A
     * page of `limit` entries or more may have older ones after it: they are
     * the page whose `before` is the `lastMessageAt` of entry number `limit`.
     */
    async list(companyId: string, userId: string, query: ListDirectChatsQuery = {}): Promise<DirectChatSummary[]> {
      await shares.assertEnabled();
      const limit = query.limit ?? DIRECT_CHAT_LIST_LIMIT;
      const mine = or(
        and(eq(directChats.companyId, companyId), eq(directChats.userLowId, userId)),
        and(eq(directChats.companyId, companyId), eq(directChats.userHighId, userId)),
      );
      const chats = await db
        .select()
        .from(directChats)
        .where(and(mine, query.before ? lt(directChats.lastMessageAt, new Date(query.before)) : undefined))
        .orderBy(desc(directChats.lastMessageAt), desc(directChats.id))
        .limit(limit);
      if (!chats.length) return [];
      if (chats.length === limit) {
        // The cursor is a millisecond and the column is finer. Conversations in
        // the last row's millisecond join this page, so the next page starts
        // strictly before it and never repeats or skips a conversation.
        const last = chats.at(-1)!.lastMessageAt.getTime();
        chats.push(...await db
          .select()
          .from(directChats)
          .where(
            and(
              mine,
              gte(directChats.lastMessageAt, new Date(last)),
              lt(directChats.lastMessageAt, new Date(last + 1)),
              sql`${directChats.id} <> all(${sql.param(chats.map((chat) => chat.id))}::uuid[])`,
            ),
          )
          .orderBy(desc(directChats.lastMessageAt), desc(directChats.id)));
      }
      const chatIds = chats.map((chat) => chat.id);
      const [lastRows, unreadRows] = await Promise.all([
        db
          .selectDistinctOn([directChatMessages.chatId], {
            chatId: directChatMessages.chatId,
            authorUserId: directChatMessages.authorUserId,
            body: directChatMessages.body,
            shareId: directChatMessages.chatShareId,
            createdAt: directChatMessages.createdAt,
          })
          .from(directChatMessages)
          .where(inUuidArray(directChatMessages.chatId, chatIds))
          .orderBy(directChatMessages.chatId, desc(directChatMessages.createdAt)),
        db
          .select({ chatId: directChatMessages.chatId, count: sql<number>`count(*)::int` })
          .from(directChatMessages)
          .innerJoin(directChats, eq(directChats.id, directChatMessages.chatId))
          .where(
            and(
              inUuidArray(directChatMessages.chatId, chatIds),
              sql`${directChatMessages.authorUserId} <> ${userId}`,
              sql`${directChatMessages.createdAt} > coalesce(case when ${directChats.userLowId} = ${userId} then ${directChats.userLowLastReadAt} else ${directChats.userHighLastReadAt} end, '-infinity'::timestamptz)`,
            ),
          )
          .groupBy(directChatMessages.chatId),
      ]);
      const lastByChat = new Map(lastRows.map((row) => [row.chatId, row]));
      const unreadByChat = new Map(unreadRows.map((row) => [row.chatId, row.count]));
      return chats.map((chat) => {
        const last = lastByChat.get(chat.id);
        return {
          id: chat.id,
          companyId: chat.companyId,
          userId: chat.userLowId === userId ? chat.userHighId : chat.userLowId,
          lastMessageAt: chat.lastMessageAt.toISOString(),
          lastMessage: last
            ? { authorUserId: last.authorUserId, body: last.body, shareId: last.shareId, createdAt: last.createdAt.toISOString() }
            : null,
          unreadCount: unreadByChat.get(chat.id) ?? 0,
        };
      });
    },

    /**
     * One page of the caller's conversation with `otherUserId`, oldest first.
     * A conversation that has not started yet is an empty page, not an error.
     */
    async getThread(
      companyId: string,
      actor: AuthorizationActor,
      userId: string,
      otherUserId: string,
      query: ListDirectChatMessagesQuery = {},
    ): Promise<DirectChatThread> {
      await shares.assertEnabled();
      const [chat] = await db.select({ id: directChats.id }).from(directChats).where(pairCondition(companyId, userId, otherUserId));
      if (!chat) {
        // Someone who has left keeps their past conversations readable; a new one cannot be opened with them.
        await assertPeer(companyId, userId, otherUserId);
        return { chatId: null, userId: otherUserId, messages: [], nextBefore: null };
      }
      const limit = query.limit ?? DIRECT_CHAT_PAGE_SIZE;
      const rows = await db
        .select()
        .from(directChatMessages)
        .where(
          and(
            eq(directChatMessages.chatId, chat.id),
            query.before ? lt(directChatMessages.createdAt, new Date(query.before)) : undefined,
          ),
        )
        .orderBy(desc(directChatMessages.createdAt), desc(directChatMessages.id))
        .limit(limit);
      const full = rows.length === limit;
      if (full) {
        // The cursor is a millisecond and the column is finer. Messages in the
        // last row's millisecond join this page, so the next page starts
        // strictly before it and never repeats or skips a message.
        const last = rows.at(-1)!.createdAt.getTime();
        rows.push(...await db
          .select()
          .from(directChatMessages)
          .where(
            and(
              eq(directChatMessages.chatId, chat.id),
              gte(directChatMessages.createdAt, new Date(last)),
              lt(directChatMessages.createdAt, new Date(last + 1)),
              sql`${directChatMessages.id} <> all(${sql.param(rows.map((row) => row.id))}::uuid[])`,
            ),
          )
          .orderBy(desc(directChatMessages.createdAt), desc(directChatMessages.id)));
      }
      return {
        chatId: chat.id,
        userId: otherUserId,
        messages: await toMessages(companyId, actor, [...rows].reverse()),
        nextBefore: full ? rows.at(-1)!.createdAt.toISOString() : null,
      };
    },

    /** Sends a text message, starting the conversation when it is the first. `created` is false for a repeated request. */
    async send(
      companyId: string,
      userId: string,
      otherUserId: string,
      input: SendDirectChatMessageInput,
      /**
       * Runs in the message's transaction, once, when the request made a new
       * message. What it writes is saved with the message or not at all, so a
       * repeat of a request that failed here makes the message again.
       */
      onCreated?: (tx: DbTransaction, sent: { message: DirectChatMessage; chatId: string }) => Promise<void>,
    ): Promise<{ message: DirectChatMessage; chatId: string; created: boolean }> {
      await shares.assertEnabled();
      await assertPeer(companyId, userId, otherUserId);
      const clientRequestId = input.clientRequestId ?? null;
      const toResult = (row: typeof directChatMessages.$inferSelect, created: boolean) => ({
        chatId: row.chatId,
        created,
        message: { id: row.id, authorUserId: row.authorUserId, body: row.body, shareId: null, share: null, createdAt: row.createdAt.toISOString() },
      });
      if (clientRequestId) {
        // A repeat of a request that already made its message changes nothing:
        // it must not move the sender's read time past a reply they have not seen.
        const [repeat] = await db
          .select({ message: directChatMessages })
          .from(directChatMessages)
          .innerJoin(directChats, eq(directChats.id, directChatMessages.chatId))
          .where(
            and(
              pairCondition(companyId, userId, otherUserId),
              eq(directChatMessages.authorUserId, userId),
              eq(directChatMessages.clientRequestId, clientRequestId),
            ),
          );
        if (repeat) return toResult(repeat.message, false);
      }
      return db.transaction(async (tx) => {
        const chatId = (await touchDirectChats(tx, { companyId, authorUserId: userId, peerUserIds: [otherUserId], authorIsReading: true })).get(otherUserId)!;
        const [inserted] = await tx
          .insert(directChatMessages)
          // Stamped after the conversation lock: see touchDirectChats.
          .values({ companyId, chatId, authorUserId: userId, body: input.body, clientRequestId, createdAt: sql`clock_timestamp()` })
          .onConflictDoNothing({
            target: [directChatMessages.chatId, directChatMessages.authorUserId, directChatMessages.clientRequestId],
            where: sql`${directChatMessages.clientRequestId} is not null`,
          })
          .returning();
        const row =
          inserted ??
          (
            await tx
              .select()
              .from(directChatMessages)
              .where(
                and(
                  eq(directChatMessages.chatId, chatId),
                  eq(directChatMessages.authorUserId, userId),
                  eq(directChatMessages.clientRequestId, clientRequestId!),
                ),
              )
          )[0]!;
        const result = toResult(row, !!inserted);
        if (inserted && onCreated) await onCreated(tx, result);
        return result;
      });
    },

    /**
     * Marks the conversation read for the caller up to `through`, the newest
     * message they have on screen (or up to now without it), and with it every
     * share sent to them in that part, so the Inbox and the conversation
     * agree. A message that arrived after `through` stays unread. The read
     * time never moves back. `changed` is false when there was nothing unread.
     */
    async markRead(
      companyId: string,
      userId: string,
      otherUserId: string,
      input: MarkDirectChatReadInput = {},
      onChanged?: (tx: DbTransaction) => Promise<void>,
    ): Promise<{ changed: boolean }> {
      await shares.assertEnabled();
      const [chat] = await db.select().from(directChats).where(pairCondition(companyId, userId, otherUserId));
      if (!chat) return { changed: false };
      const mineIsLow = chat.userLowId === userId;
      const lastReadAt = mineIsLow ? chat.userLowLastReadAt : chat.userHighLastReadAt;
      // The client's time is a millisecond and the column is finer: one
      // millisecond past it covers the message it names.
      const through = input.through ? new Date(new Date(input.through).getTime() + 1) : null;
      const boundary = through ? sql`least(now(), ${through.toISOString()}::timestamptz)` : sql`now()`;
      const mine = mineIsLow ? directChats.userLowLastReadAt : directChats.userHighLastReadAt;
      const readAt = sql`greatest(coalesce(${mine}, '-infinity'::timestamptz), ${boundary})`;
      // One transaction: the conversation and its shares are read together or
      // not at all, so the chat list and the Inbox never disagree.
      // `onChanged` runs in it too: what it writes, such as the activity
      // entry, is saved with the read, so a retry after a failure still finds
      // something to read and writes it again.
      return db.transaction(async (tx) => {
        await tx
          .update(directChats)
          .set(mineIsLow ? { userLowLastReadAt: readAt } : { userHighLastReadAt: readAt })
          .where(eq(directChats.id, chat.id));
        const readShares = await tx
          .update(chatShareRecipients)
          .set({ readAt: sql`now()` })
          .where(
            and(
              eq(chatShareRecipients.companyId, companyId),
              eq(chatShareRecipients.subjectType, "user"),
              eq(chatShareRecipients.subjectId, userId),
              isNull(chatShareRecipients.readAt),
              inArray(
                chatShareRecipients.shareId,
                tx
                  .select({ id: sql<string>`${directChatMessages.chatShareId}` })
                  .from(directChatMessages)
                  .where(
                    and(
                      eq(directChatMessages.chatId, chat.id),
                      sql`${directChatMessages.chatShareId} is not null`,
                      sql`${directChatMessages.createdAt} < ${boundary}`,
                    ),
                  ),
              ),
            ),
          )
          .returning({ id: chatShareRecipients.id });
        const movedForward = lastReadAt === null
          || (lastReadAt < chat.lastMessageAt && (!through || lastReadAt < through));
        const changed = readShares.length > 0 || movedForward;
        if (changed && onChanged) await onChanged(tx);
        return { changed };
      });
    },
  };
}
