import { and, eq, isNull, or, sql } from "drizzle-orm";
import { invites, type Db } from "@paperclipai/db";

type Transaction = Pick<Db, "select" | "update">;

export async function claimInvite(tx: Transaction, inviteId: string, userId: string | null) {
  await tx.select({ id: invites.id }).from(invites).where(eq(invites.id, inviteId)).for("update");
  const [claimed] = await tx.update(invites)
    .set({ acceptedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
    .where(and(
      eq(invites.id, inviteId),
      isNull(invites.acceptedAt),
      isNull(invites.revokedAt),
      sql`${invites.expiresAt} > clock_timestamp()`,
      userId ? or(isNull(invites.registeredUserId), eq(invites.registeredUserId, userId)) : isNull(invites.registeredUserId),
    ))
    .returning();
  return claimed ?? null;
}
