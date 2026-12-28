import { and, eq, inArray, isNull } from "drizzle-orm";
import { chatCompletionDeliveries, chatTaskHandoffs, issues, userPresence, type Db } from "@paperclipai/db";
import { CHAT_UPDATE_TIMING } from "./chat-update-timing.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

export async function recordUserPresence(db: Db, person: { companyId: string; userId: string }, now = new Date()) {
  await db.transaction(async tx => {
    const [previous] = await tx.select({ at: userPresence.lastActiveAt }).from(userPresence)
      .where(and(eq(userPresence.companyId, person.companyId), eq(userPresence.userId, person.userId)));
    const returned = previous !== undefined && now.getTime() - previous.at.getTime() >= CHAT_UPDATE_TIMING.awayMs;
    if (returned) await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
    await tx.insert(userPresence).values({ ...person, lastActiveAt: now })
      .onConflictDoUpdate({ target: [userPresence.companyId, userPresence.userId], set: { lastActiveAt: now } });
    if (!returned) return;
    await tx.update(chatCompletionDeliveries).set({ nextAttemptAt: now }).where(and(
      eq(chatCompletionDeliveries.companyId, person.companyId), eq(chatCompletionDeliveries.status, "pending"),
      eq(chatCompletionDeliveries.heldFor, "away"), isNull(chatCompletionDeliveries.targetRunId),
      inArray(chatCompletionDeliveries.taskId, tx.select({ id: chatTaskHandoffs.taskId }).from(chatTaskHandoffs)
        .innerJoin(issues, eq(issues.id, chatTaskHandoffs.conversationId))
        .where(and(eq(issues.companyId, person.companyId), eq(issues.conversationUserId, person.userId)))),
    ));
  });
}
