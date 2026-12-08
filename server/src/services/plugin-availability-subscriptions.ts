import { and, eq, isNotNull, sql } from "drizzle-orm";
import { pluginAvailabilityNotifications as notices, type Db } from "@paperclipai/db";
import { notifyPluginAvailability } from "./delivery-work-notifications.js";

type SubscriptionDb = Pick<Db, "select" | "insert" | "execute">;

export async function lockSubscription(tx: SubscriptionDb, companyId: string, email: string, pluginName: string) {
  const key = JSON.stringify([companyId, email.toLowerCase(), pluginName.toLowerCase()]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  return and(eq(notices.companyId, companyId), sql`lower(${notices.email}) = ${email.toLowerCase()}`,
    sql`lower(${notices.pluginName}) = ${pluginName.toLowerCase()}`);
}

export async function savePluginAvailabilityNotification(tx: SubscriptionDb, companyId: string, issueId: string, email: string, pluginName: string) {
  const group = await lockSubscription(tx, companyId, email, pluginName);
  const [delivered] = await tx.select({ sentAt: notices.sentAt }).from(notices).where(and(group, isNotNull(notices.sentAt))).limit(1);
  if (!delivered) await notifyPluginAvailability(tx);
  await tx.insert(notices).values({ companyId, issueId, email, pluginName, sentAt: delivered?.sentAt });
}
