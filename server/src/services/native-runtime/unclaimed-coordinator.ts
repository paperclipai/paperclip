import { and, eq, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { hasNativeExecutionStartEvidence } from "./native-execution-start-evidence.js";

export const UNCLAIMED_PRE_DISPATCH_FAILURE_CODE = "native_pre_dispatch_failure";

type SelectUpdateDb = Pick<Db, "select" | "update">;

/**
 * Canonical proof that a native run never started provider work:
 * - `heartbeat_runs` is native, has no `sessionIdAfter`, and has no own
 *   (non-inherited) `processPid` / `processGroupId` / `processStartedAt`;
 * - `native_run_finalizations` is still unclaimed (`phase = 'observed'`,
 *   `attempt = 0`, null `leaseOwner` / `controllerBootId` / `resultId`), or absent;
 * - no execution start evidence (`hasNativeExecutionStartEvidence`);
 * - no `native_run_results` row exists.
 */
export async function hasProvenNoNativeProviderWork(
  db: Pick<Db, "select">,
  runId: string,
): Promise<boolean> {
  const [row] = await db
    .select({
      companyId: heartbeatRuns.companyId,
      runtimeMode: heartbeatRuns.runtimeMode,
      processPid: heartbeatRuns.processPid,
      processGroupId: heartbeatRuns.processGroupId,
      processStartedAt: heartbeatRuns.processStartedAt,
      sessionIdAfter: heartbeatRuns.sessionIdAfter,
      inheritedProcessIdentityRunId: sql<unknown>`${heartbeatRuns.runnerProfileJson}->>'inheritedProcessIdentityRunId'`,
      coordinator: {
        runId: nativeRunFinalizations.runId,
        phase: nativeRunFinalizations.phase,
        attempt: nativeRunFinalizations.attempt,
        leaseOwner: nativeRunFinalizations.leaseOwner,
        controllerBootId: nativeRunFinalizations.controllerBootId,
        resultId: nativeRunFinalizations.resultId,
      },
    })
    .from(heartbeatRuns)
    .leftJoin(
      nativeRunFinalizations,
      and(
        eq(nativeRunFinalizations.runId, heartbeatRuns.id),
        eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
      ),
    )
    .where(eq(heartbeatRuns.id, runId))
    .limit(1);
  if (!row || row.runtimeMode !== "native") return false;
  const inheritedProcessIdentity = typeof row.inheritedProcessIdentityRunId === "string";
  if (
    (!inheritedProcessIdentity &&
      (row.processPid !== null || row.processGroupId !== null || row.processStartedAt !== null)) ||
    row.sessionIdAfter !== null
  ) {
    return false;
  }
  const coordinator = row.coordinator;
  if (
    coordinator?.runId &&
    (coordinator.phase !== "observed" ||
      coordinator.attempt !== 0 ||
      coordinator.leaseOwner !== null ||
      coordinator.controllerBootId !== null ||
      coordinator.resultId !== null)
  ) {
    return false;
  }
  if (await hasNativeExecutionStartEvidence(db, { companyId: row.companyId, id: runId })) {
    return false;
  }
  const [result] = await db
    .select({ id: nativeRunResults.id })
    .from(nativeRunResults)
    .where(and(eq(nativeRunResults.companyId, row.companyId), eq(nativeRunResults.runId, runId)))
    .limit(1);
  return !result;
}

/**
 * Closes an unclaimed `native_run_finalizations` coordinator (`phase = 'observed'`,
 * `attempt = 0`, null owner/boot/result) as `terminal_failure` and clears any
 * shutdown-stamped `recoveryState` / deadlines so a queued successor is not held
 * in `previous_run_settling`. Returns true iff the row was updated.
 */
export async function settleUnclaimedNativeCoordinatorRow(
  db: SelectUpdateDb,
  input: {
    companyId: string;
    runId: string;
    failureCode?: string;
    now?: Date;
  },
): Promise<boolean> {
  const updated = await db
    .update(nativeRunFinalizations)
    .set({
      phase: "terminal_failure",
      failureCode: input.failureCode ?? UNCLAIMED_PRE_DISPATCH_FAILURE_CODE,
      recoveryState: null,
      nextAttemptAt: null,
      controlDeadlineAt: null,
      updatedAt: input.now ?? new Date(),
    })
    .where(
      and(
        eq(nativeRunFinalizations.companyId, input.companyId),
        eq(nativeRunFinalizations.runId, input.runId),
        eq(nativeRunFinalizations.phase, "observed"),
        eq(nativeRunFinalizations.attempt, 0),
        isNull(nativeRunFinalizations.leaseOwner),
        isNull(nativeRunFinalizations.controllerBootId),
        isNull(nativeRunFinalizations.resultId),
      ),
    )
    .returning({ runId: nativeRunFinalizations.runId });
  return updated.length === 1;
}
