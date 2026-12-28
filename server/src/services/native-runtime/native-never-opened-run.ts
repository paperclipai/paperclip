import { and, eq, inArray, isNotNull, or } from "drizzle-orm";
import { environmentLeases, heartbeatRunEvents, heartbeatRuns, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { PROCESS_IDENTITY_RECORDED } from "../native-process-start-events.js";
import { hasNativeRunnerCheckpoint, nativeRunnerCheckpointNeverOpened, nativeRunnerCheckpointRemoteBootstrapEvidence } from "./native-runner-checkpoint.js";

type Reader = Pick<Db, "select">;

async function readPriorRemoteSandboxLeases(db: Reader, input: {
  companyId: string; runId: string;
}) {
  return db.select({
    status: environmentLeases.status,
    releasedAt: environmentLeases.releasedAt,
    cleanupStatus: environmentLeases.cleanupStatus,
    providerLeaseId: environmentLeases.providerLeaseId,
  }).from(environmentLeases)
    .where(and(eq(environmentLeases.companyId, input.companyId), eq(environmentLeases.heartbeatRunId, input.runId)));
}

export async function inspectPriorRemoteSandboxLeases(db: Reader, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<"ended" | "active" | "permanent_refusal"> {
  try {
    const leases = await readPriorRemoteSandboxLeases(db, input);
    if (
      leases.length === 0
      || (input.currentProviderLeaseId !== undefined
        && leases.some(lease => lease.providerLeaseId === input.currentProviderLeaseId))
    ) {
      return "permanent_refusal";
    }
    const allEnded = leases.every(lease =>
      (lease.status === "released" || lease.status === "expired"
        || (lease.status === "failed" && lease.cleanupStatus === "success"))
      && lease.cleanupStatus !== "failed"
      && lease.releasedAt !== null
      && lease.providerLeaseId !== input.currentProviderLeaseId);
    return allEnded ? "ended" : "active";
  } catch {
    return "permanent_refusal";
  }
}

/**
 * Returns true only when `runId` has at least one recorded remote sandbox lease
 * and every recorded lease carries a concrete provider lease ID distinct from
 * `currentProviderLeaseId`. Fails closed (false) on missing/empty lease evidence.
 */
export async function priorRemoteSandboxLeasesExcludeCurrent(db: Reader, input: {
  companyId: string; runId: string; currentProviderLeaseId?: string;
}): Promise<boolean> {
  if (!input.currentProviderLeaseId) return false;
  try {
    const leases = await readPriorRemoteSandboxLeases(db, input);
    return leases.length > 0
      && leases.every(
        lease => typeof lease.providerLeaseId === "string"
          && lease.providerLeaseId.length > 0
          && lease.providerLeaseId !== input.currentProviderLeaseId,
      );
  } catch {
    return false;
  }
}

export async function nativeRunNeverOpened(db: Reader, input: {
  companyId: string; agentId: string; issueId: string; runId: string; normalizedSessionId: string;
  currentProviderLeaseId?: string;
}): Promise<boolean> {
  const [prior] = await db.select({ run: {
    runnerInstanceId: heartbeatRuns.runnerInstanceId, sessionIdAfter: heartbeatRuns.sessionIdAfter,
    processPid: heartbeatRuns.processPid, processGroupId: heartbeatRuns.processGroupId, processStartedAt: heartbeatRuns.processStartedAt,
  }, owner: {
    phase: nativeRunFinalizations.phase, resultId: nativeRunFinalizations.resultId,
    leaseOwner: nativeRunFinalizations.leaseOwner, recoveryState: nativeRunFinalizations.recoveryState,
  } }).from(heartbeatRuns).innerJoin(nativeRunFinalizations, and(
    eq(nativeRunFinalizations.runId, heartbeatRuns.id), eq(nativeRunFinalizations.companyId, heartbeatRuns.companyId),
    eq(nativeRunFinalizations.issueId, input.issueId),
  )).where(and(
    eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
    eq(heartbeatRuns.nativeIssueId, input.issueId), eq(heartbeatRuns.nativeSessionId, input.normalizedSessionId),
    eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.status, "failed"),
  )).limit(1);
  if (!prior?.run.runnerInstanceId || prior.run.sessionIdAfter !== null || prior.run.processPid !== null
    || prior.run.processGroupId !== null || prior.run.processStartedAt !== null
    || prior.owner.phase !== "terminal_failure" || prior.owner.resultId !== null
    || prior.owner.leaseOwner !== null || ![null, "blocked"].includes(prior.owner.recoveryState)) return false;
  const [result] = await db.select({ id: nativeRunResults.id }).from(nativeRunResults).where(and(
    eq(nativeRunResults.companyId, input.companyId), eq(nativeRunResults.runId, input.runId))).limit(1);
  if (result) return false;
  const [runnerEvent] = await db.select({ id: heartbeatRunEvents.id }).from(heartbeatRunEvents).where(and(
    eq(heartbeatRunEvents.companyId, input.companyId), eq(heartbeatRunEvents.runId, input.runId),
    or(isNotNull(heartbeatRunEvents.sourceEventId),
      inArray(heartbeatRunEvents.eventType, ["adapter.invoke", PROCESS_IDENTITY_RECORDED, "tool.execution.started"])),
  )).limit(1);
  if (runnerEvent) return false;
  if (await inspectPriorRemoteSandboxLeases(db, input) !== "ended") return false;
  return nativeRunnerCheckpointNeverOpened(db, { companyId: input.companyId, issueId: input.issueId, runId: input.runId },
    { runnerInstanceId: prior.run.runnerInstanceId, normalizedSessionId: input.normalizedSessionId });
}

export async function nativeRunStartNeverReachedRunner(db: Reader, binding: { companyId: string; issueId: string; runId: string },
  normalizedSessionId: string): Promise<boolean> {
  if (!await hasNativeRunnerCheckpoint(db, binding)) return true;
  const saved = await nativeRunnerCheckpointRemoteBootstrapEvidence(db, binding, normalizedSessionId);
  return saved !== null
    && nativeRunnerCheckpointNeverOpened(db, binding, { runnerInstanceId: saved.runnerInstanceId, normalizedSessionId });
}
