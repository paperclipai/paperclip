import { and, eq, sql } from "drizzle-orm";
import { chatDeliveries } from "@paperclipai/db";

import type { DbOrTransaction } from "../runtime-types.js";

export async function slackThreadHasEarlierMessageFromAnotherPerson(
  database: DbOrTransaction,
  input: {
    endpointId: string;
    threadId: string;
    messageId: string;
    senderId: string;
  },
): Promise<boolean> {
  const event = chatDeliveries.normalizedEvent;
  const earlierMessageId = sql`(${event}->'message'->>'providerMessageId')`;
  const earlierSenderId = sql`coalesce(${event}->'principal'->>'externalId', ${event}->'filtering'->>'externalSenderId')`;
  const [earlierMessage] = await database
    .select({ id: chatDeliveries.id })
    .from(chatDeliveries)
    .where(
      and(
        eq(chatDeliveries.endpointId, input.endpointId),
        sql`starts_with(${chatDeliveries.providerEventId}, ${`${input.threadId}:`})`,
        sql`${earlierMessageId} collate "C" < ${input.messageId}`,
        sql`${earlierSenderId} <> ${input.senderId}`,
      ),
    )
    .limit(1);
  return Boolean(earlierMessage);
}
