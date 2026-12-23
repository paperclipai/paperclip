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
import { inspectUnclaimedBootstrapState, parseNativeExecutionInput,
  type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { PROCESS_IDENTITY_RECORDED } from "../native-process-start-events.js";
import { nativeSha256 } from "./canonical.js";
import { loadNativeUnclaimedBootstrapCheckpoint, nativeRunnerNeverAuthenticated } from "./native-runner-checkpoint.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";
import { isKnownNativeSessionRootEntry } from "./native-session-root-entries.js";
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

export type UnclaimedBootstrapRetryDisposition = "reuse" | "retire";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Returns true only when `metadata` is a plain object with no plugin-task start, dispatch, or retention markers. */
export function isUnclaimedRunnerTaskLeaseMetadata(metadata: unknown): boolean {
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) {
    return false;
  }
  const record = metadata as Record<string, unknown>;
  return (
    record.runnerTaskIdentity == null &&
    record.runnerTaskDispatched !== true &&
    record.runnerTaskSessionRetained !== true &&
    record.runnerTaskStartup == null &&
    record.runnerTaskStartupCleanup == null &&
    record.runnerTaskRetiring !== true
  );
}

/** Resolves the environment lease id recorded in bootstrap identity for remote targets. */
export function expectedBootstrapEnvironmentLeaseId(
  execution: NativeExecutionInput,
  target?: { kind?: string; transport?: string; runnerTask?: unknown; leaseId?: string | null } | null,
): string {
  return target?.kind === "remote" && target.transport === "sandbox" && target.runnerTask && target.leaseId
    ? target.leaseId
    : execution.binding.executionWorkspaceId;
}

/** Pre-session unclaimed bootstrap roots never hold rotated authority epochs or failover backups. */
export function hasOnlyRetirableUnclaimedBootstrapEntries(entries: readonly string[]): boolean {
  return entries.every(
    name => isKnownNativeSessionRootEntry(name) && name !== "authority-epochs" && name !== "failover-backups",
  );
}

export async function admitUnclaimedNativeBootstrapRetry(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
  localStateContents: string;
  localEnvironmentLeaseId: string;
  expectedEnvironmentLeaseId: string;
}): Promise<UnclaimedBootstrapRetryDisposition | false> {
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
    let admitted: NativeExecutionInput;
    try { admitted = parseNativeExecutionInput(run.runnerProfileJson?.nativeExecutionInput); }
    catch { return false; }
    if (admitted.binding.companyId !== binding.companyId
      || admitted.binding.agentId !== binding.agentId
      || admitted.binding.issueId !== binding.issueId
      || admitted.binding.runId !== binding.runId
      || admitted.session.normalizedSessionId !== input.execution.session.normalizedSessionId) return false;
    const localLeaseId = input.localEnvironmentLeaseId;
    if (typeof localLeaseId !== "string" || localLeaseId.length === 0) return false;
    if (UUID_PATTERN.test(localLeaseId)) {
      const [localLease] = await tx.select({
        id: environmentLeases.id,
        issueId: environmentLeases.issueId,
        heartbeatRunId: environmentLeases.heartbeatRunId,
        metadata: environmentLeases.metadata,
      }).from(environmentLeases).where(and(
        eq(environmentLeases.companyId, binding.companyId),
        eq(environmentLeases.id, localLeaseId),
      )).limit(1);
      if (localLease) {
        if (localLease.heartbeatRunId !== binding.runId
          || (localLease.issueId !== null && localLease.issueId !== binding.issueId)
          || !isUnclaimedRunnerTaskLeaseMetadata(localLease.metadata)) {
          return false;
        }
      }
    }
    const identity = { runnerInstanceId: run.runnerInstanceId, environmentLeaseId: localLeaseId,
      runId: binding.runId, normalizedSessionId: run.nativeSessionId, turnId: `turn-${binding.runId}`, itemId: `item-${binding.runId}` };
    const canonical = await loadNativeUnclaimedBootstrapCheckpoint(tx, binding, identity);
    if (!canonical) return false;
    if (inspectUnclaimedBootstrapState(input.localStateContents, identity,
      { version: canonical.runnerVersion, digest: canonical.runnerDigest })?.fingerprint !== canonical.fingerprint) return false;
    return nativeBootstrapExecutionMatches(admitted, input) && localLeaseId === input.expectedEnvironmentLeaseId
      ? "reuse"
      : "retire";
  });
}

/** Evaluates whether an active or previously retired unclaimed bootstrap root can be reused or retired. */
export async function resolveUnclaimedNativeBootstrapMigration(input: NativeBootstrapAdmission & {
  db: Db;
  leaseOwner: string;
  localEnvironmentLeaseId: string;
  target?: { kind?: string; transport?: string; runnerTask?: unknown; leaseId?: string | null } | null;
  rootEntries: readonly string[] | null;
  readLocalState: () => string;
}): Promise<UnclaimedBootstrapRetryDisposition | false> {
  if (!input.rootEntries || !hasOnlyRetirableUnclaimedBootstrapEntries(input.rootEntries)) {
    return false;
  }
  const disposition = await admitUnclaimedNativeBootstrapRetry({
    db: input.db,
    execution: input.execution,
    preparedExecutionAdmission: input.preparedExecutionAdmission,
    leaseOwner: input.leaseOwner,
    localStateContents: input.readLocalState(),
    localEnvironmentLeaseId: input.localEnvironmentLeaseId,
    expectedEnvironmentLeaseId: expectedBootstrapEnvironmentLeaseId(input.execution, input.target),
  });
  return disposition;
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
