import { withExternalAdmissionGuard, withExternalExecutionAdmission } from "../modules/external-agents/admission.js";
import { and, asc, eq, gt, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { museAgentBindings, museMailboxItems, museRunnerAssignments, museRunnerOperations, agentWakeupRequests, heartbeatRuns, issueComments, issues, type Db } from "@paperclipai/db";
import { queuedCommentIdsFromWakePayload, withQueuedCommentIdsInWakePayload } from "./issue-queued-comment-queue.js";

export const MUSE_CHAT_FOLLOW_UP_RUN_KEY = "museChatFollowUpRunId";
export const MUSE_FEEDBACK_REQUIRED = "muse_feedback_required";
const MUSE_FEEDBACK_BATCH_LIMIT = 50;

/** Call inside the issue admission transaction, while its execution lock is held.
 * The caller preserves explicit fresh-session and durable actor receipt policy.
 */
export async function publishActiveMuseComment(db: Db, input: {
  companyId: string; agentId: string; bindingId: string;
  runId: string; issueId: string; commentId: string;
}): Promise<false | { assignmentId: string; consumed: boolean }> {
  // Mailbox writers and cursor readers share the binding lock. An event is a
  // reference to task input; it never grants tools or steers the provider.
  const [binding] = await db.select().from(museAgentBindings).where(and(
    eq(museAgentBindings.id, input.bindingId), eq(museAgentBindings.companyId, input.companyId),
    eq(museAgentBindings.agentId, input.agentId), eq(museAgentBindings.status, "ready"),
    isNull(museAgentBindings.revokedAt))).for("update");
  if (!binding) return false;
  const [assignment] = await db.select({ id: museRunnerAssignments.id, updatedAt: issueComments.updatedAt }).from(museRunnerAssignments)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, museRunnerAssignments.runId),
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
      eq(heartbeatRuns.nativeIssueId, input.issueId), eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.runtimeMode, "native"), sql`${heartbeatRuns.nativeSessionId}::text = ${museRunnerAssignments.normalizedSessionId}`))
    .innerJoin(issueComments, and(eq(issueComments.id, input.commentId),
      eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId), isNull(issueComments.deletedAt),
      gte(issueComments.createdAt, museRunnerAssignments.createdAt),
      sql`(${issueComments.authorAgentId} is null or ${issueComments.authorAgentId} <> ${input.agentId})`))
    .where(and(eq(museRunnerAssignments.companyId, input.companyId), eq(museRunnerAssignments.agentId, input.agentId),
      eq(museRunnerAssignments.bindingId, binding.id), eq(museRunnerAssignments.bindingGeneration, binding.generation),
      eq(museRunnerAssignments.runId, input.runId),
      or(eq(museRunnerAssignments.status, "accepted"), and(
        inArray(museRunnerAssignments.status, ["offered", "claimed"]), gt(museRunnerAssignments.acceptBy, new Date()))),
      gt(museRunnerAssignments.expiresAt, new Date()))).limit(1);
  if (!assignment) return false;
  // Same key as the event scanner: either path may discover the comment first.
  await db.insert(museMailboxItems).values({ companyId: input.companyId, bindingId: binding.id,
    bindingGeneration: binding.generation, assignmentId: assignment.id, kind: "follow_up",
    sourceEventId: `muse-follow-up:${assignment.id}:${input.commentId}`,
    references: { assignmentId: assignment.id, commentId: input.commentId,
      commentUpdatedAt: assignment.updatedAt.toISOString() } }).onConflictDoNothing();
  const [item] = await db.select({ references: museMailboxItems.references }).from(museMailboxItems).where(and(
    eq(museMailboxItems.bindingId, binding.id), eq(museMailboxItems.bindingGeneration, binding.generation),
    eq(museMailboxItems.sourceEventId, `muse-follow-up:${assignment.id}:${input.commentId}`)));
  const revision = item?.references.consumedCommentUpdatedAt;
  // Older workers left comment IDs as their durable consumption evidence.
  const consumed = revision === undefined ? item?.references.consumed === true : revision === assignment.updatedAt.toISOString();
  return { assignmentId: assignment.id, consumed };
}

/** Link operator chat sends that were deferred before Runner produced its offer.
 * The caller holds the issue, run, admission, and binding locks. Every send keeps
 * its own outbox receipt and can still run later if no history receipt reads it. */
export async function publishDeferredMuseChatFeedback(db: Pick<Db, "select" | "insert" | "update">,
  binding: Pick<typeof museAgentBindings.$inferSelect, "id" | "companyId" | "agentId" | "generation" | "operatorId">,
  assignment: Pick<typeof museRunnerAssignments.$inferSelect, "id" | "runId">) {
  const [issue] = await db.select({ id: issues.id, generation: issues.conversationSessionGeneration }).from(issues)
    .where(and(eq(issues.companyId, binding.companyId), eq(issues.executionRunId, assignment.runId),
      eq(issues.conversationAgentId, binding.agentId), eq(issues.conversationUserId, binding.operatorId)));
  if (!issue) return;
  const pending = and(eq(agentWakeupRequests.companyId, binding.companyId), eq(agentWakeupRequests.agentId, binding.agentId),
    eq(agentWakeupRequests.requestedByActorType, "user"), eq(agentWakeupRequests.requestedByActorId, binding.operatorId),
    eq(agentWakeupRequests.source, "on_demand"), eq(agentWakeupRequests.triggerDetail, "manual"),
    eq(agentWakeupRequests.reason, "issue_execution_deferred"), eq(agentWakeupRequests.status, "deferred_issue_execution"),
    isNull(agentWakeupRequests.runId), sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`,
    sql`${agentWakeupRequests.payload}->>${MUSE_CHAT_FOLLOW_UP_RUN_KEY}::text = ${assignment.runId}`,
    sql`${agentWakeupRequests.payload}->>'museAssignmentFollowUp' is null`);
  const wakes = await db.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload,
    idempotencyKey: agentWakeupRequests.idempotencyKey }).from(agentWakeupRequests).where(pending)
    .orderBy(asc(agentWakeupRequests.createdAt), asc(agentWakeupRequests.id)).for("update");
  const byComment = new Map(wakes.flatMap(wake => {
    const [id, ...others] = queuedCommentIdsFromWakePayload(wake.payload);
    return id && !others.length && wake.idempotencyKey === `conversation-comment:${id}` ? [[id, wake.id] as const] : [];
  }));
  if (!byComment.size) return;
  const comments = await db.select({ id: issueComments.id, updatedAt: issueComments.updatedAt }).from(issueComments)
    .where(and(eq(issueComments.companyId, binding.companyId), eq(issueComments.issueId, issue.id),
      inArray(issueComments.id, [...byComment.keys()]), eq(issueComments.authorUserId, binding.operatorId),
      eq(issueComments.origin, "comment"), isNull(issueComments.deletedAt), isNull(issueComments.derivedCreatedByRunId),
      isNull(issueComments.onBehalfOfUserId), issue.generation === 0
        ? or(eq(issueComments.conversationSessionGeneration, 0), isNull(issueComments.conversationSessionGeneration))
        : eq(issueComments.conversationSessionGeneration, issue.generation)))
    .orderBy(asc(issueComments.createdAt), asc(issueComments.id));
  if (!comments.length) return;
  await db.insert(museMailboxItems).values(comments.map(comment => ({ companyId: binding.companyId, bindingId: binding.id,
    bindingGeneration: binding.generation, assignmentId: assignment.id, kind: "follow_up" as const,
    sourceEventId: `muse-follow-up:${assignment.id}:${comment.id}`,
    references: { assignmentId: assignment.id, commentId: comment.id, commentUpdatedAt: comment.updatedAt.toISOString() },
  }))).onConflictDoNothing();
  await db.update(agentWakeupRequests).set({
    payload: sql`${agentWakeupRequests.payload} || ${JSON.stringify({ museAssignmentFollowUp: assignment.id })}::jsonb`,
    updatedAt: new Date(),
  }).where(and(pending, inArray(agentWakeupRequests.id, comments.map(comment => byComment.get(comment.id)!))));
}

/** A cursor advances delivery only. It cannot discharge an unread revision.
 * Callers checking a report precondition hold the issue and admission locks. */
export async function unreadMuseFeedback(db: Pick<Db, "select">, assignment: Pick<typeof museRunnerAssignments.$inferSelect,
  "id" | "companyId" | "bindingId" | "bindingGeneration" | "runId">) {
  const rows = await db.select({ commentId: issueComments.id, updatedAt: issueComments.updatedAt }).from(museMailboxItems)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, assignment.runId), eq(heartbeatRuns.companyId, assignment.companyId)))
    .innerJoin(issueComments, and(eq(issueComments.companyId, assignment.companyId),
      eq(issueComments.issueId, heartbeatRuns.nativeIssueId), isNull(issueComments.deletedAt),
      sql`${issueComments.id}::text = ${museMailboxItems.references}->>'commentId'`))
    .where(and(eq(museMailboxItems.companyId, assignment.companyId), eq(museMailboxItems.bindingId, assignment.bindingId),
      eq(museMailboxItems.bindingGeneration, assignment.bindingGeneration), eq(museMailboxItems.assignmentId, assignment.id),
      eq(museMailboxItems.kind, "follow_up"),
      sql`case when ${museMailboxItems.references}->>'consumedCommentUpdatedAt' is not null
        then (${museMailboxItems.references}->>'consumedCommentUpdatedAt')::timestamptz is distinct from date_trunc('milliseconds', ${issueComments.updatedAt})
        else ${museMailboxItems.references}->>'consumed' is distinct from 'true' end`))
    .orderBy(asc(museMailboxItems.id)).limit(MUSE_FEEDBACK_BATCH_LIMIT);
  return rows.map(({ commentId, updatedAt }) => ({ commentId, commentUpdatedAt: updatedAt.toISOString() }));
}

/** Runner calls this before accepting a proposed report on the native turn.
 * Feedback committed after this boundary stays queued for subsequent work. */
export async function assertMuseReportFeedbackRead(db: Db, scope: {
  companyId: string; agentId: string; bindingId: string; bindingGeneration: number; runId: string;
}) {
  await db.transaction(tx => withExternalExecutionAdmission(tx, scope.companyId, scope.agentId, scope.runId, async () => {
    const [assignment] = await tx.select({ id: museRunnerAssignments.id }).from(museRunnerAssignments).where(and(
      eq(museRunnerAssignments.runId, scope.runId), eq(museRunnerAssignments.agentId, scope.agentId),
      eq(museRunnerAssignments.companyId, scope.companyId), eq(museRunnerAssignments.bindingId, scope.bindingId),
      eq(museRunnerAssignments.bindingGeneration, scope.bindingGeneration), eq(museRunnerAssignments.status, "accepted"),
      gt(museRunnerAssignments.expiresAt, new Date())));
    if (!assignment) throw new Error("The current Muse assignment cannot accept a completion report.");
    if ((await unreadMuseFeedback(tx, { ...scope, id: assignment.id })).length) throw new Error(MUSE_FEEDBACK_REQUIRED);
  }));
}

/** A successful history receipt exposes exact comment IDs to Muse. Merely
 * writing a mailbox item, delivering its webhook, or reading its reference
 * does not consume a comment. Keep its wake deferred until this boundary.
 */
export async function consumeMuseHistoryReceipt(db: Db, operation: typeof museRunnerOperations.$inferSelect): Promise<void> {
  const input = operation.command.input as Record<string, unknown> | undefined;
  const result = operation.outcome?.result as { comments?: Array<{ id?: unknown; body?: unknown; updatedAt?: unknown }> } | undefined;
  if (operation.status !== "settled" || operation.command.action !== "tool" || input?.name !== "get_task_history"
      || operation.outcome?.status !== "completed" || operation.outcome?.isError === true || !Array.isArray(result?.comments)) return;
  const delivered = new Map(result.comments.flatMap(comment => typeof comment?.id === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(comment.id) && typeof comment.body === "string" &&
    typeof comment.updatedAt === "string" ? [[comment.id, comment] as const] : []));
  const ids = [...delivered.keys()];
  if (!ids.length) return;
  await db.transaction(async tx => {
    const [source] = await tx.select({ id: museRunnerAssignments.id, runId: museRunnerAssignments.runId,
      companyId: museRunnerAssignments.companyId, agentId: museRunnerAssignments.agentId,
      bindingId: museRunnerAssignments.bindingId, bindingGeneration: museRunnerAssignments.bindingGeneration,
    }).from(museRunnerAssignments).where(and(
      eq(museRunnerAssignments.id, operation.assignmentId), eq(museRunnerAssignments.companyId, operation.companyId)));
    if (!source) return;
    const [run] = await tx.select({issueId:heartbeatRuns.nativeIssueId}).from(heartbeatRuns).where(eq(heartbeatRuns.id,source.runId));
    if (!run?.issueId) return;
    // Match queue ownership order before touching any binding or deferred wake.
    const [issue] = await tx.select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
      .from(issues).where(and(eq(issues.id, run.issueId), eq(issues.companyId, source.companyId),
        eq(issues.assigneeAgentId, source.agentId))).for("update");
    if (!issue || ![issue.executionRunId, issue.checkoutRunId].includes(source.runId)) return;
    const wakes = await tx.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, source.companyId), eq(agentWakeupRequests.agentId, source.agentId),
      isNull(agentWakeupRequests.runId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}->>'museAssignmentFollowUp' = ${source.id}`)).orderBy(agentWakeupRequests.createdAt,agentWakeupRequests.id).for("update");
    await tx.select({id:heartbeatRuns.id}).from(heartbeatRuns).where(eq(heartbeatRuns.id,source.runId)).for("update");
    return withExternalAdmissionGuard(tx, source.companyId, source.agentId, async () => {
      const [binding] = await tx.select().from(museAgentBindings).where(and(
        eq(museAgentBindings.id, source.bindingId), eq(museAgentBindings.companyId, source.companyId),
        eq(museAgentBindings.agentId, source.agentId), eq(museAgentBindings.generation, source.bindingGeneration),
        eq(museAgentBindings.status, "ready"), isNull(museAgentBindings.revokedAt))).for("update");
      if (!binding) return;
      const [current] = await tx.select({ issueId: heartbeatRuns.nativeIssueId })
        .from(museRunnerAssignments).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, museRunnerAssignments.runId),
          eq(heartbeatRuns.companyId, source.companyId), eq(heartbeatRuns.agentId, source.agentId),
          eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
          sql`${heartbeatRuns.nativeSessionId}::text = ${museRunnerAssignments.normalizedSessionId}`))
        .where(and(eq(museRunnerAssignments.id, source.id), eq(museRunnerAssignments.status, "accepted"),
          gt(museRunnerAssignments.expiresAt, new Date())));
      if (!current?.issueId) return; // A receipt read after completion cannot eat queued work.
      const rows = await tx.select({ id: issueComments.id, body: issueComments.body, updatedAt: issueComments.updatedAt }).from(issueComments)
        .innerJoin(museMailboxItems, and(eq(museMailboxItems.assignmentId, source.id), eq(museMailboxItems.companyId, source.companyId),
          eq(museMailboxItems.bindingId, binding.id), eq(museMailboxItems.bindingGeneration, binding.generation),
          eq(museMailboxItems.kind, "follow_up"), sql`${museMailboxItems.references}->>'commentId' = ${issueComments.id}::text`))
        .where(and(
        eq(issueComments.companyId, source.companyId), eq(issueComments.issueId, current.issueId),
        inArray(issueComments.id, ids), isNull(issueComments.deletedAt),
        sql`(${issueComments.authorAgentId} is null or ${issueComments.authorAgentId} <> ${source.agentId})`));
      const comments = rows.filter(({ id, body, updatedAt }) => {
        const read = delivered.get(id);
        return read?.body === body && read.updatedAt === updatedAt.toISOString();
      });
      if (!comments.length) return;
      // A plain history read can include unrelated comments. Only discharge inputs
      // that have a durable follow-up notification for this assignment.
      await tx.insert(museMailboxItems).values(comments.map(comment => ({
        companyId: source.companyId, bindingId: binding.id, bindingGeneration: binding.generation,
        assignmentId: source.id, kind: "follow_up" as const, sourceEventId: `muse-follow-up:${source.id}:${comment.id}`,
        references: { assignmentId: source.id, commentId: comment.id, commentUpdatedAt: comment.updatedAt.toISOString(),
          consumed: true, consumedCommentUpdatedAt: comment.updatedAt.toISOString() },
      }))).onConflictDoUpdate({ target: [museMailboxItems.bindingId, museMailboxItems.bindingGeneration, museMailboxItems.sourceEventId],
        set: { references: sql`${museMailboxItems.references} || excluded."references"` } });
      const now = new Date();
      const consumed = new Set(comments.map(comment => comment.id));
      for (const wake of wakes) {
        const queued = queuedCommentIdsFromWakePayload(wake.payload);
        const remaining = queued.filter(id => !consumed.has(id));
        if (!queued.length || remaining.length === queued.length) continue;
        await tx.update(agentWakeupRequests).set({
          ...(remaining.length ? { payload: withQueuedCommentIdsInWakePayload(wake.payload, remaining) }
            : { status: "coalesced", runId: source.runId, finishedAt: now }),
          updatedAt: now,
        }).where(and(eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, source.companyId),
          eq(agentWakeupRequests.status, "deferred_issue_execution")));
      }
    });
  });
}
