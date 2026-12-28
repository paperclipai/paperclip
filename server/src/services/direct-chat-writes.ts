import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { directChatMessages, directChats } from "@paperclipai/db";

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

/** The one stored order for a pair of people, whichever of them opens the conversation. */
export function directChatPair(a: string, b: string): { userLowId: string; userHighId: string } {
  return a < b ? { userLowId: a, userHighId: b } : { userLowId: b, userHighId: a };
}

/**
 * Finds or starts the author's conversation with each of `peerUserIds` and
 * marks it as active now. `authorIsReading` also marks it read by the author:
 * true for a message written in the conversation, false for a share sent
 * from a task, whose sender may not have seen what waits for them there.
 * One statement however many people are named. Returns chat id by peer.
 */
export async function touchDirectChats(
  tx: Db | DbTransaction,
  input: { companyId: string; authorUserId: string; peerUserIds: string[]; authorIsReading: boolean },
): Promise<Map<string, string>> {
  // Sorted, so two requests that name the same people lock their conversations in one order.
  const peers = [...new Set(input.peerUserIds)].filter((id) => id !== input.authorUserId).sort();
  if (!peers.length) return new Map();
  const readNow = input.authorIsReading;
  const rows = await tx
    .insert(directChats)
    .values(
      peers.map((peer) => {
        const pair = directChatPair(input.authorUserId, peer);
        return {
          companyId: input.companyId,
          ...pair,
          userLowLastReadAt: readNow && pair.userLowId === input.authorUserId ? sql`now()` : null,
          userHighLastReadAt: readNow && pair.userHighId === input.authorUserId ? sql`now()` : null,
        };
      }),
    )
    .onConflictDoUpdate({
      target: [directChats.companyId, directChats.userLowId, directChats.userHighId],
      // now() is the time this transaction started. A request that waited
      // behind a newer one must not move a time back, so each keeps the later
      // of the stored value and now(). greatest() ignores a null.
      set: {
        lastMessageAt: sql`greatest(${directChats.lastMessageAt}, now())`,
        ...(readNow ? {
          userLowLastReadAt: sql`case when ${directChats.userLowId} = ${input.authorUserId} then greatest(${directChats.userLowLastReadAt}, now()) else ${directChats.userLowLastReadAt} end`,
          userHighLastReadAt: sql`case when ${directChats.userHighId} = ${input.authorUserId} then greatest(${directChats.userHighLastReadAt}, now()) else ${directChats.userHighLastReadAt} end`,
        } : {}),
      },
    })
    .returning({ id: directChats.id, userLowId: directChats.userLowId, userHighId: directChats.userHighId });
  return new Map(rows.map((row) => [row.userLowId === input.authorUserId ? row.userHighId : row.userLowId, row.id]));
}

/**
 * Puts a share into the sender's conversation with each person it was sent
 * to, so the share is read where the two of them talk. Runs in the
 * transaction that stores the share.
 */
export async function postShareToDirectChats(
  tx: DbTransaction,
  input: { companyId: string; senderUserId: string; recipientUserIds: string[]; shareId: string },
): Promise<void> {
  const chatByPeer = await touchDirectChats(tx, {
    companyId: input.companyId,
    authorUserId: input.senderUserId,
    peerUserIds: input.recipientUserIds,
    authorIsReading: false,
  });
  if (!chatByPeer.size) return;
  await tx.insert(directChatMessages).values(
    [...chatByPeer.values()].map((chatId) => ({
      companyId: input.companyId,
      chatId,
      authorUserId: input.senderUserId,
      chatShareId: input.shareId,
    })),
  );
}
