import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  environmentLeases,
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  nativeRunResults,
  type Db,
} from "@paperclipai/db";
import {
  hasRecoveredCleanupStopReceipt,
  hasRemoteTerminationReceipt,
  hasStoppedEphemeralPluginTaskCleanupReceipt,
} from "../remote-execution-termination.js";
import { inspectUnclaimedBootstrapState, parseNativeExecutionInput,
  type DurableRecoveryIdentity, type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { PROCESS_IDENTITY_RECORDED } from "../native-process-start-events.js";
import { nativeSha256 } from "./canonical.js";
import { runnerdStateHasNoProviderTurn, runnerdStateIsUnconnectedAuthority } from "./native-bootstrap-proof.js";
import { NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT } from "./native-restart-recovery.js";
import { loadNativeUnclaimedBootstrapCheckpoint, nativeRunnerCheckpointRemoteBootstrapEvidence, nativeRunnerNeverAuthenticated } from "./native-runner-checkpoint.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";
import { isUnusedNativeSessionBootstrap, nativeSessionProviderEvidence } from "./native-session-resume.js";
import { readNativeSessionResumptionAgent } from "./native-session-resumption-admission.js";
import { SAME_RUN_RESUME_DISPOSITION } from "./same-run-resume-disposition.js";

export type NativeBootstrapAdmission = {
  execution: NativeExecutionInput;
  preparedExecutionAdmission?: { admissionSha256: string; preparedSha256: string };
};

export function nativeBootstrapExecutionMatches(stored: unknown, input: NativeBootstrapAdmission): boolean {
  let admitted: NativeExecutionInput;
  try { admitted = parseNativeExecutionInput(stored); }
  catch { return false; }
  const executionSha256 = nativeSha256(input.execution);
  const prepared = input.preparedExecutionAdmission;
  return nativeSha256(admitted) === (prepared?.admissionSha256 ?? executionSha256)
    && (!prepared || executionSha256 === prepared.preparedSha256);
}

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function sameRunBootstrapRetryClaimHolds(coordinator: typeof nativeRunFinalizations.$inferSelect): boolean {
  const latestClaim = Array.isArray(coordinator.recoveryHistory)
    ? recordValue(coordinator.recoveryHistory.at(-1))
    : {};
  if (latestClaim.disposition !== SAME_RUN_RESUME_DISPOSITION) return false;
  const evidence = recordValue(latestClaim.evidence);
  return evidence.recoveryMode === "bootstrap_retry"
    && evidence.recoverable === true
    && evidence.providerSessionEstablished === false
    && evidence.checkpointExists === false
    && !evidence.successorRunId
    && !evidence.replacementDenied
    && !evidence.waitingForOwner;
}

async function loadVerifiedBootstrapRetryRow(
  tx: Db,
  input: NativeBootstrapAdmission & { leaseOwner: string; requireSameRunClaim?: boolean; lockRows?: boolean },
): Promise<{
  coordinator: typeof nativeRunFinalizations.$inferSelect;
  run: typeof heartbeatRuns.$inferSelect;
} | null> {
  const { binding } = input.execution;
  const issueQuery = tx.select().from(issues).where(and(
    eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId)));
  const [issue] = await (input.lockRows ? issueQuery.for("update") : issueQuery);
  const coordQuery = tx.select().from(nativeRunFinalizations).where(and(
    eq(nativeRunFinalizations.runId, binding.runId), eq(nativeRunFinalizations.companyId, binding.companyId),
    eq(nativeRunFinalizations.issueId, binding.issueId), eq(nativeRunFinalizations.leaseOwner, input.leaseOwner),
    eq(nativeRunFinalizations.phase, "observed"), isNull(nativeRunFinalizations.resultId)));
  const [coordinator] = await (input.lockRows ? coordQuery.for("update") : coordQuery);
  const runQuery = tx.select().from(heartbeatRuns).where(and(
    eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
    eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.nativeIssueId, binding.issueId)));
  const [run] = await (input.lockRows ? runQuery.for("update") : runQuery);
  if (!issue || !coordinator || !run || coordinator.attempt < 1 || coordinator.attempt >= NATIVE_PROVIDER_RECOVERY_ATTEMPT_LIMIT
    || !coordinator.leaseExpiresAt || coordinator.leaseExpiresAt.getTime() <= Date.now()
    || run.runtimeMode !== "native" || run.status !== "running" || run.finishedAt !== null
    || !run.runnerInstanceId || !run.nativeSessionId || run.nativeSessionId !== input.execution.session.normalizedSessionId
    || isNativeRunnerOwnershipHeld(run) || run.resultJson?.nativeCancellation != null
    || run.resultJson?.startupCancellation != null
    || !isUnusedNativeSessionBootstrap(run, (await nativeSessionProviderEvidence(tx, [run.id])).has(run.id))) return null;
  if (input.requireSameRunClaim && !sameRunBootstrapRetryClaimHolds(coordinator)) return null;
  if (!await readNativeSessionResumptionAgent(tx, { issue, run, coordinator })) return null;
  if (!nativeBootstrapExecutionMatches(run.runnerProfileJson?.nativeExecutionInput, input)) return null;
  return { coordinator, run };
}

export async function admitUnclaimedNativeBootstrapRetry(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
  localStateContents: string;
}): Promise<boolean> {
  const { binding } = input.execution;
  return input.db.transaction(async tx => {
    await tx.execute(sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`);
    const verified = await loadVerifiedBootstrapRetryRow(tx as unknown as Db, {
      ...input,
      lockRows: true,
    });
    if (!verified) return false;
    const { run } = verified;
    const identity = { runnerInstanceId: run.runnerInstanceId!, environmentLeaseId: binding.executionWorkspaceId,
      runId: binding.runId, normalizedSessionId: run.nativeSessionId!, turnId: `turn-${binding.runId}`, itemId: `item-${binding.runId}` };
    const canonical = await loadNativeUnclaimedBootstrapCheckpoint(tx, binding, identity);
    if (!canonical) return false;
    return inspectUnclaimedBootstrapState(input.localStateContents, identity,
      { version: canonical.runnerVersion, digest: canonical.runnerDigest })?.fingerprint === canonical.fingerprint;
  });
}

export function pluginBootstrapLeaseEndedSafely(
  lease: typeof environmentLeases.$inferSelect,
): boolean {
  if (lease.metadata?.runnerTaskSessionRetained === true) return false;
  if (lease.status === "active" || lease.releasedAt == null || lease.cleanupStatus === "failed") {
    return false;
  }
  const neverDispatched =
    lease.metadata?.runnerTaskDispatched !== true && !lease.metadata?.runnerTaskIdentity;
  if (neverDispatched) return true;
  return (
    hasRemoteTerminationReceipt(lease) ||
    hasStoppedEphemeralPluginTaskCleanupReceipt(lease) ||
    hasRecoveredCleanupStopReceipt(lease) ||
    lease.metadata?.runnerTaskExecutionStopped === true
  );
}

export async function admitPreProviderRemoteBootstrapRetry(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
  localStateContents: string;
  expectedEnvironmentLeaseId?: string | null;
  pluginTaskLeaseId?: string | null;
}): Promise<{ kind: "unauthenticated" | "pre_turn"; runnerInstanceId: string } | null> {
  if (Buffer.byteLength(input.localStateContents, "utf8") > 8 * 1024 * 1024) return null;
  let parsedState: unknown;
  try {
    parsedState = JSON.parse(input.localStateContents);
  } catch {
    return null;
  }
  const localState = recordValue(parsedState);
  const localIdentity = recordValue(localState.identity);
  const { binding } = input.execution;
  const pluginTaskLeaseId = typeof input.pluginTaskLeaseId === "string" && input.pluginTaskLeaseId.trim().length > 0
    ? input.pluginTaskLeaseId
    : null;
  const localLeaseId = typeof localIdentity.environmentLeaseId === "string" && localIdentity.environmentLeaseId.trim().length > 0
    ? localIdentity.environmentLeaseId
    : null;
  const environmentLeaseId = pluginTaskLeaseId ? localLeaseId : (input.expectedEnvironmentLeaseId ?? binding.executionWorkspaceId);
  if (typeof environmentLeaseId !== "string" || environmentLeaseId.trim().length === 0) return null;
  return input.db.transaction(async tx => {
    await tx.execute(sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`);
    const verified = await loadVerifiedBootstrapRetryRow(tx as unknown as Db, {
      ...input,
      requireSameRunClaim: true,
      lockRows: true,
    });
    if (!verified) return null;
    const { run } = verified;
    let unsubmittedPluginLeaseProof = false;
    if (pluginTaskLeaseId) {
      const runLeases = await tx.select().from(environmentLeases).where(and(
        eq(environmentLeases.companyId, binding.companyId),
        eq(environmentLeases.heartbeatRunId, binding.runId),
      ));
      const priorLease = runLeases.find(lease => lease.id === environmentLeaseId);
      if (!priorLease || priorLease.metadata?.runnerTaskLease !== true) return null;
      if (!pluginBootstrapLeaseEndedSafely(priorLease)) return null;
      const otherPriorLeases = runLeases.filter(lease => lease.id !== pluginTaskLeaseId);
      if (!otherPriorLeases.every(pluginBootstrapLeaseEndedSafely)) return null;
      unsubmittedPluginLeaseProof =
        priorLease.id !== pluginTaskLeaseId &&
        priorLease.metadata?.runnerTaskDispatched !== true &&
        !priorLease.metadata?.runnerTaskIdentity;
    }
    const identity: DurableRecoveryIdentity = {
      runnerInstanceId: run.runnerInstanceId!,
      environmentLeaseId,
      runId: binding.runId,
      normalizedSessionId: run.nativeSessionId!,
      turnId: `turn-${binding.runId}`,
      itemId: `item-${binding.runId}`,
    };
    if (!(Object.keys(identity) as Array<keyof DurableRecoveryIdentity>).every(
      key => localIdentity[key] === identity[key],
    )) {
      return null;
    }
    if (runnerdStateIsUnconnectedAuthority(localState, identity)) {
      if (await nativeRunnerNeverAuthenticated(tx, binding, identity)) {
        return { kind: "unauthenticated", runnerInstanceId: run.runnerInstanceId! };
      }
      if (unsubmittedPluginLeaseProof) {
        const [existingCheckpoint] = await tx.select({ part: nativeRunnerCheckpoints.part }).from(nativeRunnerCheckpoints).where(and(
          eq(nativeRunnerCheckpoints.companyId, binding.companyId),
          eq(nativeRunnerCheckpoints.issueId, binding.issueId),
          eq(nativeRunnerCheckpoints.runId, binding.runId),
        )).limit(1);
        if (!existingCheckpoint) {
          return { kind: "unauthenticated", runnerInstanceId: run.runnerInstanceId! };
        }
      }
    }
    if (runnerdStateHasNoProviderTurn(localState)) {
      const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(tx, binding, run.nativeSessionId!);
      if (evidence && evidence.runnerInstanceId === run.runnerInstanceId) {
        return { kind: "pre_turn", runnerInstanceId: run.runnerInstanceId! };
      }
    }
    return null;
  });
}

export async function hasScheduledRemoteBootstrapRetryProofInDb(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
}): Promise<boolean> {
  const { binding } = input.execution;
  return input.db.transaction(async tx => {
    await tx.execute(sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`);
    const verified = await loadVerifiedBootstrapRetryRow(tx as unknown as Db, {
      ...input,
      requireSameRunClaim: true,
      lockRows: true,
    });
    if (!verified) return false;
    const checkpointRows = await tx.select({ part: nativeRunnerCheckpoints.part }).from(nativeRunnerCheckpoints).where(and(
      eq(nativeRunnerCheckpoints.companyId, binding.companyId),
      eq(nativeRunnerCheckpoints.issueId, binding.issueId),
      eq(nativeRunnerCheckpoints.runId, binding.runId),
    )).limit(1);
    if (checkpointRows.length > 0) {
      const { run } = verified;
      const evidence = await nativeRunnerCheckpointRemoteBootstrapEvidence(tx as unknown as Db, binding, run.nativeSessionId!);
      if (!evidence || evidence.runnerInstanceId !== run.runnerInstanceId) return false;
    }
    return true;
  });
}

/**
 * Prove in Postgres (using the coordinator lock order issues ->
 * nativeRunFinalizations -> heartbeatRuns) that a continuation run whose
 * control-plane state rotated to its own identity before any runner connected
 * holds no runner launch, provider activity, or checkpoint ownership.
 */
export async function admitUnconnectedContinuationRetry(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
  runnerInstanceId: string;
}): Promise<boolean> {
  const { binding } = input.execution;
  return input.db.transaction(async tx => {
    await tx.execute(sql`select set_config('statement_timeout', '15000', true), set_config('lock_timeout', '1000', true)`);
    const [issue] = await tx.select().from(issues).where(and(
      eq(issues.id, binding.issueId), eq(issues.companyId, binding.companyId))).for("update");
    const [coordinator] = await tx.select().from(nativeRunFinalizations).where(and(
      eq(nativeRunFinalizations.runId, binding.runId), eq(nativeRunFinalizations.companyId, binding.companyId),
      eq(nativeRunFinalizations.issueId, binding.issueId), eq(nativeRunFinalizations.leaseOwner, input.leaseOwner),
      eq(nativeRunFinalizations.phase, "observed"), isNull(nativeRunFinalizations.resultId))).for("update");
    const [run] = await tx.select().from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, binding.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.nativeIssueId, binding.issueId))).for("update");
    if (!issue || !coordinator || !run || coordinator.attempt < 1
      || !coordinator.leaseExpiresAt || coordinator.leaseExpiresAt.getTime() <= Date.now()
      || run.runtimeMode !== "native" || run.status !== "running" || run.finishedAt !== null
      || !run.runnerInstanceId || run.runnerInstanceId !== input.runnerInstanceId
      || !run.nativeSessionId || run.nativeSessionId !== input.execution.session.normalizedSessionId
      || isNativeRunnerOwnershipHeld(run)
      || run.resultJson?.nativeCancellation != null || run.resultJson?.startupCancellation != null
      || run.runnerProfileJson?.sessionCheckpoint == null) return false;
    if (!await readNativeSessionResumptionAgent(tx as unknown as Db, { issue, run, coordinator })) return false;
    if (!nativeBootstrapExecutionMatches(run.runnerProfileJson?.nativeExecutionInput, input)) return false;
    const [recordedResult] = await tx.select({ id: nativeRunResults.id }).from(nativeRunResults).where(and(
      eq(nativeRunResults.companyId, binding.companyId), eq(nativeRunResults.issueId, binding.issueId),
      eq(nativeRunResults.runId, binding.runId))).limit(1);
    if (recordedResult) return false;
    if ((await nativeSessionProviderEvidence(tx, [run.id])).has(run.id)) return false;
    const [runnerEvent] = await tx.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
      eq(heartbeatRunEvents.companyId, binding.companyId), eq(heartbeatRunEvents.runId, binding.runId),
      or(isNotNull(heartbeatRunEvents.sourceEventId),
        inArray(heartbeatRunEvents.eventType, ["adapter.invoke", PROCESS_IDENTITY_RECORDED, "tool.execution.started"]))))
      .limit(1);
    if (runnerEvent) return false;
    const [ownCheckpointRow] = await tx.select({ part: nativeRunnerCheckpoints.part }).from(nativeRunnerCheckpoints).where(and(
      eq(nativeRunnerCheckpoints.companyId, binding.companyId), eq(nativeRunnerCheckpoints.issueId, binding.issueId),
      eq(nativeRunnerCheckpoints.runId, binding.runId))).limit(1);
    if (ownCheckpointRow) {
      return nativeRunnerNeverAuthenticated(tx, binding, {
        runId: binding.runId,
        normalizedSessionId: run.nativeSessionId,
        runnerInstanceId: run.runnerInstanceId,
      }, { allowContinuationRotation: true });
    }
    return true;
  });
}
