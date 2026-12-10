import { and, eq, isNull, sql } from "drizzle-orm";
import { heartbeatRuns, issues, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { inspectDurablePrpCheckpointHeader, inspectUnclaimedBootstrapState, parseNativeExecutionInput,
  type NativeExecutionInput } from "../../vendor/paperclip-runner/index.js";
import { nativeSha256 } from "./canonical.js";
import {
  loadNativeRunnerCheckpointHeader,
  loadNativeUnclaimedBootstrapCheckpoint,
  nativeRunnerCheckpointRemoteBootstrapProof,
} from "./native-runner-checkpoint.js";
import { isConfirmedStoppedUnavailablePluginCheckpoint } from "../environment-task-runtime.js";
import { isNativeRunnerOwnershipHeld } from "./native-runner-ownership.js";
import { isUnusedNativeSessionBootstrap, nativeSessionProviderEvidence } from "./native-session-resume.js";
import { readNativeSessionResumptionAgent } from "./native-session-resumption-admission.js";

type BootstrapRetryTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

async function verifyUnusedNativeBootstrapRetryClaim(
  tx: BootstrapRetryTransaction,
  input: {
    execution: NativeExecutionInput;
    leaseOwner: string;
    preparedExecutionAdmission?: { admissionSha256: string; preparedSha256: string };
  },
) {
  const { binding } = input.execution;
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
    || !isUnusedNativeSessionBootstrap(run, (await nativeSessionProviderEvidence(tx, [run.id])).has(run.id))) return null;
  if (!await readNativeSessionResumptionAgent(tx as unknown as Db, { issue, run, coordinator })) return null;
  let admitted: NativeExecutionInput;
  try { admitted = parseNativeExecutionInput(run.runnerProfileJson?.nativeExecutionInput); }
  catch { return null; }
  const executionSha256 = nativeSha256(input.execution);
  if (nativeSha256(admitted) !== (input.preparedExecutionAdmission?.admissionSha256 ?? executionSha256)
    || input.preparedExecutionAdmission && executionSha256 !== input.preparedExecutionAdmission.preparedSha256) return null;
  return { run, runnerInstanceId: run.runnerInstanceId, normalizedSessionId: run.nativeSessionId };
}

export async function admitUnclaimedNativeBootstrapRetry(input: {
  db: Db;
  execution: NativeExecutionInput;
  leaseOwner: string;
  localStateContents: string;
  environmentLeaseId?: string;
  preparedExecutionAdmission?: { admissionSha256: string; preparedSha256: string };
}): Promise<boolean> {
  const { binding } = input.execution;
  const environmentLeaseId = input.environmentLeaseId ?? binding.executionWorkspaceId;
  if (!environmentLeaseId) return false;
  return input.db.transaction(async tx => {
    const verified = await verifyUnusedNativeBootstrapRetryClaim(tx, input);
    if (!verified) return false;
    const identity = {
      runnerInstanceId: verified.runnerInstanceId,
      environmentLeaseId,
      runId: binding.runId,
      normalizedSessionId: verified.normalizedSessionId,
      turnId: `turn-${binding.runId}`,
      itemId: `item-${binding.runId}`,
    };
    const canonical = await loadNativeUnclaimedBootstrapCheckpoint(tx, binding, identity);
    if (!canonical) return false;
    return inspectUnclaimedBootstrapState(input.localStateContents, identity,
      { version: canonical.runnerVersion, digest: canonical.runnerDigest })?.fingerprint === canonical.fingerprint;
  });
}

/**
 * Admits a same-run retry after a plugin task runner exited before opening a
 * provider session and the plugin explicitly attested that the prior task
 * stopped with no retained session state. Both the database claim and the
 * encrypted controller checkpoint must independently prove incomplete
 * bootstrap with no provider session or events.
 */
export async function admitIncompletePluginBootstrapRetry(input: {
  db: Db;
  execution: NativeExecutionInput;
  leaseOwner: string;
  runnerInstanceId: string;
  environmentLeaseId: string;
  preparedExecutionAdmission?: { admissionSha256: string; preparedSha256: string };
}): Promise<boolean> {
  if (!input.environmentLeaseId) return false;
  const { binding } = input.execution;
  return input.db.transaction(async tx => {
    const verified = await verifyUnusedNativeBootstrapRetryClaim(tx, input);
    if (!verified || verified.runnerInstanceId !== input.runnerInstanceId) return false;
    const header = await loadNativeRunnerCheckpointHeader(tx, binding).catch(() => null);
    const headerIdentity = header ? inspectDurablePrpCheckpointHeader(header) : null;
    if (!headerIdentity
      || headerIdentity.runnerInstanceId !== verified.runnerInstanceId
      || headerIdentity.environmentLeaseId !== input.environmentLeaseId
      || headerIdentity.runId !== binding.runId
      || headerIdentity.normalizedSessionId !== verified.normalizedSessionId) return false;
    const proof = await nativeRunnerCheckpointRemoteBootstrapProof(tx, binding, {
      runnerInstanceId: verified.runnerInstanceId,
      normalizedSessionId: verified.normalizedSessionId,
    });
    return proof === "bootstrap_incomplete";
  });
}

/**
 * Decides whether a failed plugin `read_state` call during same-run migration
 * can safely retire a confirmed-stopped pre-session bootstrap root or must
 * fail closed and rethrow the original error.
 */
export async function recoverConfirmedStoppedPluginBootstrap(input: {
  db: Db;
  execution: NativeExecutionInput;
  error: unknown;
  retainedWarmOwnerRunId?: string;
  bootstrapRetryLeaseOwner?: string;
  authorityAbsent: boolean;
  incompleteBootstrap: boolean;
  runnerInstanceId: string;
  environmentLeaseId: string;
  preparedExecutionAdmission?: { admissionSha256: string; preparedSha256: string };
  retireRoot: () => void;
}): Promise<"retired" | "rethrow"> {
  if (input.retainedWarmOwnerRunId || !input.bootstrapRetryLeaseOwner
    || !isConfirmedStoppedUnavailablePluginCheckpoint(input.error)
    || !input.authorityAbsent || !input.incompleteBootstrap) {
    return "rethrow";
  }
  const admitted = await admitIncompletePluginBootstrapRetry({
    db: input.db,
    execution: input.execution,
    leaseOwner: input.bootstrapRetryLeaseOwner,
    runnerInstanceId: input.runnerInstanceId,
    environmentLeaseId: input.environmentLeaseId,
    preparedExecutionAdmission: input.preparedExecutionAdmission,
  });
  if (!admitted) return "rethrow";
  input.retireRoot();
  return "retired";
}
