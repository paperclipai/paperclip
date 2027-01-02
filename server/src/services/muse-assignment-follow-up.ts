import { createHash } from "node:crypto";
import type { ExternalAdmissionTransaction } from "../modules/external-agents/index.js";
import { and, asc, eq, exists, getTableColumns, gt, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { museAgentBindings, museMailboxItems, museRunnerAssignments, museRunnerOperations, agentWakeupRequests, heartbeatRuns, issueComments, issues, nativeRunFinalizations, nativeRunResults, type Db } from "@paperclipai/db";
import { MUSE_TASK_ACCESS_CLIENT_VERSION, type MuseCommand } from "@paperclipai/shared";
import { inUuidArray, isCanonicalUuid, textAsUuid, uuidArrayParam } from "../database-id-filter.js";
import { conflict, forbidden } from "../errors.js";
import { DEFERRED_WAKE_CONTEXT_KEY, queuedCommentIdsFromRunContext } from "../lib/queued-comment-context.js";
import { externalOperationDigest } from "../vendor/paperclip-runner/index.js";
import { attentionNeutralWakeupUpdate } from "./attention-live-invalidation.js";
import { beforePendingChatResetCondition, currentChatMessageCondition } from "./current-chat-message.js";
import { directHumanCommentCondition } from "./issue-participation.js";
import { queuedCommentIdsFromWakePayload, withQueuedCommentIdsInWakePayload } from "./issue-queued-comment-queue.js";

export const MUSE_CHAT_FOLLOW_UP_RUN_KEY = "museChatFollowUpRunId";
export const MUSE_FEEDBACK_REQUIRED = "muse_feedback_required";
const MUSE_FEEDBACK_BATCH_LIMIT = 50;

function museCommentBy(owner: string | typeof issues.conversationUserId) {
  return and(eq(issueComments.authorUserId, owner), isNull(issueComments.authorAgentId),
    eq(issueComments.origin, "comment"), isNull(issueComments.derivedCreatedByRunId), isNull(issueComments.onBehalfOfUserId));
}

function museChatSession(generation: number | typeof issues.conversationSessionGeneration, run?: { id: string; createdAt: Date }) {
  return and(directHumanCommentCondition(), currentChatMessageCondition(generation),
    beforePendingChatResetCondition(run?.createdAt ?? heartbeatRuns.createdAt, run ? sql`${run.id}::uuid` : heartbeatRuns.id));
}

function matchingChatTurn(generation: number | typeof issues.conversationSessionGeneration = issues.conversationSessionGeneration) {
  return sql`${heartbeatRuns.contextSnapshot}->'conversationSessionGeneration' = to_jsonb(${generation}::integer)`;
}

function currentMuseFeedback() {
  return or(isNull(issues.conversationAgentId), and(
    eq(issues.conversationAgentId, heartbeatRuns.agentId), matchingChatTurn(),
    museCommentBy(issues.conversationUserId), museChatSession(issues.conversationSessionGeneration)));
}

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
  const [assignment] = await db.select({ id: museRunnerAssignments.id, updatedAt: issueComments.updatedAt,
    bodyDigest: sql<string>`encode(sha256(convert_to(${issueComments.body}, 'UTF8')), 'hex')`,
  }).from(museRunnerAssignments)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, museRunnerAssignments.runId),
      eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
      eq(heartbeatRuns.nativeIssueId, input.issueId), eq(heartbeatRuns.status, "running"),
      eq(heartbeatRuns.runtimeMode, "native"), eq(heartbeatRuns.nativeSessionId, textAsUuid(museRunnerAssignments.normalizedSessionId))))
    .innerJoin(issues, and(eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, input.companyId)))
    .innerJoin(issueComments, and(eq(issueComments.id, input.commentId),
      eq(issueComments.companyId, input.companyId), eq(issueComments.issueId, input.issueId), isNull(issueComments.deletedAt),
      currentMuseFeedback(),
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
  const digest = item?.references.consumedCommentBodySha256;
  const consumed = revision === undefined ? item?.references.consumed === true
    : revision === assignment.updatedAt.toISOString() && (digest === undefined || digest === assignment.bodyDigest);
  return { assignmentId: assignment.id, consumed };
}

/** Reconcile a plain comment wake that first reached the queue after its Muse
 * assignment released the task. The caller holds the task lock. A later read
 * cannot attest inclusion in an already proposed completion report. */
export async function findReleasedMuseCorrection(db: Pick<Db, "select">, input: {
  companyId: string; agentId: string; bindingId: string; issueId: string; commentId: string; authorId: string;
  conversationGeneration?: number;
}) {
  const refs = museMailboxItems.references;
  const consumedAt = sql`(${refs}->>'consumedAt')::timestamptz`;
  const acceptedProposal = db.select({ id: museRunnerOperations.id }).from(museRunnerOperations).where(and(
    eq(museRunnerOperations.assignmentId, museRunnerAssignments.id), eq(museRunnerOperations.companyId, input.companyId),
    eq(museRunnerOperations.status, "settled"), gt(museRunnerOperations.createdAt, consumedAt),
    sql`${museRunnerOperations.command}->>'action' = 'tool'`,
    sql`${museRunnerOperations.command}#>>'{input,name}' = 'paperclip_finish'`,
    sql`${museRunnerOperations.outcome}->>'status' = 'completed'`,
    sql`${museRunnerOperations.outcome}->>'isError' = 'false'`,
    sql`jsonb_typeof(${museRunnerOperations.outcome}#>'{result,completionReport}') = 'object'`));
  const [match] = await db.select({ runId: heartbeatRuns.id, assignmentId: museRunnerAssignments.id }).from(issueComments)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.agentId, input.agentId),
      eq(heartbeatRuns.nativeIssueId, input.issueId), eq(heartbeatRuns.runtimeMode, "native"),
      eq(heartbeatRuns.driverKind, "muse_external"), eq(heartbeatRuns.status, "succeeded"),
      lte(heartbeatRuns.startedAt, issueComments.createdAt), gte(heartbeatRuns.finishedAt, issueComments.createdAt)))
    .innerJoin(museRunnerAssignments, and(eq(museRunnerAssignments.runId, heartbeatRuns.id),
      eq(museRunnerAssignments.companyId, input.companyId), eq(museRunnerAssignments.agentId, input.agentId),
      eq(museRunnerAssignments.bindingId, input.bindingId), eq(museRunnerAssignments.status, "settled"),
      isNotNull(museRunnerAssignments.acceptedResultAt), gte(issueComments.createdAt, museRunnerAssignments.createdAt)))
    .innerJoin(museAgentBindings, and(eq(museAgentBindings.id, input.bindingId), eq(museAgentBindings.companyId, input.companyId),
      eq(museAgentBindings.agentId, input.agentId), eq(museAgentBindings.generation, museRunnerAssignments.bindingGeneration),
      eq(museAgentBindings.status, "ready"), isNull(museAgentBindings.revokedAt)))
    .innerJoin(museMailboxItems, and(eq(museMailboxItems.bindingId, input.bindingId),
      eq(museMailboxItems.bindingGeneration, museRunnerAssignments.bindingGeneration),
      eq(museMailboxItems.companyId, input.companyId), eq(museMailboxItems.assignmentId, museRunnerAssignments.id),
      eq(museMailboxItems.kind, "follow_up"),
      eq(museMailboxItems.sourceEventId, sql`concat('muse-follow-up:', ${museRunnerAssignments.id}, ':', ${input.commentId}::uuid)`)))
    .innerJoin(nativeRunFinalizations, and(eq(nativeRunFinalizations.runId, heartbeatRuns.id),
      eq(nativeRunFinalizations.companyId, input.companyId), eq(nativeRunFinalizations.issueId, input.issueId)))
    .innerJoin(nativeRunResults, and(eq(nativeRunResults.id, nativeRunFinalizations.resultId),
      eq(nativeRunResults.runId, heartbeatRuns.id), eq(nativeRunResults.companyId, input.companyId),
      eq(nativeRunResults.issueId, input.issueId), eq(nativeRunResults.turnId, museRunnerAssignments.turnId),
      eq(nativeRunResults.schemaStatus, "accepted"), gt(nativeRunResults.createdAt, consumedAt)))
    .where(and(eq(issueComments.id, input.commentId), eq(issueComments.companyId, input.companyId),
      eq(issueComments.issueId, input.issueId), isNull(issueComments.deletedAt), museCommentBy(input.authorId),
      input.conversationGeneration === undefined ? undefined : and(
        matchingChatTurn(input.conversationGeneration), museChatSession(input.conversationGeneration)),
      eq(issueComments.id, textAsUuid(sql`${refs}->>'commentId'`)),
      sql`${refs}->>'consumed' = 'true'`,
      sql`(${refs}->>'consumedCommentUpdatedAt')::timestamptz = date_trunc('milliseconds', ${issueComments.updatedAt})`,
      sql`${refs}->>'consumedCommentBodySha256' = encode(sha256(convert_to(${issueComments.body}, 'UTF8')), 'hex')`,
      exists(acceptedProposal)))
    .orderBy(asc(heartbeatRuns.finishedAt), asc(heartbeatRuns.id)).limit(1).for("share", { of: issueComments });
  return match;
}

/** Link operator chat sends that were deferred before Runner produced its offer.
 * The caller holds the issue, run, admission, and binding locks. Every send keeps
 * its own outbox receipt and can still run later if no history receipt reads it. */
export async function publishDeferredMuseChatFeedback(db: Pick<Db, "select" | "execute" | "update">,
  binding: Pick<typeof museAgentBindings.$inferSelect, "id" | "companyId" | "agentId" | "generation" | "operatorId">,
  assignment: Pick<typeof museRunnerAssignments.$inferSelect, "id" | "runId">) {
  const [issue] = await db.select({ id: issues.id, generation: issues.conversationSessionGeneration,
    runCreatedAt: heartbeatRuns.createdAt, snapshot: heartbeatRuns.contextSnapshot }).from(issues)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, issues.executionRunId), eq(heartbeatRuns.companyId, issues.companyId),
      eq(heartbeatRuns.nativeIssueId, issues.id), eq(heartbeatRuns.agentId, binding.agentId), matchingChatTurn()))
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
  const sourceIds = new Set([...queuedCommentIdsFromRunContext(issue.snapshot),
    issue.snapshot?.wakeCommentId, issue.snapshot?.commentId]);
  const byComment = new Map(wakes.flatMap(wake => {
    const [id, ...others] = queuedCommentIdsFromWakePayload(wake.payload);
    const context = wake.payload?.[DEFERRED_WAKE_CONTEXT_KEY] as Record<string, unknown> | undefined;
    return id && isCanonicalUuid(id) && !others.length && !sourceIds.has(id) && wake.idempotencyKey === `conversation-comment:${id}` &&
      (context?.conversationSessionGeneration === undefined || context.conversationSessionGeneration === issue.generation) &&
      !context?.conversationReset && !context?.forceFreshSession ? [[id, wake.id] as const] : [];
  }));
  if (!byComment.size) return;
  const comments = await db.select({ id: issueComments.id, updatedAt: issueComments.updatedAt }).from(issueComments)
    .where(and(eq(issueComments.companyId, binding.companyId), eq(issueComments.issueId, issue.id),
      inUuidArray(issueComments.id, [...byComment.keys()]), isNull(issueComments.deletedAt),
      museCommentBy(binding.operatorId), museChatSession(issue.generation, { id: assignment.runId, createdAt: issue.runCreatedAt })))
    .orderBy(asc(issueComments.createdAt), asc(issueComments.id));
  if (!comments.length) return;
  await db.execute(sql`
    insert into ${museMailboxItems} (company_id, binding_id, binding_generation, assignment_id, kind, source_event_id, "references")
    select ${binding.companyId}::uuid, ${binding.id}::uuid, ${binding.generation}::integer, ${assignment.id}::uuid, 'follow_up',
      concat('muse-follow-up:', ${assignment.id}::uuid, ':', comment.id),
      jsonb_build_object('assignmentId', ${assignment.id}::uuid, 'commentId', comment.id, 'commentUpdatedAt', comment.revision)
    from unnest(${uuidArrayParam(comments.map(comment => comment.id))},
      ${sql.param(comments.map(comment => comment.updatedAt.toISOString()))}::text[]) as comment(id, revision)
    on conflict do nothing`);
  await db.update(agentWakeupRequests).set(attentionNeutralWakeupUpdate({
    payload: sql`${agentWakeupRequests.payload} || ${JSON.stringify({ museAssignmentFollowUp: assignment.id })}::jsonb`,
    updatedAt: new Date(),
  })).where(and(pending, inUuidArray(agentWakeupRequests.id, comments.map(comment => byComment.get(comment.id)!))));
}

/** A cursor advances delivery only. It cannot discharge an unread revision.
 * Callers checking a report precondition hold the issue and admission locks. */
export async function unreadMuseFeedback(db: Pick<Db, "select">, assignment: Pick<typeof museRunnerAssignments.$inferSelect,
  "id" | "companyId" | "bindingId" | "bindingGeneration" | "runId">) {
  const rows = await db.select({ commentId: issueComments.id, updatedAt: issueComments.updatedAt }).from(museMailboxItems)
    .innerJoin(heartbeatRuns, and(eq(heartbeatRuns.id, assignment.runId), eq(heartbeatRuns.companyId, assignment.companyId)))
    .innerJoin(issues, and(eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, assignment.companyId)))
    .innerJoin(issueComments, and(eq(issueComments.companyId, assignment.companyId),
      eq(issueComments.issueId, heartbeatRuns.nativeIssueId), isNull(issueComments.deletedAt),
      eq(issueComments.id, textAsUuid(sql`${museMailboxItems.references}->>'commentId'`))))
    .where(and(eq(museMailboxItems.companyId, assignment.companyId), eq(museMailboxItems.bindingId, assignment.bindingId),
      eq(museMailboxItems.bindingGeneration, assignment.bindingGeneration), eq(museMailboxItems.assignmentId, assignment.id),
      eq(museMailboxItems.kind, "follow_up"),
      or(sql`(${matchingChatTurn()}) is not true`, currentMuseFeedback()),
      sql`case when ${museMailboxItems.references}->>'consumedCommentUpdatedAt' is not null
        then (${museMailboxItems.references}->>'consumedCommentUpdatedAt')::timestamptz is distinct from date_trunc('milliseconds', ${issueComments.updatedAt})
          or (${museMailboxItems.references}->>'consumedCommentBodySha256' is not null
            and ${museMailboxItems.references}->>'consumedCommentBodySha256' <> encode(sha256(convert_to(${issueComments.body}, 'UTF8')), 'hex'))
        else ${museMailboxItems.references}->>'consumed' is distinct from 'true' end`))
    .orderBy(asc(museMailboxItems.id)).limit(MUSE_FEEDBACK_BATCH_LIMIT);
  return rows.map(({ commentId, updatedAt }) => ({ commentId, commentUpdatedAt: updatedAt.toISOString() }));
}

/** Runner calls this before accepting a proposed report on the native turn.
 * Feedback committed after this boundary stays queued for subsequent work. */
export async function assertMuseReportFeedbackRead(db: Db, scope: {
  companyId: string; agentId: string; bindingId: string; bindingGeneration: number; runId: string;
}) {
  // The external agent broker also calls this service. Load its public
  // admission helpers at runtime to avoid initializing the broker here.
  const { withExternalExecutionAdmission } = await import("../modules/external-agents/index.js");
  await db.transaction(tx => withExternalExecutionAdmission(tx, scope.companyId, scope.agentId, scope.runId, async () => {
    const [assignment] = await tx.select({ id: museRunnerAssignments.id, clientVersion: museAgentBindings.clientVersion })
      .from(museRunnerAssignments).innerJoin(museAgentBindings, and(
        eq(museAgentBindings.id, museRunnerAssignments.bindingId), eq(museAgentBindings.generation, museRunnerAssignments.bindingGeneration),
        eq(museAgentBindings.companyId, museRunnerAssignments.companyId), eq(museAgentBindings.agentId, museRunnerAssignments.agentId)))
      .where(and(
      eq(museRunnerAssignments.runId, scope.runId), eq(museRunnerAssignments.agentId, scope.agentId),
      eq(museRunnerAssignments.companyId, scope.companyId), eq(museRunnerAssignments.bindingId, scope.bindingId),
      eq(museRunnerAssignments.bindingGeneration, scope.bindingGeneration), eq(museRunnerAssignments.status, "accepted"),
      gt(museRunnerAssignments.expiresAt, new Date())));
    if (!assignment) throw new Error("The current Muse assignment cannot accept a completion report.");
    if (assignment.clientVersion === MUSE_TASK_ACCESS_CLIENT_VERSION &&
        (await unreadMuseFeedback(tx, { ...scope, id: assignment.id })).length) throw new Error(MUSE_FEEDBACK_REQUIRED);
  }));
}

type FeedbackScope = Pick<typeof museRunnerAssignments.$inferSelect,
  "id" | "companyId" | "agentId" | "bindingId" | "bindingGeneration" | "runId">;
type FeedbackConfirmation = Extract<MuseCommand, { command: "feedback.consume" }>;
type FeedbackReference = FeedbackConfirmation["comments"][number];
type FeedbackState = {
  binding: typeof museAgentBindings.$inferSelect;
  assignment: Omit<typeof museRunnerAssignments.$inferSelect, "projection">;
  issueId: string;
  wakes: Array<Pick<typeof agentWakeupRequests.$inferSelect, "id" | "payload">>;
};

async function withFeedbackState<T>(db: Db, source: FeedbackScope, commentIds: string[],
  handle: (tx: ExternalAdmissionTransaction, state: FeedbackState) => Promise<T>): Promise<T | undefined> {
  const { withExternalAdmissionGuard } = await import("../modules/external-agents/index.js");
  return db.transaction(async tx => {
    const runScope = and(eq(heartbeatRuns.id, source.runId), eq(heartbeatRuns.companyId, source.companyId),
      eq(heartbeatRuns.agentId, source.agentId));
    const [run] = await tx.select({ issueId: heartbeatRuns.nativeIssueId }).from(heartbeatRuns).where(runScope);
    if (!run?.issueId) return;
    const issueId = run.issueId;
    // Match queue ownership order before touching the binding or deferred wakes.
    const [issue] = await tx.select({ executionRunId: issues.executionRunId, checkoutRunId: issues.checkoutRunId })
      .from(issues).where(and(eq(issues.id, issueId), eq(issues.companyId, source.companyId),
        eq(issues.assigneeAgentId, source.agentId))).for("update");
    if (!issue || ![issue.executionRunId, issue.checkoutRunId].includes(source.runId)) return;
    const wakes = await tx.select({ id: agentWakeupRequests.id, payload: agentWakeupRequests.payload }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, source.companyId), eq(agentWakeupRequests.agentId, source.agentId),
      isNull(agentWakeupRequests.runId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}->>'museAssignmentFollowUp' = ${source.id}`,
      sql`(${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}') ?| ${sql.param(commentIds)}::text[]`))
      .orderBy(agentWakeupRequests.createdAt, agentWakeupRequests.id).for("update");
    const [locked] = await tx.select({ issueId: heartbeatRuns.nativeIssueId, sessionId: heartbeatRuns.nativeSessionId })
      .from(heartbeatRuns).where(and(runScope, eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"))).for("update");
    if (locked?.issueId !== issueId) return;
    return withExternalAdmissionGuard(tx, source.companyId, source.agentId, async () => {
      const [binding] = await tx.select().from(museAgentBindings).where(and(
        eq(museAgentBindings.id, source.bindingId), eq(museAgentBindings.companyId, source.companyId),
        eq(museAgentBindings.agentId, source.agentId), eq(museAgentBindings.generation, source.bindingGeneration),
        eq(museAgentBindings.status, "ready"), isNull(museAgentBindings.revokedAt))).for("update");
      if (!binding || !locked.sessionId) return;
      const { projection: _projection, ...assignmentColumns } = getTableColumns(museRunnerAssignments);
      const [assignment] = await tx.select(assignmentColumns).from(museRunnerAssignments)
        .where(and(eq(museRunnerAssignments.id, source.id), eq(museRunnerAssignments.companyId, binding.companyId),
          eq(museRunnerAssignments.agentId, binding.agentId), eq(museRunnerAssignments.bindingId, binding.id),
          eq(museRunnerAssignments.bindingGeneration, binding.generation), eq(museRunnerAssignments.runId, source.runId),
          eq(museRunnerAssignments.normalizedSessionId, locked.sessionId), eq(museRunnerAssignments.status, "accepted"),
          gt(museRunnerAssignments.expiresAt, new Date()))).for("update");
      if (assignment) return handle(tx, { binding, assignment, issueId, wakes });
    });
  });
}

function deliveredComments(operation: typeof museRunnerOperations.$inferSelect) {
  const input = operation.command.input as Record<string, unknown> | undefined;
  const result = operation.outcome?.result as { comments?: Array<{ id?: unknown; body?: unknown; updatedAt?: unknown }> } | undefined;
  if (operation.status !== "settled" || operation.command.action !== "tool" || input?.name !== "get_task_history"
      || operation.outcome?.status !== "completed" || operation.outcome?.isError === true || !Array.isArray(result?.comments)) return;
  return new Map(result.comments.flatMap(comment => typeof comment?.id === "string" &&
    /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(comment.id) && typeof comment.body === "string" &&
    typeof comment.updatedAt === "string" ? [[comment.id, { body: comment.body, updatedAt: comment.updatedAt }] as const] : []));
}

async function applyFeedbackConsumption(tx: ExternalAdmissionTransaction, { binding, assignment, issueId, wakes }: FeedbackState,
  delivered: NonNullable<ReturnType<typeof deliveredComments>>) {
  const ids = [...delivered.keys()];
  if (!ids.length) return { comments: [], superseded: [] };
  // An in-turn correction can be read after its comment commits and before
  // its wake publishes. Older comments count only if the assignment actually
  // received a follow-up for them, as in the pre-offer chat path.
  const published = tx.select({ id: museMailboxItems.id }).from(museMailboxItems).where(and(
    eq(museMailboxItems.assignmentId, assignment.id), eq(museMailboxItems.companyId, assignment.companyId),
    eq(museMailboxItems.bindingId, binding.id), eq(museMailboxItems.bindingGeneration, binding.generation),
    eq(museMailboxItems.kind, "follow_up"), eq(issueComments.id, textAsUuid(sql`${museMailboxItems.references}->>'commentId'`))));
  const rows = await tx.select({ id: issueComments.id, body: issueComments.body, updatedAt: issueComments.updatedAt }).from(issueComments)
    .innerJoin(museRunnerAssignments, eq(museRunnerAssignments.id, assignment.id))
    .innerJoin(heartbeatRuns, eq(heartbeatRuns.id, museRunnerAssignments.runId))
    .innerJoin(issues, and(eq(issues.id, issueComments.issueId), eq(issues.companyId, issueComments.companyId)))
    .where(and(eq(issueComments.companyId, assignment.companyId), eq(issueComments.issueId, issueId),
      inUuidArray(issueComments.id, ids), isNull(issueComments.deletedAt),
      currentMuseFeedback(),
      or(gte(issueComments.createdAt, museRunnerAssignments.createdAt), exists(published)),
      sql`(${issueComments.authorAgentId} is null or ${issueComments.authorAgentId} <> ${assignment.agentId})`))
    .for("update", { of: issueComments });
  const comments = rows.filter(({ id, body, updatedAt }) => {
    const read = delivered.get(id);
    return read?.body === body && read.updatedAt === updatedAt.toISOString();
  });
  const consumed = new Set(comments.map(comment => comment.id));
  const reference = ({ id, updatedAt }: typeof rows[number]): FeedbackReference => ({
    commentId: id, commentUpdatedAt: updatedAt.toISOString(),
  });
  if (comments.length) {
    await tx.insert(museMailboxItems).values(comments.map(comment => ({
      companyId: assignment.companyId, bindingId: binding.id, bindingGeneration: binding.generation,
      assignmentId: assignment.id, kind: "follow_up" as const, sourceEventId: `muse-follow-up:${assignment.id}:${comment.id}`,
      references: sql`${JSON.stringify({ assignmentId: assignment.id, ...reference(comment),
        consumed: true, consumedCommentUpdatedAt: comment.updatedAt.toISOString(),
        consumedCommentBodySha256: createHash("sha256").update(comment.body).digest("hex"),
      })}::jsonb || jsonb_build_object('consumedAt', clock_timestamp())`,
    }))).onConflictDoUpdate({ target: [museMailboxItems.bindingId, museMailboxItems.bindingGeneration, museMailboxItems.sourceEventId],
      set: { references: sql`${museMailboxItems.references} || excluded."references" || case
        when ${museMailboxItems.references}->>'consumedAt' is not null
          and ${museMailboxItems.references}->>'consumedCommentUpdatedAt' = excluded."references"->>'consumedCommentUpdatedAt'
          and ${museMailboxItems.references}->>'consumedCommentBodySha256' = excluded."references"->>'consumedCommentBodySha256'
        then jsonb_build_object('consumedAt', ${museMailboxItems.references}->'consumedAt') else '{}'::jsonb end` } });
    // Keep the existing lock order and update the entire acknowledged set in
    // one statement. A null replacement keeps the original payload for audit.
    const changes: Array<{ id: string; payload: Record<string, unknown> | null }> = [];
    for (const wake of wakes) {
      const queued = queuedCommentIdsFromWakePayload(wake.payload);
      const remaining = queued.filter(id => !consumed.has(id));
      if (remaining.length === queued.length) continue;
      changes.push({ id: wake.id, payload: remaining.length ? withQueuedCommentIdsInWakePayload(wake.payload, remaining) : null });
    }
    if (changes.length) await tx.execute(sql`
      update ${agentWakeupRequests} as wake
      set payload = coalesce(change.payload, wake.payload),
          status = case when change.payload is null then 'coalesced' else wake.status end,
          run_id = case when change.payload is null then ${assignment.runId}::uuid else wake.run_id end,
          finished_at = case when change.payload is null then statement_timestamp() else wake.finished_at end,
          updated_at = statement_timestamp()
      from jsonb_to_recordset(${JSON.stringify(changes)}::jsonb) as change(id uuid, payload jsonb)
      where wake.id = change.id and wake.company_id = ${assignment.companyId} and wake.agent_id = ${assignment.agentId}
        and wake.run_id is null and wake.status = 'deferred_issue_execution'
        and wake.payload->>'museAssignmentFollowUp' = ${assignment.id}
    `);
  }
  return { comments: comments.map(reference), superseded: rows.filter(row => !consumed.has(row.id)).map(reference) };
}

/** Installed legacy clients treat native history delivery as consumption.
 * v11 requires an authenticated acknowledgement after continuation ingestion.
 */
export async function consumeMuseHistoryReceipt(db: Db, operation: typeof museRunnerOperations.$inferSelect): Promise<void> {
  const delivered = deliveredComments(operation);
  if (!delivered?.size) return;
  const [source] = await db.select({
    id: museRunnerAssignments.id, runId: museRunnerAssignments.runId, companyId: museRunnerAssignments.companyId,
    agentId: museRunnerAssignments.agentId, bindingId: museRunnerAssignments.bindingId, bindingGeneration: museRunnerAssignments.bindingGeneration,
  }).from(museRunnerAssignments).where(and(eq(museRunnerAssignments.id, operation.assignmentId),
    eq(museRunnerAssignments.companyId, operation.companyId)));
  if (!source) return;
  await withFeedbackState(db, source, [...delivered.keys()], async (tx, state) => {
    if (state.binding.clientVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION) await applyFeedbackConsumption(tx, state, delivered);
  });
}

/** Paperclip owns this receipt and never dispatches it to Runner. The consumed
 * revisions and the response commit together under the live assignment locks.
 */
export async function acknowledgeMuseFeedback(db: Db, source: FeedbackScope, command: FeedbackConfirmation,
  authorize: (tx: ExternalAdmissionTransaction, state: FeedbackState) => Promise<void>) {
  const result = await withFeedbackState(db, source, command.comments.map(comment => comment.commentId), async (tx, state) => {
    if (state.binding.clientVersion !== MUSE_TASK_ACCESS_CLIENT_VERSION) throw forbidden("Muse v11 registration is required for correction acknowledgement.");
    await authorize(tx, state);
    const { requestId, ...input } = command;
    const digest = externalOperationDigest("tool", input);
    const scope = and(eq(museRunnerOperations.companyId, source.companyId), eq(museRunnerOperations.assignmentId, source.id));
    const [existing] = await tx.select({ digest: museRunnerOperations.digest, outcome: museRunnerOperations.outcome })
      .from(museRunnerOperations).where(and(scope, eq(museRunnerOperations.requestId, requestId)));
    if (existing) {
      if (existing.digest !== digest || !existing.outcome) throw conflict("requestId was reused with different arguments.");
      return existing.outcome;
    }
    const [history] = await tx.select().from(museRunnerOperations).where(and(scope, eq(museRunnerOperations.requestId, command.historyRequestId)));
    const delivered = history && deliveredComments(history);
    if (!delivered || command.comments.some(comment => delivered.get(comment.commentId)?.updatedAt !== comment.commentUpdatedAt)) {
      throw conflict("The named history receipt did not deliver these exact revisions.");
    }
    const confirmed = new Map(command.comments.map(comment => [comment.commentId, delivered.get(comment.commentId)!]));
    const outcome = { status: "consumed", ...await applyFeedbackConsumption(tx, state, confirmed) };
    await tx.insert(museRunnerOperations).values({ companyId: source.companyId, assignmentId: source.id, requestId,
      digest, command: { action: command.command, input }, status: "settled", outcome });
    return outcome;
  });
  if (!result) throw forbidden("The current Muse assignment cannot consume corrections.");
  return result;
}
