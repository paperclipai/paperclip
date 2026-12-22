import { and, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import {
  heartbeatRunEvents,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  nativeRunnerCheckpoints,
  nativeRunResults,
  type Db,
} from "@paperclipai/db";
import { inspectUnclaimedBootstrapState, parseNativeExecutionInput,
  type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { PROCESS_IDENTITY_RECORDED } from "../native-process-start-events.js";
import { nativeSha256 } from "./canonical.js";
import { loadNativeUnclaimedBootstrapCheckpoint, nativeRunnerNeverAuthenticated } from "./native-runner-checkpoint.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";
import { isUnusedNativeSessionBootstrap, nativeSessionProviderEvidence } from "./native-session-resume.js";
import { readNativeSessionResumptionAgent } from "./native-session-resumption-admission.js";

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

export async function admitUnclaimedNativeBootstrapRetry(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
  localStateContents: string;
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
    if (!issue || !coordinator || !run || coordinator.attempt < 1 || coordinator.attempt >= 3
      || !coordinator.leaseExpiresAt || coordinator.leaseExpiresAt.getTime() <= Date.now()
      || run.runtimeMode !== "native" || run.status !== "running" || run.finishedAt !== null
      || !run.runnerInstanceId || !run.nativeSessionId || run.nativeSessionId !== input.execution.session.normalizedSessionId
      || isNativeRunnerOwnershipHeld(run) || run.resultJson?.nativeCancellation != null
      || run.resultJson?.startupCancellation != null
      || !isUnusedNativeSessionBootstrap(run, (await nativeSessionProviderEvidence(tx, [run.id])).has(run.id))) return false;
    if (!await readNativeSessionResumptionAgent(tx as unknown as Db, { issue, run, coordinator })) return false;
    if (!nativeBootstrapExecutionMatches(run.runnerProfileJson?.nativeExecutionInput, input)) return false;
    const identity = { runnerInstanceId: run.runnerInstanceId, environmentLeaseId: binding.executionWorkspaceId,
      runId: binding.runId, normalizedSessionId: run.nativeSessionId, turnId: `turn-${binding.runId}`, itemId: `item-${binding.runId}` };
    const canonical = await loadNativeUnclaimedBootstrapCheckpoint(tx, binding, identity);
    if (!canonical) return false;
    return inspectUnclaimedBootstrapState(input.localStateContents, identity,
      { version: canonical.runnerVersion, digest: canonical.runnerDigest })?.fingerprint === canonical.fingerprint;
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
