import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import { chatCompletionDeliveries, chatTaskHandoffs, issues, userPresence, type Db } from "@paperclipai/db";
import { CHAT_UPDATE_TIMING } from "./chat-update-timing.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

function savedForReturn(db: Pick<Db, "select">, companyId: string, chats: SQL) {
  return and(eq(chatCompletionDeliveries.companyId, companyId), eq(chatCompletionDeliveries.status, "pending"),
    eq(chatCompletionDeliveries.heldFor, "away"), isNull(chatCompletionDeliveries.targetRunId),
    inArray(chatCompletionDeliveries.taskId, db.select({ id: chatTaskHandoffs.taskId }).from(chatTaskHandoffs)
      .innerJoin(issues, eq(issues.id, chatTaskHandoffs.conversationId))
      .where(and(eq(chatTaskHandoffs.companyId, companyId), eq(issues.companyId, companyId), chats))));
}

export async function releaseSavedNews(db: Db, chat: { companyId: string; id: string }, now = new Date()) {
  const saved = savedForReturn(db, chat.companyId, eq(issues.id, chat.id));
  const [waiting] = await db.select({ id: chatCompletionDeliveries.id }).from(chatCompletionDeliveries).where(saved).limit(1);
  if (!waiting) return;
  await db.transaction(async tx => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
    await tx.update(chatCompletionDeliveries).set({ nextAttemptAt: now }).where(saved);
  });
}

export async function recordUserPresence(db: Db, person: { companyId: string; userId: string }, now = new Date()) {
  await db.transaction(async tx => {
    const [previous] = await tx.select({ at: userPresence.lastActiveAt }).from(userPresence)
      .where(and(eq(userPresence.companyId, person.companyId), eq(userPresence.userId, person.userId)));
    const returned = previous !== undefined && now.getTime() - previous.at.getTime() >= CHAT_UPDATE_TIMING.awayMs;
    if (returned) await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
    await tx.insert(userPresence).values({ ...person, lastActiveAt: now })
      .onConflictDoUpdate({ target: [userPresence.companyId, userPresence.userId], set: { lastActiveAt: now } });
    if (!returned) return;
    await tx.update(chatCompletionDeliveries).set({ nextAttemptAt: now })
      .where(savedForReturn(tx, person.companyId, eq(issues.conversationUserId, person.userId)));
  });
}
