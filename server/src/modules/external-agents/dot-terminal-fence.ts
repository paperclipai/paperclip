import { randomUUID } from "node:crypto";
import type { Db } from "@paperclipai/db";
import { dotAgentBindings, dotMailboxItems, dotRunnerAssignments, grokBotRoutines, heartbeatRuns } from "@paperclipai/db";
import { and, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { logActivity } from "../../services/activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import type { ExternalAdmissionTransaction } from "./admission.js";

export const TERMINAL_RUN_STATUSES = ["succeeded", "failed", "cancelled", "timed_out"] as const;

/**
 * Fence every open Dot assignment of an agent whose authority has already ended:
 * its run is terminal, or the assignment expired. Each one gets the same
 * authority_revoked mailbox item and activity entry as the Runner's own
 * reconcileTerminalAssignments. A fence is never evidence that the provider
 * stopped work, so externalStopConfirmed stays false.
 *
 * Runs inside the external admission guard, so the queue can retire stale
 * assignments itself instead of refusing every claim until a restart.
 */
export async function fenceEndedDotAssignments(tx: ExternalAdmissionTransaction, companyId: string, agentId: string,
  reasonForLog = "admission_reconcile"): Promise<number> {
  const ended = await tx.select({
    id: dotRunnerAssignments.id, runId: dotRunnerAssignments.runId, bindingId: dotRunnerAssignments.bindingId,
    bindingGeneration: dotRunnerAssignments.bindingGeneration, runStatus: heartbeatRuns.status,
    providerKind: dotAgentBindings.providerKind, currentGeneration: dotAgentBindings.generation,
  }).from(dotRunnerAssignments)
    .innerJoin(dotAgentBindings, and(eq(dotAgentBindings.id, dotRunnerAssignments.bindingId), isNull(dotAgentBindings.revokedAt)))
    .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId), eq(heartbeatRuns.companyId, dotRunnerAssignments.companyId)))
    .where(and(eq(dotRunnerAssignments.companyId, companyId), eq(dotRunnerAssignments.agentId, agentId),
      inArray(dotRunnerAssignments.status, ["offered", "accepted"]),
      or(lte(dotRunnerAssignments.expiresAt, sql`now()`), inArray(heartbeatRuns.status, [...TERMINAL_RUN_STATUSES]))))
    .for("update", { of: dotRunnerAssignments });
  let fenced = 0;
  for (const row of ended) {
    const [updated] = await tx.update(dotRunnerAssignments).set({ status: "fenced" })
      .where(and(eq(dotRunnerAssignments.id, row.id), inArray(dotRunnerAssignments.status, ["offered", "accepted"])))
      .returning({ id: dotRunnerAssignments.id });
    if (!updated) continue;
    fenced += 1;
    const runTerminal = row.runStatus !== null && (TERMINAL_RUN_STATUSES as readonly string[]).includes(row.runStatus);
    if (row.providerKind === "grok_bot") {
      await tx.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "work_session", updatedAt: new Date() })
        .where(eq(grokBotRoutines.bindingId, row.bindingId));
    }
    // A mailbox item for a superseded binding generation would never be read.
    if (row.bindingGeneration === row.currentGeneration) {
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${row.bindingId}`);
      await tx.insert(dotMailboxItems).values({ companyId, bindingId: row.bindingId, bindingGeneration: row.bindingGeneration,
        assignmentId: row.id, kind: "authority_revoked", sourceEventId: randomUUID(),
        references: { assignmentId: row.id, runId: row.runId, externalStopConfirmed: false } });
    }
    await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "dot-runner",
      action: "dot.assignment_fenced", entityType: "agent", entityId: agentId,
      details: { assignmentId: row.id, runId: row.runId, reason: runTerminal ? "run_terminal" : "assignment_expired",
        detectedBy: reasonForLog, externalStopConfirmed: false } });
  }
  return fenced;
}
