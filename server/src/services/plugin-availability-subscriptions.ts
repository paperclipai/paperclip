import { and, eq, sql } from "drizzle-orm";
import { authUsers, pluginAvailabilityNotifications as notices, type Db } from "@paperclipai/db";
import { z } from "zod";
import { isCloudManagedInstance } from "./cloud-instance.js";
import { notifyPluginAvailability } from "./delivery-work-notifications.js";

type SubscriptionDb = Pick<Db, "select" | "insert" | "execute">;
const recipientEmail = z.string().trim().email().max(320);

export async function resolvePluginAvailabilityRecipient(db: Pick<Db, "select">, userId: string | null | undefined) {
  if (!userId) return null;
  const [account] = await db.select({ email: authUsers.email }).from(authUsers)
    .where(and(eq(authUsers.id, userId), eq(authUsers.emailVerified, true))).limit(1);
  // Standalone operators can attest an address for one explicit board identity.
  const operatorEmail = !isCloudManagedInstance() && userId === process.env.PAPERCLIP_NOTIFICATION_VERIFIED_USER_ID
    ? process.env.PAPERCLIP_NOTIFICATION_VERIFIED_EMAIL : undefined;
  const parsed = recipientEmail.safeParse(account?.email ?? operatorEmail);
  return parsed.success ? parsed.data : null;
}

export async function hasPluginAvailabilitySubscription(db: Pick<Db, "select">, companyId: string, issueId: string) {
  const [row] = await db.select({ issueId: notices.issueId }).from(notices)
    .where(and(eq(notices.companyId, companyId), eq(notices.issueId, issueId))).limit(1);
  return Boolean(row);
}

export async function lockSubscription(tx: SubscriptionDb, companyId: string, email: string, pluginName: string) {
  const key = JSON.stringify([companyId, email.toLowerCase(), pluginName.toLowerCase()]);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  return and(eq(notices.companyId, companyId), sql`lower(${notices.email}) = ${email.toLowerCase()}`,
    sql`lower(${notices.pluginName}) = ${pluginName.toLowerCase()}`);
}

export async function savePluginAvailabilityNotification(tx: SubscriptionDb, group: Awaited<ReturnType<typeof lockSubscription>>, companyId: string, issueId: string, email: string, pluginName: string) {
  const [existing] = await tx.select({ deliveryKey: notices.deliveryKey, sentAt: notices.sentAt }).from(notices).where(group).limit(1);
  if (!existing?.sentAt) await notifyPluginAvailability(tx);
  await tx.insert(notices).values({ companyId, issueId, email, pluginName, deliveryKey: existing?.deliveryKey ?? issueId, sentAt: existing?.sentAt });
}
