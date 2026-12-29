import {
  afterTransactionCommit, dotAgentBindings as bindings, dotRunnerAssignments as assignments, dotRunnerOperations as operations,
  grokBotDispatches, grokBotRoutines, issueAttachments, mcpAttachmentUploads, mcpFileTickets,
  nativeRunFinalizations, nativeRunResults, type heartbeatRuns, type Db,
} from "@paperclipai/db";
import { and, eq, isNull, sql } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { persistActivity, publishActivity } from "../../services/activity-log.js";
import { hasAcknowledgedNativeRunStopReceipt } from "../../services/acknowledged-native-stop.js";
import { readRunCancellation } from "../../services/run-cancellation.js";
import { McpOAuthError } from "../../services/public-mcp/oauth.js";
import { externalOperationDigest } from "../../vendor/paperclip-runner/index.js";
import { type ExternalAdmissionTransaction, withExternalExecutionAdmission } from "./admission.js";
import { GROK_DECLINE_REPLY, grokDeclineCall } from "./grok-wake-offer.js";

const declineArguments = z.object({ reason: z.literal("user_declined") }).strict();
const unavailable = () => new McpOAuthError("access_denied",
  "Decline only an accepted compact chat with no other actions or new feedback. Do not publish a declined reply.", 409);

function declineRecord(assignmentId: string) {
  const call = grokDeclineCall(assignmentId);
  const command = { action: call.name, assignmentId, ...call.arguments };
  const digest = externalOperationDigest("tool", command);
  const outcome = { status: "declined", requestId: call.requestId, reason: call.arguments.reason, reportedBy: "grok_bot", replyPublished: false };
  return { command, digest, outcome };
}

export async function hasAcknowledgedExternalReplyDecline(db: Pick<Db, "select">, run: Pick<typeof heartbeatRuns.$inferSelect,
  "companyId" | "id" | "agentId" | "nativeSessionId" | "nativeIssueId" | "runtimeMode" | "driverKind" | "resultJson" | "status">) {
  if (run.runtimeMode !== "native" || run.driverKind !== "grok_bot_mcp" || !run.nativeIssueId || !run.nativeSessionId ||
    run.resultJson?.cancelledByActorType !== "agent" || !hasAcknowledgedNativeRunStopReceipt(run)) return false;
  const cancellation = readRunCancellation(run.resultJson);
  if (!cancellation?.expected || cancellation.source !== "control_plane" ||
    cancellation.initiator.type !== "agent" || cancellation.initiator.id !== run.agentId) return false;
  const [row] = await db.select({ assignmentId: assignments.id, requestId: operations.requestId, command: operations.command,
    digest: operations.digest, outcome: operations.outcome }).from(assignments)
    .innerJoin(operations, and(eq(operations.assignmentId, assignments.id), eq(operations.companyId, run.companyId)))
    .where(and(eq(assignments.companyId, run.companyId), eq(assignments.runId, run.id), eq(assignments.agentId, run.agentId),
      eq(assignments.normalizedSessionId, run.nativeSessionId), eq(assignments.status, "settled"),
      eq(operations.status, "completed"), sql`${operations.command}->>'action' = ${GROK_DECLINE_REPLY}`)).limit(1);
  if (!row) return false;
  const expected = declineRecord(row.assignmentId);
  return row.requestId === expected.outcome.requestId && row.digest === expected.digest &&
    isDeepStrictEqual(row.command, expected.command) && isDeepStrictEqual(row.outcome, expected.outcome);
}

export function grokChatDecline(assignment: typeof assignments.$inferSelect, requestId: string, args: unknown) {
  const { id: assignmentId, runId, companyId, agentId, bindingId, bindingGeneration } = assignment;
  const { command, digest, outcome } = declineRecord(assignmentId);
  if (outcome.requestId !== requestId || !declineArguments.safeParse(args).success) throw unavailable();

  async function receipt(db: Db) {
    const [old] = await db.select({ digest: operations.digest, outcome: operations.outcome }).from(operations)
      .where(and(eq(operations.companyId, companyId), eq(operations.assignmentId, assignmentId), eq(operations.requestId, requestId)));
    if (old?.digest !== digest || !old.outcome) throw unavailable();
    return old.outcome;
  }

  async function commit(tx: ExternalAdmissionTransaction, validate: (db: Db) => Promise<void>) {
    return withExternalExecutionAdmission(tx, companyId, agentId, runId, async () => {
      const [owner] = await tx.select({ issueId: nativeRunFinalizations.issueId }).from(nativeRunFinalizations).where(and(
        eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, runId),
        eq(nativeRunFinalizations.controllerGeneration, assignment.controllerGeneration),
        isNull(nativeRunFinalizations.resultId), isNull(nativeRunFinalizations.failureCode),
      )).for("update", { noWait: true });
      if (!owner?.issueId) throw unavailable();
      const [binding] = await tx.select({ id: bindings.id, grantId: bindings.grantId }).from(bindings).where(and(
        eq(bindings.id, bindingId), eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
        eq(bindings.providerKind, "grok_bot"), eq(bindings.generation, bindingGeneration), isNull(bindings.revokedAt),
      )).for("update");
      if (!binding?.grantId) throw unavailable();
      const [current] = await tx.select({ id: assignments.id }).from(assignments).where(and(
        eq(assignments.id, assignmentId), eq(assignments.companyId, companyId), eq(assignments.runId, runId),
        eq(assignments.bindingId, bindingId), eq(assignments.controllerGeneration, assignment.controllerGeneration),
        eq(assignments.status, "accepted"),
      )).for("update");
      if (!current) throw unavailable();
      const database = tx as unknown as Db;
      await validate(database);
      const previous = await tx.select({ command: operations.command, outcome: operations.outcome, status: operations.status })
        .from(operations).where(and(eq(operations.companyId, companyId), eq(operations.assignmentId, assignmentId))).limit(2);
      if (previous.length !== 1 || previous[0]?.status !== "completed" || previous[0].command.action !== "accept" ||
        previous[0].outcome?.status !== "accepted") throw unavailable();
      const [wake] = await tx.select({ id: grokBotDispatches.id }).from(grokBotDispatches)
        .innerJoin(grokBotRoutines, eq(grokBotRoutines.id, grokBotDispatches.routineId)).where(and(
          eq(grokBotDispatches.companyId, companyId), eq(grokBotDispatches.bindingId, bindingId),
          eq(grokBotDispatches.bindingGeneration, bindingGeneration), eq(grokBotDispatches.grantId, binding.grantId),
          eq(grokBotDispatches.assignmentId, assignmentId), eq(grokBotDispatches.kind, "mailbox_updated"),
          eq(grokBotDispatches.status, "acknowledged"), isNull(grokBotRoutines.recoveryRequiredAt),
        )).limit(1);
      if (!wake) throw unavailable();
      const [report] = await tx.select({ id: nativeRunResults.id }).from(nativeRunResults).where(and(
        eq(nativeRunResults.companyId, companyId), eq(nativeRunResults.issueId, owner.issueId), eq(nativeRunResults.runId, runId),
      )).limit(1);
      const [file] = await tx.select({ id: issueAttachments.id }).from(issueAttachments).where(and(
        eq(issueAttachments.companyId, companyId), eq(issueAttachments.originatingRunId, runId),
      )).limit(1);
      const [upload] = await tx.select({ id: mcpAttachmentUploads.id }).from(mcpAttachmentUploads).where(and(
        eq(mcpAttachmentUploads.companyId, companyId), eq(mcpAttachmentUploads.workSessionId, assignmentId),
      )).limit(1);
      const [ticket] = await tx.select({ id: mcpFileTickets.workSessionId }).from(mcpFileTickets).where(and(
        eq(mcpFileTickets.companyId, companyId), eq(mcpFileTickets.grantId, binding.grantId), eq(mcpFileTickets.workSessionId, assignmentId),
      )).limit(1);
      if (report || file || upload || ticket) throw unavailable();
      const now = new Date();
      await tx.update(assignments).set({ status: "settled", settledAt: now, lastActivityAt: now })
        .where(and(eq(assignments.id, assignmentId), eq(assignments.companyId, companyId)));
      await tx.insert(operations).values({ companyId, assignmentId, requestId, command, digest, status: "completed", outcome });
      const { publication } = await persistActivity(database, { companyId, actorType: "agent", actorId: agentId, action: "grok.reply_declined",
        entityType: "agent", entityId: agentId, details: { assignmentId, runId, ...outcome, remoteTerminationConfirmed: false } });
      afterTransactionCommit(() => publishActivity(publication));
    });
  }

  return { commit, receipt };
}
