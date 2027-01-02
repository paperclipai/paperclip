import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { withExternalAdmissionGuard } from "../modules/external-agents/index.js";
import { and, eq, gt, gte, inArray, isNotNull, isNull, notInArray, or, sql } from "drizzle-orm";
import { dotAgentBindings, dotMailboxItems, dotRunnerAssignments, dotRunnerOperations, agentWakeupRequests, heartbeatRuns, issueAttachments, issueComments, issues, type Db } from "@paperclipai/db";
import { DEFERRED_WAKE_CONTEXT_KEY, queuedCommentIdsFromRunContext } from "../lib/queued-comment-context.js";
import { attentionNeutralWakeupUpdate } from "./attention-live-invalidation.js";
import { queuedCommentIdsFromWakePayload, withQueuedCommentIdsInWakePayload } from "./issue-queued-comment-queue.js";
import { isConversationReset } from "./agent-conversations.js";
import { beforePendingChatResetCondition, currentChatMessageCondition } from "./current-chat-message.js";
import { directHumanCommentCondition } from "./issue-participation.js";

// Keep the persisted Grok key for queued wakes created before Dot shared this path.
export const EXTERNAL_CHAT_FOLLOW_UP_RUN_KEY = "grokChatFollowUpRunId";

type ExternalChatBinding = Pick<typeof dotAgentBindings.$inferSelect,
  "id" | "companyId" | "agentId" | "generation" | "operatorId"
>;

export function plainTextChatComment() {
  return sql<boolean>`${issueComments.schemaBlocks} = '[]'::jsonb
    and ${issueComments.kvLabels} = '{}'::jsonb and ${issueComments.presentation} is null`;
}

export async function unreadExternalChatFeedback(db: Pick<Db, "select">, binding: ExternalChatBinding,
  assignmentId: string, issue: Pick<typeof issues.$inferSelect, "id" | "conversationSessionGeneration">,
  lockComments = false, options?: { commentId?: string; limit?: number }) {
  const commentId = sql`(${dotMailboxItems.references}->>'commentId')`;
  const query = db.select({
    id: issueComments.id,
    body: issueComments.body,
    updatedAt: issueComments.updatedAt,
    plainText: plainTextChatComment(),
  }).from(dotMailboxItems)
    .innerJoin(dotRunnerAssignments, and(eq(dotRunnerAssignments.id, dotMailboxItems.assignmentId),
      eq(dotRunnerAssignments.companyId, binding.companyId), eq(dotRunnerAssignments.bindingId, binding.id)))
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId),
      eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.nativeIssueId, issue.id)))
    .innerJoin(issueComments, and(
      sql`${issueComments.id} = case when ${commentId} ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
        then ${commentId}::uuid end`,
      directChatCommentCondition(binding, issue.id, issue.conversationSessionGeneration),
      beforePendingChatResetCondition(heartbeatRuns.createdAt, heartbeatRuns.id)))
    .where(and(eq(dotMailboxItems.companyId, binding.companyId), eq(dotMailboxItems.bindingId, binding.id),
      eq(dotMailboxItems.bindingGeneration, binding.generation), eq(dotMailboxItems.assignmentId, assignmentId),
      eq(dotMailboxItems.kind, "follow_up"), sql`${dotMailboxItems.references}->>'consumed' is distinct from 'true'`,
      options?.commentId ? eq(issueComments.id, options.commentId) : undefined))
    .orderBy(issueComments.createdAt, dotMailboxItems.id);
  const bounded = options?.limit === undefined ? query : query.limit(options.limit);
  const candidates = await (lockComments ? bounded.for("share", { of: issueComments }) : bounded);
  return candidates.filter(comment => !isConversationReset(comment.body));
}

export async function unreadExternalChatFeedbackIds(db: Pick<Db, "select">, binding: ExternalChatBinding,
  assignmentId: string, issue: Pick<typeof issues.$inferSelect, "id" | "conversationSessionGeneration">) {
  return (await unreadExternalChatFeedback(db, binding, assignmentId, issue)).map(comment => comment.id);
}

export async function unqueuedExternalChatFeedbackIds(db: Pick<Db, "select">, binding: ExternalChatBinding,
  issue: Pick<typeof issues.$inferSelect, "id" | "conversationSessionGeneration">, runCreatedAt: Date) {
  const comments = await db.select({ id: issueComments.id, body: issueComments.body }).from(issueComments).where(and(
    directChatCommentCondition(binding, issue.id, issue.conversationSessionGeneration),
    beforePendingChatResetCondition(runCreatedAt),
    gte(issueComments.createdAt, runCreatedAt), isNotNull(issueComments.clientRequestId),
    sql`not exists (select 1 from ${agentWakeupRequests} where ${agentWakeupRequests.companyId} = ${binding.companyId}
      and ${agentWakeupRequests.idempotencyKey} = 'conversation-comment:' || ${issueComments.id}::text)`,
  ));
  return comments.filter(({ body }) => !isConversationReset(body)).map(({ id }) => id);
}

export async function hasUnqueuedExternalChatFeedback(db: Pick<Db, "select">, binding: ExternalChatBinding,
  issue: Pick<typeof issues.$inferSelect, "id" | "conversationSessionGeneration">, runCreatedAt: Date) {
  return (await unqueuedExternalChatFeedbackIds(db, binding, issue, runCreatedAt)).length > 0;
}

export async function deferRecordedExternalChatReply(tx: Pick<Db, "select" | "update">, binding: ExternalChatBinding,
  assignmentId: string, run: typeof heartbeatRuns.$inferSelect, originalId: string, unreadIds: string[],
  options?: { requireAllUnreadWakes: boolean }) {
  const linked = and(eq(agentWakeupRequests.companyId, binding.companyId), eq(agentWakeupRequests.agentId, binding.agentId),
    eq(agentWakeupRequests.requestedByActorType, "user"), eq(agentWakeupRequests.requestedByActorId, binding.operatorId),
    sql`${agentWakeupRequests.payload}->>'issueId' = ${run.nativeIssueId}`,
    sql`${agentWakeupRequests.payload}->>'dotAssignmentFollowUp' = ${assignmentId}`);
  const pending = and(eq(agentWakeupRequests.status, "deferred_issue_execution"), isNull(agentWakeupRequests.runId));
  const consumed = and(eq(agentWakeupRequests.status, "coalesced"), eq(agentWakeupRequests.runId, run.id));
  const wakes = await tx.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload, runId: agentWakeupRequests.runId })
    .from(agentWakeupRequests).where(and(linked, or(pending, consumed)))
    .orderBy(agentWakeupRequests.createdAt, agentWakeupRequests.id).for("update");
  const pendingWakes = wakes.filter(row => !row.runId);
  if (options?.requireAllUnreadWakes) {
    // The event scanner can publish a mailbox reference before the chat outbox
    // queues its wake. Every unread message must have a durable delivery path.
    const queuedIds = new Set(pendingWakes.flatMap(row => queuedCommentIdsFromWakePayload(row.payload)));
    if (unreadIds.some(id => !queuedIds.has(id))) return false;
  }
  const wake = pendingWakes.find(row => queuedCommentIdsFromWakePayload(row.payload).some(id => unreadIds.includes(id)));
  if (!wake) return false;
  const deferredReplyCommentIds = queuedCommentIdsFromWakePayload(wake.payload).filter(id => unreadIds.includes(id));
  const prior = wakes.filter(row => row.runId === run.id).flatMap(row => queuedCommentIdsFromWakePayload(row.payload));
  const ids = [...new Set([...queuedCommentIdsFromRunContext(run.contextSnapshot), originalId,
    ...prior, ...queuedCommentIdsFromWakePayload(wake.payload)])];
  await tx.update(agentWakeupRequests).set(attentionNeutralWakeupUpdate({
    payload: withQueuedCommentIdsInWakePayload(wake.payload, ids), updatedAt: new Date(),
  })).where(and(eq(agentWakeupRequests.id, wake.id), linked, pending));
  const context = { skipIssueComment: true, deferredReplyWakeId: wake.id, deferredReplyCommentIds };
  await tx.update(heartbeatRuns).set({
    contextSnapshot: sql`${heartbeatRuns.contextSnapshot} || ${JSON.stringify(context)}::jsonb`,
  }).where(and(eq(heartbeatRuns.id, run.id), eq(heartbeatRuns.companyId, binding.companyId),
    eq(heartbeatRuns.agentId, binding.agentId), eq(heartbeatRuns.status, "running")));
  return true;
}

export function directChatCommentCondition(binding: Pick<ExternalChatBinding, "companyId" | "operatorId">,
  issueId: string, generation: number) {
  return and(eq(issueComments.companyId, binding.companyId), eq(issueComments.issueId, issueId),
    eq(issueComments.authorUserId, binding.operatorId), eq(issueComments.origin, "comment"),
    isNull(issueComments.deletedAt), isNull(issueComments.derivedCreatedByRunId), isNull(issueComments.onBehalfOfUserId),
    currentChatMessageCondition(generation),
    directHumanCommentCondition({ scopedIssueIds: [issueId] }),
    sql`not exists (select 1 from ${issueAttachments} where ${issueAttachments.companyId} = ${binding.companyId}
      and ${issueAttachments.issueId} = ${issueId} and ${issueAttachments.issueCommentId} = ${issueComments.id})`);
}

/** Link ordinary chat sends admitted before an assignment could receive feedback.
 * Run before the inbox takes its cursor lock. The pending wake still owns delivery
 * until an accepted, successful history receipt returns the exact comment. */
export async function publishDeferredChatFeedback(db: Db, binding: ExternalChatBinding,
  provider: typeof dotAgentBindings.$inferSelect.providerKind, authorize: (database: Db, assignmentId: string) => Promise<boolean>,
  assignmentId?: string,
): Promise<void> {
  const pending = and(eq(agentWakeupRequests.companyId, binding.companyId), eq(agentWakeupRequests.agentId, binding.agentId),
    eq(agentWakeupRequests.requestedByActorType, "user"), eq(agentWakeupRequests.requestedByActorId, binding.operatorId),
    eq(agentWakeupRequests.source, "on_demand"), eq(agentWakeupRequests.triggerDetail, "manual"),
    eq(agentWakeupRequests.reason, "issue_execution_deferred"), eq(agentWakeupRequests.status, "deferred_issue_execution"),
    isNull(agentWakeupRequests.runId), sql`${agentWakeupRequests.payload}->>'dotAssignmentFollowUp' is null`);
  const liveAssignment = and(eq(dotRunnerAssignments.companyId, binding.companyId), eq(dotRunnerAssignments.agentId, binding.agentId),
    eq(dotRunnerAssignments.bindingId, binding.id), eq(dotRunnerAssignments.bindingGeneration, binding.generation),
    assignmentId === undefined ? undefined : eq(dotRunnerAssignments.id, assignmentId),
    inArray(dotRunnerAssignments.status, ["offered", "accepted"]), gt(dotRunnerAssignments.expiresAt, new Date()));
  const savedRunId = sql`${agentWakeupRequests.payload}->>${EXTERNAL_CHAT_FOLLOW_UP_RUN_KEY}::text`;
  const candidates = await db.select({ wakeId: agentWakeupRequests.id, assignmentId: dotRunnerAssignments.id,
    runId: heartbeatRuns.id, issueId: issues.id }).from(agentWakeupRequests)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.agentId, binding.agentId),
      eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
      sql`${heartbeatRuns.id} = case when (${savedRunId}) ~ '^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$'
        then (${savedRunId})::uuid end`))
    .innerJoin(dotRunnerAssignments, and(eq(dotRunnerAssignments.runId, heartbeatRuns.id), liveAssignment))
    .innerJoin(issues, and(eq(issues.companyId, binding.companyId), eq(issues.id, heartbeatRuns.nativeIssueId),
      eq(issues.executionRunId, heartbeatRuns.id), eq(issues.conversationAgentId, binding.agentId),
      eq(issues.conversationUserId, binding.operatorId)))
    .where(pending).orderBy(agentWakeupRequests.createdAt, agentWakeupRequests.id).limit(50);
  const target = candidates[0];
  if (!target) return;

  await db.transaction(async tx => {
    const [issue] = await tx.select({ generation: issues.conversationSessionGeneration }).from(issues).where(and(
      eq(issues.id, target.issueId), eq(issues.companyId, binding.companyId), eq(issues.executionRunId, target.runId),
      eq(issues.conversationAgentId, binding.agentId), eq(issues.conversationUserId, binding.operatorId))).for("update");
    if (!issue) return;
    const wakeIds = candidates.filter(row => row.assignmentId === target.assignmentId).map(row => row.wakeId);
    const wakes = await tx.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload,
      idempotencyKey: agentWakeupRequests.idempotencyKey }).from(agentWakeupRequests)
      .where(and(pending, inArray(agentWakeupRequests.id, wakeIds),
        sql`(${savedRunId}) = ${target.runId}`))
      .orderBy(agentWakeupRequests.createdAt, agentWakeupRequests.id).for("update");
    if (!wakes.length) return;
    const [run] = await tx.select({ snapshot: heartbeatRuns.contextSnapshot, createdAt: heartbeatRuns.createdAt }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.id, target.runId), eq(heartbeatRuns.companyId, binding.companyId), eq(heartbeatRuns.agentId, binding.agentId),
      eq(heartbeatRuns.nativeIssueId, target.issueId), eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
      eq(heartbeatRuns.driverKind, `${provider}_mcp`))).for("update");
    if (!run || run.snapshot?.conversationSessionGeneration !== issue.generation) return;
    const sourceIds = new Set(queuedCommentIdsFromRunContext(run.snapshot));
    const items = wakes.flatMap(wake => {
      const [commentId, ...others] = queuedCommentIdsFromWakePayload(wake.payload);
      const context = wake.payload?.[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown> | undefined;
      return commentId && !others.length && !sourceIds.has(commentId) && wake.idempotencyKey === `conversation-comment:${commentId}` &&
        wake.payload?.issueId === target.issueId && wake.payload.commentId === commentId && context?.source === "issue.comment" &&
        (context.conversationSessionGeneration === undefined || context.conversationSessionGeneration === issue.generation) &&
        !context.conversationReset && !context.forceFreshSession &&
        !context.interactionId && !wake.payload.interactionId && !wake.payload.executionWait
        ? [{ wakeId: wake.id, commentId }] : [];
    });
    if (!items.length) return;
    await withExternalAdmissionGuard(tx, binding.companyId, binding.agentId, async () => {
      const [currentBinding] = await tx.select({ id: dotAgentBindings.id }).from(dotAgentBindings).where(and(
        eq(dotAgentBindings.id, binding.id), eq(dotAgentBindings.companyId, binding.companyId), eq(dotAgentBindings.agentId, binding.agentId),
        eq(dotAgentBindings.generation, binding.generation), eq(dotAgentBindings.operatorId, binding.operatorId),
        eq(dotAgentBindings.providerKind, provider), eq(dotAgentBindings.status, "ready"), isNull(dotAgentBindings.revokedAt))).for("update");
      const [assignment] = currentBinding ? await tx.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments).where(and(
        liveAssignment, eq(dotRunnerAssignments.id, target.assignmentId),
        or(eq(dotRunnerAssignments.status, "accepted"), gt(dotRunnerAssignments.acceptBy, new Date())))) : [];
      if (!assignment || !await authorize(tx as unknown as Db, assignment.id)) return;
      const comments = await tx.select({ id: issueComments.id, body: issueComments.body }).from(issueComments).where(and(
        inArray(issueComments.id, items.map(item => item.commentId)), directChatCommentCondition(binding, target.issueId, issue.generation),
        beforePendingChatResetCondition(run.createdAt)));
      const eligible = new Set(comments.filter(comment => !isConversationReset(comment.body)).map(comment => comment.id));
      const linked = items.filter(item => eligible.has(item.commentId));
      if (!linked.length) return;
      await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${binding.id}`);
      await tx.insert(dotMailboxItems).values(linked.map(({ commentId }) => ({
        companyId: binding.companyId, bindingId: binding.id, bindingGeneration: binding.generation,
        assignmentId: assignment.id, kind: "follow_up" as const, sourceEventId: `dot-follow-up:${assignment.id}:${commentId}`,
        references: { assignmentId: assignment.id, commentId },
      }))).onConflictDoNothing();
      await tx.update(agentWakeupRequests).set(attentionNeutralWakeupUpdate({
        payload: sql`${agentWakeupRequests.payload} || ${JSON.stringify({ dotAssignmentFollowUp: assignment.id })}::jsonb`,
        updatedAt: new Date(),
      })).where(and(pending, inArray(agentWakeupRequests.id, linked.map(item => item.wakeId))));
    });
  });
}

export function publishDeferredGrokChatFeedback(db: Db, binding: ExternalChatBinding,
  authorize: (database: Db, assignmentId: string) => Promise<boolean>, assignmentId?: string) {
  return publishDeferredChatFeedback(db, binding, "grok_bot", authorize, assignmentId);
}

/** Call inside the issue admission transaction, while its execution lock is held.
 * The caller preserves explicit fresh-session and durable actor receipt policy.
 */
export async function publishActiveDotComment(db: Db, input: {
  companyId: string; agentId: string; bindingId: string;
  runId: string; issueId: string; commentId: string;
}): Promise<false | { assignmentId: string; consumed: boolean }> {
  // Mailbox writers and cursor readers share the binding lock. An event is a
  // reference to task input; it never grants tools or steers the provider.
  const [binding] = await db.select().from(dotAgentBindings).where(and(
    eq(dotAgentBindings.id, input.bindingId), eq(dotAgentBindings.companyId, input.companyId),
    eq(dotAgentBindings.agentId, input.agentId), eq(dotAgentBindings.status, "ready"),
    isNull(dotAgentBindings.revokedAt))).for("update");
  if (!binding) return false;
  const [assignment] = await db.select({ id: dotRunnerAssignments.id }).from(dotRunnerAssignments)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId),
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
      eq(heartbeatRuns.nativeIssueId, input.issueId), eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.runtimeMode, "native"), sql`${heartbeatRuns.nativeSessionId}::text = ${dotRunnerAssignments.normalizedSessionId}`))
    .innerJoin(issueComments, and(eq(issueComments.id, input.commentId),
      eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId), isNull(issueComments.deletedAt),
      gte(issueComments.createdAt, dotRunnerAssignments.createdAt),
      beforePendingChatResetCondition(heartbeatRuns.createdAt, heartbeatRuns.id),
      sql`(${issueComments.authorAgentId} is null or ${issueComments.authorAgentId} <> ${input.agentId})`))
    .where(and(eq(dotRunnerAssignments.companyId, input.companyId), eq(dotRunnerAssignments.agentId, input.agentId),
      eq(dotRunnerAssignments.bindingId, binding.id), eq(dotRunnerAssignments.bindingGeneration, binding.generation),
      eq(dotRunnerAssignments.runId, input.runId), eq(dotRunnerAssignments.status, "accepted"),
      gt(dotRunnerAssignments.expiresAt, new Date()))).limit(1);
  if (!assignment) return false;
  // Same key as the event scanner: either path may discover the comment first.
  await notifyDeliveryWork(db, DELIVERY_QUEUES.dotEvents, `binding:${binding.id}`);
  await db.insert(dotMailboxItems).values({ companyId: input.companyId, bindingId: binding.id,
    bindingGeneration: binding.generation, assignmentId: assignment.id, kind: "follow_up",
    sourceEventId: `dot-follow-up:${assignment.id}:${input.commentId}`,
    references: { assignmentId: assignment.id, commentId: input.commentId } }).onConflictDoNothing();
  const [item] = await db.select({ references: dotMailboxItems.references }).from(dotMailboxItems).where(and(
    eq(dotMailboxItems.bindingId, binding.id), eq(dotMailboxItems.bindingGeneration, binding.generation),
    eq(dotMailboxItems.sourceEventId, `dot-follow-up:${assignment.id}:${input.commentId}`)));
  // The Grok dispatcher observes this committed mailbox entry. Notification
  // uncertainty must not roll back the comment's durable deferred wake.
  return { assignmentId: assignment.id, consumed: item?.references.consumed === true };
}

type DbTransaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type FollowUpAssignment = Pick<typeof dotRunnerAssignments.$inferSelect, "id" | "companyId" | "agentId" | "runId">;

function lockDeferredDotWakes(tx: DbTransaction, assignment: FollowUpAssignment) {
  return tx.select().from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, assignment.companyId), eq(agentWakeupRequests.agentId, assignment.agentId),
    isNull(agentWakeupRequests.runId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
    sql`${agentWakeupRequests.payload}->>'dotAssignmentFollowUp' = ${assignment.id}`))
    .orderBy(agentWakeupRequests.createdAt, agentWakeupRequests.id).for("update");
}

async function consumeDotFollowUpComments(tx: DbTransaction, binding: ExternalChatBinding,
  assignment: FollowUpAssignment, wakes: ReadonlyArray<typeof agentWakeupRequests.$inferSelect>, ids: readonly string[]) {
  if (!ids.length) return;
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.dotEvents, `binding:${binding.id}`);
  await tx.insert(dotMailboxItems).values(ids.map(id => ({
    companyId: assignment.companyId, bindingId: binding.id, bindingGeneration: binding.generation,
    assignmentId: assignment.id, kind: "follow_up" as const, sourceEventId: `dot-follow-up:${assignment.id}:${id}`,
    references: { assignmentId: assignment.id, commentId: id, consumed: true },
  }))).onConflictDoUpdate({ target: [dotMailboxItems.bindingId, dotMailboxItems.bindingGeneration, dotMailboxItems.sourceEventId],
    set: { references: sql`${dotMailboxItems.references} || '{"consumed":true}'::jsonb` } });
  const now = new Date();
  const consumed = new Set(ids);
  for (const wake of wakes) {
    const queued = queuedCommentIdsFromWakePayload(wake.payload);
    const remaining = queued.filter(id => !consumed.has(id));
    if (remaining.length === queued.length) continue;
    await tx.update(agentWakeupRequests).set(
      remaining.length
        ? attentionNeutralWakeupUpdate({
            payload: withQueuedCommentIdsInWakePayload(wake.payload, remaining),
            updatedAt: now,
          })
        : { status: "coalesced", runId: assignment.runId, finishedAt: now, updatedAt: now },
    ).where(and(eq(agentWakeupRequests.id, wake.id), eq(agentWakeupRequests.companyId, assignment.companyId),
      eq(agentWakeupRequests.status, "deferred_issue_execution")));
  }
}

export async function acknowledgeExternalChatFeedback(tx: DbTransaction, binding: ExternalChatBinding,
  assignment: FollowUpAssignment, ids: readonly string[]) {
  await consumeDotFollowUpComments(tx, binding, assignment, await lockDeferredDotWakes(tx, assignment), ids);
}

/** A successful history receipt exposes exact comment IDs to Dot. Merely
 * writing a mailbox item, delivering its webhook, or reading its reference
 * does not consume a comment. Keep its wake deferred until this boundary.
 */
export async function consumeDotHistoryReceipt(db: Db, operation: typeof dotRunnerOperations.$inferSelect): Promise<void> {
  const input = operation.command.input as Record<string, unknown> | undefined;
  const result = operation.outcome?.result as { comments?: Array<{ id?: unknown; body?: unknown; updatedAt?: unknown }> } | undefined;
  if (operation.status !== "completed" || operation.command.action !== "tool" || input?.name !== "get_task_history"
      || operation.outcome?.status !== "completed" || operation.outcome?.isError === true || !Array.isArray(result?.comments)) return;
  const receiptComments = result.comments;
  const ids = receiptComments.flatMap(comment => typeof comment?.id === "string" ? [comment.id] : []);
  if (!ids.length) return;
  await db.transaction(async tx => {
    const [source] = await tx.select().from(dotRunnerAssignments).where(and(
      eq(dotRunnerAssignments.id, operation.assignmentId), eq(dotRunnerAssignments.companyId, operation.companyId)));
    if (!source) return;
    const [run] = await tx.select({ issueId: heartbeatRuns.nativeIssueId, createdAt: heartbeatRuns.createdAt })
      .from(heartbeatRuns).where(eq(heartbeatRuns.id, source.runId));
    if (!run?.issueId) return;
    // Match queue ownership order before touching any binding or deferred wake.
    const [issue] = await tx.select({ generation: issues.conversationSessionGeneration,
      conversationAgentId: issues.conversationAgentId, conversationUserId: issues.conversationUserId,
      executionRunId: issues.executionRunId }).from(issues).where(and(
      eq(issues.id,run.issueId),eq(issues.companyId,source.companyId))).for("update");
    const wakes = await lockDeferredDotWakes(tx, source);
    const [activeRun] = await tx.select({ snapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id,source.runId)).for("update");
    return withExternalAdmissionGuard(tx,source.companyId,source.agentId,async()=>{
    const [binding] = await tx.select().from(dotAgentBindings).where(and(
      eq(dotAgentBindings.id, source.bindingId), eq(dotAgentBindings.companyId, source.companyId),
      eq(dotAgentBindings.agentId, source.agentId), eq(dotAgentBindings.generation, source.bindingGeneration),
      eq(dotAgentBindings.status, "ready"), isNull(dotAgentBindings.revokedAt))).for("update");
    if (!binding) return;
    const [current] = await tx.select({ issueId: heartbeatRuns.nativeIssueId })
      .from(dotRunnerAssignments).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, dotRunnerAssignments.runId),
        eq(heartbeatRuns.companyId, source.companyId), eq(heartbeatRuns.agentId, source.agentId),
        eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
        sql`${heartbeatRuns.nativeSessionId}::text = ${dotRunnerAssignments.normalizedSessionId}`))
      .where(and(eq(dotRunnerAssignments.id, source.id), eq(dotRunnerAssignments.status, "accepted"),
        gt(dotRunnerAssignments.expiresAt, new Date())));
    if (!current?.issueId) return; // A receipt read after completion cannot eat queued work.
    const linkedIds = [...new Set(wakes.filter(wake => wake.payload?.[EXTERNAL_CHAT_FOLLOW_UP_RUN_KEY] === source.runId)
      .flatMap(wake => queuedCommentIdsFromWakePayload(wake.payload)))];
    const directChat = issue?.conversationAgentId === binding.agentId && issue.conversationUserId === binding.operatorId &&
      issue.executionRunId === source.runId && activeRun?.snapshot?.conversationSessionGeneration === issue.generation;
    const legacyFeedback = and(gte(issueComments.createdAt, source.createdAt),
      linkedIds.length ? notInArray(issueComments.id, linkedIds) : undefined);
    const feedback = directChat
      ? and(or(legacyFeedback, linkedIds.length ? inArray(issueComments.id, linkedIds) : undefined),
        directChatCommentCondition(binding, current.issueId, issue.generation))
      : legacyFeedback;
    const candidates = await tx.select({ id: issueComments.id,
      body: directChat ? issueComments.body : sql<null>`null`,
      updatedAt: directChat ? issueComments.updatedAt : sql<null>`null`,
    }).from(issueComments).where(and(
      eq(issueComments.companyId, source.companyId), eq(issueComments.issueId, current.issueId),
      inArray(issueComments.id, ids), isNull(issueComments.deletedAt), feedback,
      beforePendingChatResetCondition(run.createdAt),
      sql`(${issueComments.authorAgentId} is null or ${issueComments.authorAgentId} <> ${source.agentId})`));
    const delivered = new Map(receiptComments.map(comment => [comment?.id, comment]));
    const comments = candidates.filter(comment => {
      if (!directChat) return true;
      const read = delivered.get(comment.id);
      if (comment.body === null || read?.body !== comment.body || !comment.updatedAt || isConversationReset(comment.body)) return false;
      const readRevision = typeof read.updatedAt === "string" ? Date.parse(read.updatedAt) : NaN;
      return Number.isFinite(readRevision) ? readRevision === comment.updatedAt.getTime() : comment.updatedAt <= operation.createdAt;
    });
    // Materialize consumption even if the comment wake has not yet been admitted.
    await consumeDotFollowUpComments(tx, binding, source, wakes, comments.map(comment => comment.id));
    });
  });
}
