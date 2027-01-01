import { and, asc, eq, gt, inArray, isNotNull, isNull, notExists, or, sql } from "drizzle-orm";
import { heartbeatRuns, nativeRunFinalizations, subscribeDatabaseWork, museAgentBindings as bindings, museRunnerAssignments as assignments,
  museRunnerOperations as operations, externalAgentHolds as holds, type Db } from "@paperclipai/db";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import type { ExternalAdmissionTransaction } from "./admission.js";
import { notifyWaitingMuseRuns } from "./muse-dispatch.js";
import { createReceiptSignals } from "./receipt-signals.js";

export type ExternalAgentSettlementScope = { companyId: string; bindingId?: string; runId?: string; issueId?: string };

function settlementHint(scope: ExternalAgentSettlementScope) {
  return JSON.stringify({
    companyId: scope.companyId, bindingId: scope.bindingId, runId: scope.runId, issueId: scope.issueId,
  });
}

export function notifyExternalAgentSettlement(tx: object, scope?: ExternalAgentSettlementScope) {
  return notifyDeliveryWork(tx, DELIVERY_QUEUES.museMaintenance, scope ? settlementHint(scope) : "*");
}

export function observeMuseBindingSettlement(db: Db, companyId: string, bindingId: string) {
  const hint = settlementHint({ companyId, bindingId });
  const signals = createReceiptSignals();
  const observer = signals.observe(hint);
  const unsubscribe = subscribeDatabaseWork(db, DELIVERY_QUEUES.museMaintenance, (event, hints) => {
    if (event === "settled" && hints?.has(hint)) signals.committed(hint);
  });
  return { wait: observer.wait, unsubscribe() { unsubscribe(); observer.close(); } };
}

// Disconnect can beat the maintenance pass that releases a successful result.
// The caller holds the admission guard and binding lock. Do not take a run
// lock here, since admission takes that lock before the guard.
export async function releaseCommittedMuseResult(
  tx: ExternalAdmissionTransaction,
  binding: typeof bindings.$inferSelect,
  assignment: typeof assignments.$inferSelect,
) {
  if (assignment.status !== "settled" || !assignment.nativeAcceptedAt || !assignment.acceptedResultAt ||
      assignment.companyId !== binding.companyId || assignment.agentId !== binding.agentId ||
      assignment.bindingId !== binding.id || assignment.bindingGeneration !== binding.generation) return false;
  const [run] = await tx.select({ finishedAt: heartbeatRuns.finishedAt }).from(heartbeatRuns)
    .innerJoin(nativeRunFinalizations, and(eq(nativeRunFinalizations.runId, heartbeatRuns.id),
      eq(nativeRunFinalizations.companyId, binding.companyId), eq(nativeRunFinalizations.phase, "committed")))
    .where(and(eq(heartbeatRuns.id, assignment.runId), eq(heartbeatRuns.companyId, binding.companyId),
      eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.status, "succeeded")));
  if (!run?.finishedAt) return false;

  const unresolved = tx.select({ id: operations.id }).from(operations).where(and(
    eq(operations.assignmentId, assignment.id), inArray(operations.status, ["unknown", "dispatched", "pending"]),
  ));
  const now = new Date();
  const [released] = await tx.update(holds).set({ workerUnknown: false, releasedAt: now, updatedAt: now })
    .where(and(eq(holds.provider, "muse"), eq(holds.assignmentId, assignment.id), eq(holds.runId, assignment.runId),
      eq(holds.companyId, binding.companyId), eq(holds.agentId, binding.agentId),
      eq(holds.bindingId, binding.id), eq(holds.bindingGeneration, binding.generation),
      isNull(holds.releasedAt), isNull(holds.stopBoundary), eq(holds.nativeEffectsUnknown, false),
      notExists(unresolved)))
    .returning({ id: holds.id });
  if (!released) return false;
  await tx.update(assignments).set({ finalizedAt: run.finishedAt }).where(eq(assignments.id, assignment.id));
  return true;
}

function releasableMuseHold(assignment: typeof assignments | typeof assignments.$inferSelect) {
  return and(eq(holds.bindingId, assignment.bindingId), eq(holds.bindingGeneration, assignment.bindingGeneration),
    eq(holds.runId, assignment.runId), isNull(holds.stopBoundary), eq(holds.nativeEffectsUnknown, false));
}

export async function releaseSettledMuseWorker(tx: ExternalAdmissionTransaction, binding: typeof bindings.$inferSelect,
  assignment: typeof assignments.$inferSelect) {
  const [hold] = await tx.select({ id: holds.id, workerUnknown: holds.workerUnknown }).from(holds).where(and(
    eq(holds.provider, "muse"), eq(holds.companyId, binding.companyId), eq(holds.agentId, binding.agentId),
    eq(holds.assignmentId, assignment.id), isNull(holds.releasedAt), releasableMuseHold(assignment),
  )).for("update");
  if (!hold) return;
  if (hold.workerUnknown) await notifyWaitingMuseRuns(tx, binding);
  const now = new Date();
  await tx.update(holds).set({ workerUnknown: false, releasedAt: now, updatedAt: now }).where(eq(holds.id, hold.id));
}

export function pendingMuseTerminalAssignmentCondition() {
  const unknown = sql`exists(select 1 from ${operations} where ${operations.assignmentId} = ${assignments.id}
    and ${operations.status} in ('unknown', 'dispatched', 'pending'))`;
  const unsettledHold = sql`exists(select 1 from ${holds} where ${holds.provider} = 'muse'
    and ${holds.assignmentId} = ${assignments.id} and ${holds.companyId} = ${assignments.companyId}
    and ${holds.agentId} = ${assignments.agentId} and ${holds.releasedAt} is null
    and (${heartbeatRuns.status} <> 'succeeded' or ${unknown} or ${releasableMuseHold(assignments)}))`;
  return and(inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out", "interrupted"]),
    or(inArray(assignments.status, ["offered", "claimed", "accepted"]),
      and(eq(assignments.status, "settled"), isNotNull(assignments.acceptedResultAt),
        or(sql`${assignments.finalizedAt} is distinct from ${heartbeatRuns.finishedAt}`, unsettledHold))));
}

export function pendingMuseTerminalBindings(db: Pick<Db, "selectDistinct">,
  scope?: ExternalAgentSettlementScope, after?: string) {
  return db.selectDistinct({ id: bindings.id, companyId: bindings.companyId, agentId: bindings.agentId })
    .from(bindings)
    .innerJoin(assignments, and(eq(assignments.bindingId, bindings.id), eq(assignments.bindingGeneration, bindings.generation),
      eq(assignments.companyId, bindings.companyId), eq(assignments.agentId, bindings.agentId)))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, assignments.runId), eq(heartbeatRuns.companyId, assignments.companyId),
      eq(heartbeatRuns.agentId, assignments.agentId)))
    .where(and(pendingMuseTerminalAssignmentCondition(),
      scope ? eq(bindings.companyId, scope.companyId) : undefined,
      scope?.bindingId ? eq(bindings.id, scope.bindingId) : undefined,
      scope?.runId ? eq(assignments.runId, scope.runId) : undefined,
      scope?.issueId ? eq(heartbeatRuns.nativeIssueId, scope.issueId) : undefined,
      after ? gt(bindings.id, after) : undefined))
    .orderBy(asc(bindings.id)).limit(100);
}
