import { and, eq } from "drizzle-orm";
import { nativeRunFinalizations, type Db } from "@paperclipai/db";
import { postgresErrorCode } from "./transient-lock-contention.js";

export const COORDINATOR_BUSY_MESSAGE = "Waiting for the previous run to finish recovery. Your message will start automatically.";

export async function lockSourceCoordinator(db: Db, companyId: string, runId: string) {
  try {
    const [coordinator] = await db.transaction(savepoint => savepoint.select().from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, runId),
    )).for("update", { noWait: true }));
    return { busy: false as const, coordinator };
  } catch (error) {
    if (postgresErrorCode(error) === "55P03") return { busy: true as const, coordinator: undefined };
    throw error;
  }
}
