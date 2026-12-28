import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { activityLog, directChatMessages, directChats } from "@paperclipai/db";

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
  const peers = [...new Set(input.peerUserIds)].filter((id) => id !== input.authorUserId);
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
      set: {
        lastMessageAt: sql`now()`,
        ...(readNow ? {
          userLowLastReadAt: sql`case when ${directChats.userLowId} = ${input.authorUserId} then now() else ${directChats.userLowLastReadAt} end`,
          userHighLastReadAt: sql`case when ${directChats.userHighId} = ${input.authorUserId} then now() else ${directChats.userHighLastReadAt} end`,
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

/**
 * Keeps activity entries about a conversation between two people to those
 * two. Every reader of the activity log that can return rows of other
 * people applies it; with no viewer, no such entry is returned.
 */
export function directChatActivityCondition(viewerUserId?: string | null) {
  const ordinary = sql`${activityLog.entityType} <> 'direct_chat'`;
  if (!viewerUserId) return sql<boolean>`${ordinary}`;
  return sql<boolean>`(${ordinary}
    or (${activityLog.actorType} = 'user' and ${activityLog.actorId} = ${viewerUserId})
    or coalesce(${activityLog.details} -> 'recipientUserIds', '[]'::jsonb) @> to_jsonb(${viewerUserId}::text))`;
}
