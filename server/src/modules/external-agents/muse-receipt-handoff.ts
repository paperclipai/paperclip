import { and, eq, inArray, isNotNull, isNull, notExists, sql } from "drizzle-orm";
import { externalAgentHolds as holds, heartbeatRuns as runs, museRunnerAssignments as assignments,
  museRunnerOperations as operations, nativeRunFinalizations as owners, type Db } from "@paperclipai/db";
import type { AgentConnectionSubject, MuseQuery } from "@paperclipai/shared";
import { isExternalRunnerControllerHandoff } from "../../services/native-runtime/native-runner-recovery-contract.js";
import { assignmentStopFieldsSql, assignmentStopRequested } from "./dot-assignment-fencing.js";

export async function isMuseReceiptHandoff(
  db: Db, subject: AgentConnectionSubject, query: Extract<MuseQuery, { query: "operation.receipt" }>,
) {
  const { companyId, agentId, bindingId, generation } = subject;
  const { assignmentId, requestId } = query;
  const uncertain = db.select({ id: operations.id }).from(operations).where(and(
    eq(operations.companyId, companyId), eq(operations.assignmentId, assignmentId),
    inArray(operations.status, ["unknown", "dispatched", "pending"]),
  ));
  const rows = await db.select({
    runId: runs.id, stopFields: assignmentStopFieldsSql, expiresAt: assignments.expiresAt,
    nativeSessionId: runs.nativeSessionId, normalizedSessionId: assignments.normalizedSessionId,
    assignmentControllerGeneration: assignments.controllerGeneration,
    controllerGeneration: owners.controllerGeneration, phase: owners.phase, recoveryState: owners.recoveryState,
    leaseExpiresAt: owners.leaseExpiresAt, leaseOwner: owners.leaseOwner, attempt: owners.attempt,
    latest: sql<Record<string, unknown> | null>`${owners.recoveryHistory} -> -1`,
    hold: { provider: holds.provider, assignmentId: holds.assignmentId, bindingId: holds.bindingId,
      generation: holds.bindingGeneration, runId: holds.runId, stopping: holds.stopBoundary, uncertain: holds.nativeEffectsUnknown },
  }).from(assignments)
    .innerJoin(operations, and(eq(operations.assignmentId, assignments.id), eq(operations.companyId, companyId),
      eq(operations.requestId, requestId)))
    .innerJoin(runs, and(eq(runs.id, assignments.runId), eq(runs.companyId, companyId), eq(runs.agentId, agentId)))
    .innerJoin(owners, and(eq(owners.runId, runs.id), eq(owners.companyId, companyId), eq(owners.issueId, runs.nativeIssueId)))
    .innerJoin(holds, and(eq(holds.companyId, companyId), eq(holds.agentId, agentId), isNull(holds.releasedAt)))
    .where(and(
      eq(assignments.id, assignmentId), eq(assignments.companyId, companyId), eq(assignments.agentId, agentId),
      eq(assignments.bindingId, bindingId), eq(assignments.bindingGeneration, generation),
      eq(assignments.status, "accepted"), isNotNull(assignments.nativeAcceptedAt), isNull(assignments.acceptedResultAt),
      isNull(assignments.finalizedAt),
      eq(runs.status, "running"), eq(runs.runtimeMode, "native"), eq(runs.driverKind, "muse_external"),
      inArray(runs.nativePhase, ["observed", "turn_running"]), isNull(runs.finishedAt), isNull(runs.errorCode),
      sql`not coalesce(${runs.resultJson} ?| array['reassignmentStopRequested','pauseStop','cancelledByAgentId','interruptedByActorId'], false)`,
      sql`not coalesce(${runs.contextSnapshot} ? 'nativeQuestionCancellation', false)`,
      isNull(owners.resultId), isNull(owners.failureCode), isNull(owners.assessmentId), isNull(owners.decisionId),
      notExists(uncertain),
      sql`((${operations.status} = 'reserved' and ${operations.outcome} is null) or
        (${operations.status} = 'settled' and ${operations.outcome}->>'status' in ('accepted','completed','consumed','renewed')
          and coalesce(${operations.outcome}->>'isError', 'false') = 'false'))`,
    )).limit(2);
  const [row] = rows;
  const now = new Date();
  if (rows.length !== 1 || !row || !Number.isFinite(row.expiresAt.getTime()) || row.expiresAt <= now ||
      !row.leaseExpiresAt || !Number.isFinite(row.leaseExpiresAt.getTime())) return false;
  const { hold, latest, stopFields, nativeSessionId, normalizedSessionId, ...controller } = row;
  if (nativeSessionId !== normalizedSessionId || assignmentStopRequested(stopFields)) return false;
  if (hold.provider !== "muse" || hold.assignmentId !== assignmentId || hold.bindingId !== bindingId ||
      hold.generation !== generation || hold.runId !== row.runId || hold.stopping !== null || hold.uncertain) return false;
  if (typeof latest?.at !== "string" || typeof latest.disposition !== "string") return false;
  if (latest.disposition !== "restart_suspended" && (!row.leaseOwner ||
      latest.controllerGeneration !== row.controllerGeneration || latest.providerAttempt !== row.attempt)) return false;
  return isExternalRunnerControllerHandoff({
    ...controller, now, lastRecoveryDisposition: latest.disposition, lastRecoveryAt: latest.at,
  });
}
