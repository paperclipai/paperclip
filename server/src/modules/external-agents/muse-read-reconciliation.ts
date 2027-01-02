import {
  companyMemberships, externalAgentHolds as holds, heartbeatRuns as runs, museAgentBindings as bindings,
  museMailboxItems as mailbox, museRunnerAssignments as assignments, museRunnerOperations as operations, type Db,
} from "@paperclipai/db";
import type { MuseBinding, MuseReconcileReadsInput } from "@paperclipai/shared";
import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { z } from "zod";
import { conflict, forbidden } from "../../errors.js";
import { logActivitiesBatch, publishActivity, type ActivityPublication } from "../../services/activity-log.js";
import { authorizationService } from "../../services/authorization.js";
import { externalOperationDigest } from "../../vendor/paperclip-runner/index.js";
import { withExternalExecutionAdmission, type ExternalAdmissionTransaction } from "./admission.js";
import { notifyWaitingMuseRuns } from "./muse-dispatch.js";

export type MuseReadOperator = { companyId: string; agentId: string; operatorId: string; source: "session" | "cloud_tenant" };
type ReviewTarget = Pick<MuseReconcileReadsInput, "boundary" | "expectedRevision">;
const maxReads = 32;
const stale = () => conflict("The stopped assignment or its pending reads changed. Refresh the Muse connection before continuing.");

const readCommand = z.strictObject({
  action: z.literal("tool"), bindingId: z.uuid(), bindingGeneration: z.number().int().positive(),
  requestId: z.uuid(), runId: z.uuid(), normalizedSessionId: z.string().min(1), turnId: z.string().min(1),
  assignmentRevision: z.number().int().positive(), digest: z.string(),
  input: z.discriminatedUnion("name", [
    z.strictObject({ name: z.literal("read_document"), arguments: z.strictObject({ key: z.string().min(1).max(120) }) }),
    z.strictObject({ name: z.literal("read_current_wake_comments"), arguments: z.strictObject({ cursor: z.string().max(1024).nullish() }) }),
  ]),
});

async function review(
  db: Db | ExternalAdmissionTransaction, operator: MuseReadOperator, { boundary, expectedRevision }: ReviewTarget, lock: boolean,
) {
  const { companyId, agentId, operatorId, source } = operator;
  const membership = db.select({ role: companyMemberships.membershipRole }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, operatorId), eq(companyMemberships.status, "active"),
  ));
  const [member] = await (lock ? membership.for("share") : membership);
  const actor = { type: "board", source, userId: operatorId, ignoreInstanceAdmin: true } as const;
  const resource = { type: "agent", companyId, agentId } as const;
  const auth = authorizationService(db);
  if (member?.role !== "owner" ||
      !(await auth.decide({ actor, resource, action: "agent_config:update", scope: { requiresChangeGrant: true } })).allowed ||
      !(await auth.decide({ actor, resource, action: "agent:wake" })).allowed) {
    if (lock) throw forbidden("Only a company owner who can configure and wake this agent can close the read review.");
    return;
  }

  const bindingQuery = db.select().from(bindings).where(and(eq(bindings.companyId, companyId), eq(bindings.agentId, agentId),
    eq(bindings.id, boundary.bindingId), eq(bindings.generation, boundary.generation), eq(bindings.revision, expectedRevision)));
  const [binding] = await (lock ? bindingQuery.for("update") : bindingQuery);
  if (!binding) return;
  const latestQuery = db.select({ id: bindings.id, generation: bindings.generation, revision: bindings.revision }).from(bindings)
    .where(and(eq(bindings.companyId, companyId), eq(bindings.agentId, agentId))).orderBy(desc(bindings.generation)).limit(1);
  const [latest] = await (lock ? latestQuery.for("update") : latestQuery);
  const holdQuery = db.select({ id: holds.id, reported: holds.workerReportedAt, attested: holds.operatorAttestedAt,
    session: assignments.normalizedSessionId, runSession: runs.nativeSessionId, finished: runs.finishedAt }).from(holds)
    .innerJoin(assignments, and(eq(assignments.id, holds.assignmentId), eq(assignments.companyId, companyId),
      eq(assignments.agentId, agentId), eq(assignments.bindingId, binding.id), eq(assignments.bindingGeneration, binding.generation),
      eq(assignments.runId, boundary.runId), eq(assignments.revision, boundary.assignmentRevision),
      eq(assignments.turnId, boundary.turnId), eq(assignments.status, "fenced"),
      isNotNull(assignments.claimedAt), isNotNull(assignments.nativeAcceptedAt)))
    .innerJoin(runs, and(eq(runs.id, boundary.runId), eq(runs.companyId, companyId), eq(runs.agentId, agentId),
      eq(runs.runtimeMode, "native"), eq(runs.driverKind, "muse_external"),
      inArray(runs.status, ["failed", "cancelled", "timed_out"]), isNotNull(runs.finishedAt)))
    .where(and(eq(holds.companyId, companyId), eq(holds.agentId, agentId), eq(holds.provider, "muse"),
      eq(holds.bindingId, binding.id), eq(holds.bindingGeneration, binding.generation), eq(holds.assignmentId, boundary.assignmentId),
      eq(holds.runId, boundary.runId), isNull(holds.releasedAt), eq(holds.workerUnknown, false), eq(holds.nativeEffectsUnknown, true),
      isNotNull(holds.workerReportedAt), isNotNull(holds.operatorAttestedAt),
      sql`${holds.stopBoundary} = ${JSON.stringify(boundary)}::jsonb`,
      notExists(db.select({ id: operations.id }).from(operations).where(and(
        eq(operations.assignmentId, assignments.id), ne(operations.companyId, companyId),
      ))),
      exists(db.select({ id: mailbox.id }).from(mailbox).where(and(
        eq(mailbox.companyId, companyId), eq(mailbox.bindingId, binding.id), eq(mailbox.bindingGeneration, binding.generation),
        eq(mailbox.assignmentId, boundary.assignmentId), eq(mailbox.kind, "authority_revoked"),
        sql`${mailbox.references}->'boundary' = ${holds.stopBoundary}`,
      )))));
  const [hold] = await (lock ? holdQuery.for("update", { of: holds }) : holdQuery);
  if (!hold || hold.runSession !== hold.session || !latest) return;

  const scope = and(eq(operations.assignmentId, boundary.assignmentId), eq(operations.companyId, companyId));
  const [last] = await db.select({ id: operations.requestId }).from(operations).where(scope)
    .orderBy(desc(operations.createdAt)).limit(1);
  if (!last || last.id !== boundary.operationBoundary) return;
  const unresolved = db.select().from(operations).where(and(scope, or(
    notInArray(operations.status, ["settled", "rejected"]), isNull(operations.outcome),
  ))).orderBy(asc(operations.id)).limit(maxReads + 1);
  const rows = await (lock ? unresolved.for("update") : unresolved);
  if (!rows.length || rows.length > maxReads) return;
  const reads = [];
  for (const row of rows) {
    if (row.status !== "pending" || row.sourceEventId !== null ||
        row.outcome !== null || row.continuationReceiptId !== null) return;
    const parsed = readCommand.safeParse(row.command);
    if (!parsed.success) return;
    const command = parsed.data;
    if (command.bindingId !== binding.id || command.bindingGeneration !== binding.generation ||
        command.requestId.toLowerCase() !== row.requestId || command.runId !== boundary.runId ||
        command.normalizedSessionId !== hold.session || command.turnId !== boundary.turnId ||
        command.assignmentRevision !== boundary.assignmentRevision || command.digest !== row.digest ||
        row.digest !== externalOperationDigest("tool", command.input)) return;
    reads.push({ operationId: row.id, requestId: row.requestId, tool: command.input.name, digest: row.digest });
  }
  const documentReads = reads.filter(read => read.tool === "read_document").length;
  const reviewId = externalOperationDigest("tool", { operator, latest, boundary, expectedRevision, holdId: hold.id,
    session: hold.session, finished: hold.finished?.toISOString(), reported: hold.reported?.toISOString(),
    attested: hold.attested?.toISOString(), reads });
  return { binding, latest, hold, reads, summary: { reviewId, documentReads, wakeCommentReads: reads.length - documentReads } };
}

export function museReadReconciliation(db: Db) {
  return {
    async preview(operator: MuseReadOperator, displayed: MuseBinding) {
      const { stop } = displayed;
      if (stop.status !== "operator_attested" || !stop.nativeEffectsUnknown || !stop.bindingRevision || !stop.boundary) return;
      const current = await review(db, operator, { boundary: stop.boundary, expectedRevision: stop.bindingRevision }, false);
      if (current && current.latest.id === displayed.id && current.latest.generation === displayed.generation &&
          current.latest.revision === displayed.revision) return current.summary;
    },
    async reconcile(operator: MuseReadOperator, input: MuseReconcileReadsInput) {
      const { companyId, agentId, operatorId } = operator;
      const { boundary } = input;
      const publications: ActivityPublication[] = [];
      await db.transaction(tx => withExternalExecutionAdmission(tx, companyId, agentId, boundary.runId, async () => {
        const selected = await review(tx, operator, input, true);
        if (!selected || input.confirm !== true || selected.summary.reviewId !== input.reviewId) throw stale();
        const { binding, hold, reads } = selected;
        const now = new Date();
        const retired = await tx.update(operations).set({ status: "retired_read", updatedAt: now }).where(and(
          eq(operations.companyId, companyId), eq(operations.assignmentId, boundary.assignmentId),
          inArray(operations.id, reads.map(read => read.operationId)), eq(operations.status, "pending"),
          isNull(operations.outcome), isNull(operations.sourceEventId),
        )).returning({ id: operations.id });
        if (retired.length !== reads.length) throw stale();
        await tx.update(holds).set({ nativeEffectsUnknown: false, releasedAt: now, updatedAt: now }).where(eq(holds.id, hold.id));
        await tx.update(bindings).set({ revision: binding.revision + 1, updatedAt: now }).where(eq(bindings.id, binding.id));
        const logged = await logActivitiesBatch(tx as unknown as Db, reads.map(read => ({
          companyId, agentId, actorType: "user" as const, actorId: operatorId, responsibleUserIdOverride: operatorId,
          action: "muse.operation_reconciled", entityType: "agent", entityId: agentId,
          details: { ...read, holdId: hold.id, boundary, priorStatus: "pending", status: "retired_read", externalStopConfirmed: false },
        })), publications);
        if (logged.length !== reads.length) throw stale();
        await notifyWaitingMuseRuns(tx, binding);
      }));
      publications.forEach(publishActivity);
    },
  };
}
