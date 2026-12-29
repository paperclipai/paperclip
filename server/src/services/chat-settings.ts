import { eq } from "drizzle-orm";
import { chatUpdatePreferences, type Db } from "@paperclipai/db";
import { DEFAULT_CHAT_UPDATE_LEVEL, type ChatSettings, type UpdateChatSettings } from "@paperclipai/shared";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";

type Conversation = { id: string; companyId: string };

export async function readChatSettings(db: Pick<Db, "select">, conversation: Conversation): Promise<ChatSettings> {
  const [row] = await db.select().from(chatUpdatePreferences).where(eq(chatUpdatePreferences.conversationId, conversation.id));
  return { updateLevel: row?.level ?? DEFAULT_CHAT_UPDATE_LEVEL, updateNote: row?.note ?? null,
    updatedByType: row?.updatedByType ?? null, updatedAt: row?.updatedAt.toISOString() ?? null };
}

export async function saveChatSettings(db: Db, conversation: Conversation, update: UpdateChatSettings, updatedByType: "user" | "agent") {
  const values = { level: update.updateLevel, updatedByType, updatedAt: new Date(),
    ...(update.updateNote === undefined ? {} : { note: update.updateNote || null }) };
  await db.transaction(async tx => {
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.chatCompletion);
    await tx.insert(chatUpdatePreferences).values({ conversationId: conversation.id, companyId: conversation.companyId, ...values })
      .onConflictDoUpdate({ target: chatUpdatePreferences.conversationId, set: values });
  });
  return readChatSettings(db, conversation);
}
