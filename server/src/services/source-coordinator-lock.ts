import { and, eq, sql } from "drizzle-orm";
import { nativeRunFinalizations, type Db } from "@paperclipai/db";
import { preparedStatement, supportsPreparedStatements } from "./prepared-statements.js";
import { postgresErrorCode } from "./transient-lock-contention.js";

export const COORDINATOR_BUSY_MESSAGE = "Waiting for the previous run to finish recovery. Your message will start automatically.";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

const lockSourceCoordinatorStatement = preparedStatement((tx: Transaction) =>
  tx.select()
    .from(nativeRunFinalizations)
    .where(and(
      eq(nativeRunFinalizations.companyId, sql.placeholder("companyId")),
      eq(nativeRunFinalizations.runId, sql.placeholder("runId")),
    ))
    .for("update", { noWait: true })
    .prepare("source_coordinator_lock_for_update_nowait"),
);

export async function lockSourceCoordinator(db: Db, companyId: string, runId: string) {
  try {
    const [coordinator] = await db.transaction(savepoint =>
      supportsPreparedStatements(savepoint)
        ? lockSourceCoordinatorStatement(savepoint).execute({ companyId, runId })
        : savepoint.select().from(nativeRunFinalizations).where(and(
            eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, runId),
          )).for("update", { noWait: true }),
    );
    return { busy: false as const, coordinator };
  } catch (error) {
    if (postgresErrorCode(error) === "55P03") return { busy: true as const, coordinator: undefined };
    throw error;
  }
}
