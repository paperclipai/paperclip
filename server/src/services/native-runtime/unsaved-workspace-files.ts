import { and, desc, eq, ne, or, sql } from "drizzle-orm";
import { environmentLeases, environments, heartbeatRuns, issueRecoveryActions, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";
import { sandboxSourceCondition } from "../legacy-workspace-restore-recovery.js";
import { preparedRemoteWorkspaceSource } from "../remote-workspace-lifecycle.js";
import { readRunCancellation } from "../run-cancellation.js";
import { RETRY_WAITS_FOR_FILES_KEY, hasRequiredWorkspaceRecovery } from "../workspace-restore-recovery-state.js";
import { preserveNativeFailedWorkspace, workspaceRecoveryReference } from "./native-failed-workspace-recovery.js";
import { NativeWorkspaceFinalizationBusyError } from "./native-workspace-finalization-ownership.js";
import { nativeWorkspaceExportPendingForLease } from "./native-workspace-finalization-state.js";

type Run = Pick<typeof heartbeatRuns.$inferSelect, "id" | "companyId" | "nativeIssueId" | "issueId" | "contextSnapshot"
  | "runnerProfileJson" | "runtimeMode" | "status" | "errorCode" | "resultJson">;

const REUSABLE_POLICIES = ["reuse_by_environment", "reuse_by_execution_workspace"];
export const UNSAVED_FILES_KEY = "unsavedWorkspaceFiles";
export const UNSAVED_FILES_RECHECK_MS = 60_000;
export const UNSAVED_FILES_WAIT_MS = 10 * 60_000;
export const UNSAVED_FILES_LATE_RECHECK_MS = 10 * 60_000;
export const SAVING_FILES_NEXT_ACTION = "Saving the latest files before continuing.";
export const FILES_NOT_SAVED_NEXT_ACTION = "The latest files could not be saved yet, so this task has not continued. "
  + "The files were kept, and Paperclip tries again automatically. Press Retry to try again now.";

export type UnsavedFilesOutcome =
  | { kind: "none" }
  | { kind: "recorded"; recoveryActionId: string }
  | { kind: "waiting" | "overdue"; recoveryActionId: string; retryAt: Date };

const fingerprintOf = (run: Pick<Run, "id">) => `native-workspace:${run.id}`;

async function findHold(db: Db, run: Run, issueId: string) {
  const [hold] = await db.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
    eq(issueRecoveryActions.fingerprint, fingerprintOf(run)),
  )).orderBy(desc(issueRecoveryActions.createdAt)).limit(1).for("update");
  return hold;
}

async function hasUnsavedFiles(db: Db, run: Run) {
  const ended = ["failed", "interrupted", "timed_out"].includes(run.status)
    || run.status === "cancelled" && readRunCancellation(run.resultJson)?.initiator.type === "system";
  if (run.runtimeMode !== "native" || !ended || hasRequiredWorkspaceRecovery(run.resultJson)) return false;
  const reference = workspaceRecoveryReference(run.runnerProfileJson);
  if (reference?.state !== "prepared") return false;
  const [source] = await db.select({ lease: environmentLeases }).from(environmentLeases)
    .leftJoin(environments, eq(environments.id, environmentLeases.environmentId)).where(and(
      eq(environmentLeases.companyId, run.companyId), eq(environmentLeases.id, reference.leaseId),
      eq(environmentLeases.heartbeatRunId, run.id), sandboxSourceCondition())).limit(1);
  const lease = source?.lease;
  if (!lease || lease.status !== "active" && REUSABLE_POLICIES.includes(lease.leasePolicy)
    && !await preparedRemoteWorkspaceSource(db, lease)) return false;
  return nativeWorkspaceExportPendingForLease(db, lease, { destructive: false });
}

async function recordedHold(db: Db, run: Run, issueId: string, now: Date): Promise<UnsavedFilesOutcome | null> {
  const hold = await findHold(db, run, issueId);
  if (!hold) return null;
  if (hold.evidence[UNSAVED_FILES_KEY]) {
    const at = now.getTime();
    const check = { kind: "exact_recovery_pending", reason: "saved_work_recovery_running", checks: 1, checkedAt: at,
      firstPendingAt: at, nextCheckAt: at + UNSAVED_FILES_RECHECK_MS };
    await db.update(issueRecoveryActions).set({ evidence: sql`${issueRecoveryActions.evidence} - ${UNSAVED_FILES_KEY}::text
      || ${JSON.stringify({ freshContinuationCheck: check, [RETRY_WAITS_FOR_FILES_KEY]: true })}::jsonb` }).where(and(
      eq(issueRecoveryActions.companyId, run.companyId), eq(issueRecoveryActions.sourceIssueId, issueId),
      or(sql`${issueRecoveryActions.evidence}->>'runId' = ${run.id}`, sql`${issueRecoveryActions.evidence}->>'sourceRunId' = ${run.id}`)));
  }
  return { kind: "recorded", recoveryActionId: hold.id };
}

export async function recordUnsavedWorkspaceFiles(tx: Db, run: Run, issueId: string, now: Date): Promise<UnsavedFilesOutcome> {
  if (hasRequiredWorkspaceRecovery(run.resultJson)) {
    const waited = (await findHold(tx, run, issueId))?.evidence[UNSAVED_FILES_KEY];
    return waited ? await recordedHold(tx, run, issueId, now) ?? { kind: "none" } : { kind: "none" };
  }
  if (!await hasUnsavedFiles(tx, run)) return { kind: "none" };
  try {
    const recorded = await preserveNativeFailedWorkspace(tx, run, { allowPreterminal: true });
    if (recorded && hasRequiredWorkspaceRecovery(recorded.resultJson)) {
      const hold = await recordedHold(tx, run, issueId, now);
      if (hold) return hold;
    } else if (!await hasUnsavedFiles(tx, run)) return { kind: "none" };
  } catch (error) {
    if (!(error instanceof NativeWorkspaceFinalizationBusyError)) logger.warn({ err: error, companyId: run.companyId, issueId, runId: run.id }, "The latest files of a failed run could not be recorded");
  }
  const hold = await findHold(tx, run, issueId);
  const since = (hold?.evidence[UNSAVED_FILES_KEY] as { since?: unknown } | undefined)?.since;
  const startedAt = typeof since === "number" ? since : now.getTime();
  const overdue = now.getTime() - startedAt >= UNSAVED_FILES_WAIT_MS;
  const evidence = { ...hold?.evidence, runId: run.id, originalFailureCode: run.errorCode,
    [UNSAVED_FILES_KEY]: { since: startedAt, overdue }, continuationDelivery: "invalidated",
    automaticRecovery: { policy: "preserve_without_replay_v1", runId: run.id, replay: "blocked",
      actionOutcome: "unknown", recordedAt: now.toISOString() } };
  const values = { status: "resolved", outcome: "blocked", ownerType: "system", evidence, resolvedAt: now, updatedAt: now,
    nextAction: overdue ? FILES_NOT_SAVED_NEXT_ACTION : SAVING_FILES_NEXT_ACTION } as const;
  const [kept] = hold
    ? await tx.update(issueRecoveryActions).set(values).where(eq(issueRecoveryActions.id, hold.id)).returning({ id: issueRecoveryActions.id })
    : await tx.insert(issueRecoveryActions).values({ ...values, companyId: run.companyId, sourceIssueId: issueId,
      kind: "active_run_watchdog", cause: "native_continuation_requires_reconciliation", fingerprint: fingerprintOf(run), attemptCount: 1,
    }).returning({ id: issueRecoveryActions.id });
  return { kind: overdue ? "overdue" : "waiting", recoveryActionId: kept!.id,
    retryAt: new Date(now.getTime() + (overdue ? UNSAVED_FILES_LATE_RECHECK_MS : UNSAVED_FILES_RECHECK_MS)) };
}

export async function recordUnsavedFilesBeforeStart(tx: Db, input: { companyId: string; issueId: string; startingRunId?: string }, now = new Date()): Promise<UnsavedFilesOutcome> {
  const [latest] = await tx.select({ id: heartbeatRuns.id, companyId: heartbeatRuns.companyId, nativeIssueId: heartbeatRuns.nativeIssueId,
    issueId: heartbeatRuns.issueId, contextSnapshot: heartbeatRuns.contextSnapshot, runnerProfileJson: heartbeatRuns.runnerProfileJson,
    runtimeMode: heartbeatRuns.runtimeMode, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
    resultJson: heartbeatRuns.resultJson }).from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId),
    or(eq(heartbeatRuns.nativeIssueId, input.issueId), eq(heartbeatRuns.issueId, input.issueId)),
    input.startingRunId ? ne(heartbeatRuns.id, input.startingRunId) : undefined,
    sql`not (${heartbeatRuns.status} = 'cancelled' and ${heartbeatRuns.startedAt} is null)`))
    .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);
  return latest ? recordUnsavedWorkspaceFiles(tx, latest, input.issueId, now) : { kind: "none" };
}
