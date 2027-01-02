import { randomUUID } from "node:crypto";
import { dotAgentBindings, dotMailboxItems, dotRunnerAssignments, grokBotRoutines, heartbeatRuns, nativeRunFinalizations, type Db } from "@paperclipai/db";
import { and, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { logActivity } from "../../services/activity-log.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../../services/delivery-work-notifications.js";
import { nativeRunHasStopRequest } from "../../services/native-runtime/native-tool-receipt-limit.js";
import type { ExternalAdmissionTransaction } from "./admission.js";
import { connectionActivity } from "./connection-activity.js";

export function isTerminalOrStoppingNativePhase(phase: string | null) {
  return phase === "terminal_failure" || phase === "turn_stopping" || phase === "turn_stopped";
}

// The run can still be running while a remote controller is processing Stop.
export function assignmentStopRequested(result: typeof heartbeatRuns.$inferSelect.resultJson) {
  return Boolean(result?.startupCancellation || result?.cancellation) || nativeRunHasStopRequest(result);
}

// Keep the controller and board checks independent of the size of the saved output.
export const assignmentStopFieldsSql = sql<typeof heartbeatRuns.$inferSelect.resultJson>`
  case when jsonb_typeof(${heartbeatRuns.resultJson}) = 'object' then (
    select to_jsonb(flags) from jsonb_to_record(${heartbeatRuns.resultJson}) as flags(
      "startupCancellation" jsonb, cancellation jsonb, "nativeCancellation" jsonb, "executionCancellation" jsonb,
      "cancelledByActorType" jsonb, "cancelledByUserId" jsonb, "interruptedByActorType" jsonb,
      "queuedCommentInterruptQueueId" jsonb, "issueMutationStopId" jsonb, "operatorInterrupted" jsonb
    )
  ) end`;

/** The caller holds the agent's admission guard. A terminal run has lost tool
 * authority. Retire its mailbox assignment without claiming an external stop. */
export async function fenceTerminalDotAssignments(tx: ExternalAdmissionTransaction, input: {
  companyId: string; agentId: string; bindingId: string; provider?: "openai_dot" | "claude_duet"; runId?: string;
}) {
  const { companyId, agentId, bindingId, provider } = input;
  const [binding] = await tx.select().from(dotAgentBindings).where(and(
    eq(dotAgentBindings.id, bindingId), eq(dotAgentBindings.companyId, companyId),
    eq(dotAgentBindings.agentId, agentId), isNull(dotAgentBindings.revokedAt),
    provider ? eq(dotAgentBindings.providerKind, provider) : undefined)).for("update");
  if (!binding) return false;

  const activeStatuses = ["offered", "accepted"] as const;
  const terminal = await tx.select({ id: dotRunnerAssignments.id, runId: dotRunnerAssignments.runId })
    .from(dotRunnerAssignments).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId),
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)))
    .where(and(eq(dotRunnerAssignments.companyId, companyId), eq(dotRunnerAssignments.agentId, agentId),
      eq(dotRunnerAssignments.bindingId, bindingId), eq(dotRunnerAssignments.bindingGeneration, binding.generation),
      input.runId ? eq(dotRunnerAssignments.runId, input.runId) : undefined,
      inArray(dotRunnerAssignments.status, activeStatuses),
      inArray(heartbeatRuns.status, ["succeeded", "failed", "cancelled", "timed_out"]),
      notExists(tx.select({ runId: nativeRunFinalizations.runId }).from(nativeRunFinalizations).where(and(
        eq(nativeRunFinalizations.runId, heartbeatRuns.id), eq(nativeRunFinalizations.companyId, companyId),
        eq(nativeRunFinalizations.phase, "retryable_failure"))))));
  let fenced = false;
  for (const assignment of terminal) {
    const [changed] = await tx.update(dotRunnerAssignments).set({ status: "fenced" }).where(and(
      eq(dotRunnerAssignments.id, assignment.id), inArray(dotRunnerAssignments.status, activeStatuses))).returning({ id: dotRunnerAssignments.id });
    if (!changed) continue;
    fenced = true;
    if (binding.providerKind === "grok_bot") await tx.update(grokBotRoutines).set({ recoveryRequiredAt: new Date(), recoveryReason: "work_session", updatedAt: new Date() }).where(eq(grokBotRoutines.bindingId, bindingId));
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${bindingId}`);
    await tx.insert(dotMailboxItems).values({ companyId, bindingId, bindingGeneration: binding.generation,
      assignmentId: assignment.id, kind: "authority_revoked", sourceEventId: randomUUID(),
      references: { assignmentId: assignment.id, runId: assignment.runId, externalStopConfirmed: false } });
    await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "dot-runner",
      entityType: "agent", entityId: agentId, ...connectionActivity(binding.providerKind, "assignment_fenced",
        { assignmentId: assignment.id, runId: assignment.runId, reason: "run_terminal", externalStopConfirmed: false }) });
  }
  return fenced;
}
