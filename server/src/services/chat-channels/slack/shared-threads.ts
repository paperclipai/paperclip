import { and, eq, sql } from "drizzle-orm";
import { chatDeliveries, chatEndpointResources } from "@paperclipai/db";
import type { ChatThreadReplyMode } from "@paperclipai/shared";

import type { DbOrTransaction } from "../runtime-types.js";

type SlackThreadReply = {
  endpointId: string;
  connectionReplyMode: ChatThreadReplyMode;
  channelId: string;
  threadId: string;
  messageId: string;
  senderId: string;
};

export async function slackThreadReplyNeedsMention(
  database: DbOrTransaction,
  reply: SlackThreadReply,
): Promise<boolean> {
  const [channel] = await database
    .select({ threadReplyMode: chatEndpointResources.threadReplyMode })
    .from(chatEndpointResources)
    .where(
      and(
        eq(chatEndpointResources.endpointId, reply.endpointId),
        eq(chatEndpointResources.type, "channel"),
        eq(chatEndpointResources.providerResourceId, reply.channelId),
      ),
    );
  const replyMode = channel?.threadReplyMode ?? reply.connectionReplyMode;
  if (replyMode === "every_reply") return false;
  if (replyMode === "mentions_only") return true;
  return hasEarlierMessageFromAnotherPerson(database, reply);
}

async function hasEarlierMessageFromAnotherPerson(
  database: DbOrTransaction,
  reply: SlackThreadReply,
): Promise<boolean> {
  const event = chatDeliveries.normalizedEvent;
  const earlierMessageId = sql`(${event}->'message'->>'providerMessageId')`;
  const earlierSenderId = sql`coalesce(${event}->'principal'->>'externalId', ${event}->'filtering'->>'externalSenderId')`;
  const [earlierMessage] = await database
    .select({ id: chatDeliveries.id })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.endpointId, reply.endpointId),
        sql`starts_with(${chatDeliveries.providerEventId}, ${`${reply.threadId}:`})`,
        sql`${earlierMessageId} collate "C" < ${reply.messageId}`,
        sql`${earlierSenderId} <> ${reply.senderId}`,
      ),
    )
    .limit(1);
  return Boolean(earlierMessage);
}
