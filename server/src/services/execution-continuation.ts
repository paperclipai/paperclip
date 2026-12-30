import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  activityLog,
  agentWakeupRequests,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
  type Db,
} from "@paperclipai/db";
import type { ExecutionContinuationEnvelope } from "@paperclipai/shared";
import { isConversation } from "../lib/conversation-wake-policy.js";
import { deriveCommentId } from "../modules/run-dispatch/index.js";
import { hasConversationContinuationPolicy } from "./conversation-continuation.js";
import { issueDescriptionRevision } from "./issue-description-revision.js";
import { queuedCommentIdsFromWakePayload } from "./issue-queued-comment-queue.js";
import { queuedInteractionId } from "./queued-interaction-response.js";
import { childReviewOutcomes } from "./native-runtime/child-review-outcomes.js";
import { isCompletedOnboardingHandoffWake } from "./chat-completion-delivery.js";
import { isAuthorizedIssueTimerWake } from "./issue-timers.js";
import { githubRecoveryReceipts } from "./chat-channels/github/recovery-receipts.js";
import { readTaskRetryIntent } from "./task-retry.js";
import { isProviderInputLimitError } from "./provider-input-limit.js";

const retryWakeReasons = new Set(["task_retry", "retry_failed_run"]);
const maxRequeueChain = 32;
const MAX_CONTINUATION_RECOVERY_OUTCOMES = 8;
const MAX_CONTINUATION_RECOVERY_OUTCOMES_BYTES = 32 * 1024;
const MAX_COMPACT_RECONSTRUCTION_BYTES = 8 * 1024;

type RecoveryOutcomeEntry = NonNullable<ExecutionContinuationEnvelope["recoveryOutcomes"]>[number];

function compactOversizedRecoveryOutcome(entry: RecoveryOutcomeEntry): RecoveryOutcomeEntry {
  const decision = object(entry.decision);
  const serialized = JSON.stringify(entry.decision);
  const compact: Record<string, unknown> = {};
  for (const key of [
    "runId",
    "actorId",
    "recordedAt",
    "actionOutcome",
    "providerStopped",
    "providerStopProof",
    "controllerStopped",
    "controllerAuthorityDigest",
  ]) {
    const value = decision[key];
    if (
      typeof value === "boolean" ||
      (typeof value === "string" && value.length <= 256) ||
      (typeof value === "number" && Number.isSafeInteger(value))
    ) {
      compact[key] = value;
    }
  }
  if (
    decision.workspaceReconstruction !== undefined &&
    Buffer.byteLength(JSON.stringify(decision.workspaceReconstruction), "utf8") <= MAX_COMPACT_RECONSTRUCTION_BYTES
  ) {
    compact.workspaceReconstruction = decision.workspaceReconstruction;
  }
  compact.outcomeEvidenceOmitted = true;
  compact.decisionSha256 = `sha256:${createHash("sha256").update(serialized).digest("hex")}`;
  return { recoveryActionId: entry.recoveryActionId, decision: compact };
}

function selectBoundedRecoveryOutcomes(
  reconciliations: Array<{ id: string; evidence: Record<string, unknown> }>,
  priorityRunIds: Set<string>,
): RecoveryOutcomeEntry[] {
  const entries: RecoveryOutcomeEntry[] = reconciliations
    .filter((row) => row.evidence.executionReconciliation)
    .map((row) => ({
      recoveryActionId: row.id,
      decision: row.evidence.executionReconciliation,
    }));
  if (entries.length === 0) return [];

  const priorityIndices: number[] = [];
  const otherIndices: number[] = [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const runId = string(object(entries[index]!.decision).runId);
    if (runId && priorityRunIds.has(runId)) {
      priorityIndices.push(index);
    } else {
      otherIndices.push(index);
    }
  }

  const selected = new Map<number, RecoveryOutcomeEntry>();
  let totalBytes = 2;
  for (const index of [...priorityIndices, ...otherIndices]) {
    if (selected.size >= MAX_CONTINUATION_RECOVERY_OUTCOMES) break;
    let candidate = entries[index]!;
    let candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    if (candidateBytes + 2 > MAX_CONTINUATION_RECOVERY_OUTCOMES_BYTES) {
      candidate = compactOversizedRecoveryOutcome(candidate);
      candidateBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
    }
    const separatorBytes = selected.size > 0 ? 1 : 0;
    if (totalBytes + separatorBytes + candidateBytes <= MAX_CONTINUATION_RECOVERY_OUTCOMES_BYTES) {
      selected.set(index, candidate);
      totalBytes += separatorBytes + candidateBytes;
    }
  }

  return [...selected.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, entry]) => entry);
}

const savedRecordOperations = new Set([
  "PUT /api/issues/{id}/documents/{key}",
  "POST /api/issues/{id}/comments",
  "PATCH /api/issues/{id}",
]);

/** Project duplicate saved content, never the original execution receipt or user input. */
function continuationApiResult(operationId: string, result: unknown, companyId: string): unknown {
  const response = object(result);
  const data = object(response.data);
  if (!savedRecordOperations.has(operationId) || response.operationId !== operationId
    || response.ok !== true || typeof response.status !== "number" || response.status < 200 || response.status >= 300
    || data.companyId !== companyId || !z.string().uuid().safeParse(data.id).success) return result;
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized) <= 4 * 1024) return result;
  const reference: Record<string, unknown> = {};
  for (const key of ["id", "companyId", "issueId", "key", "latestRevisionId", "latestRevisionNumber",
    "identifier", "status", "statusVersion", "createdAt", "updatedAt"]) {
    const value = data[key];
    if (value === null || typeof value === "string" && value.length <= 256
      || typeof value === "number" && Number.isSafeInteger(value)) reference[key] = value;
  }
  return { ...response, data: { ...reference, contentOmitted: true,
    contentSha256: `sha256:${createHash("sha256").update(serialized).digest("hex")}` } };
}

export class StaleExecutionContinuationError extends Error {
  constructor(readonly code: "continuation_task_ownership_changed") {
    super(code);
    this.name = "StaleExecutionContinuationError";
  }
}

const object = (v: unknown): Record<string, unknown> =>
  v && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
const string = (v: unknown) =>
  typeof v === "string" && v.length > 0 ? v : null;
const historyResult = sql<Record<string, unknown> | null>`case
  when jsonb_typeof(${heartbeatRuns.resultJson}) = 'object' then (
    select coalesce(jsonb_object_agg(field.key, case
      when field.key = 'apiToolReceipts' and jsonb_typeof(field.value) = 'object' then (
        select coalesce(jsonb_object_agg(receipt.key, (
          select jsonb_object_agg(detail.key, detail.value)
          from jsonb_each(receipt.value) as detail(key, value)
          where detail.key in ('state', 'operationId', 'result')
        )), '{}'::jsonb)
        from jsonb_each(field.value) as receipt(key, value)
        where receipt.value->'state' = '"completed"'::jsonb
          and jsonb_typeof(receipt.value->'operationId') = 'string'
      )
      when field.key = 'workspaceRestoreRecovery' and jsonb_typeof(field.value) = 'object' then (
        select coalesce(jsonb_object_agg(detail.key, detail.value), '{}'::jsonb)
        from jsonb_each(field.value) as detail(key, value)
        where detail.key = 'schema'
      )
      else field.value end), '{}'::jsonb)
    from jsonb_each(${heartbeatRuns.resultJson}) as field(key, value)
    where field.key in ('apiToolReceipts', 'conversationContinuation', 'workspaceRestoreFailure', 'workspaceRestoreRecovery')
  ) else ${heartbeatRuns.resultJson} end`;
export function continuationOriginCommentIds(context: unknown): string[] {
  const c = object(context);
  const prior = object(c.executionContinuation);
  return [
    ...new Set(
      [
        c.commentId,
        c.latestCommentId,
        ...(Array.isArray(c.commentIds) ? c.commentIds : []),
        ...(Array.isArray(c.wakeCommentIds) ? c.wakeCommentIds : []),
        ...(Array.isArray(prior.originCommentIds)
          ? prior.originCommentIds
          : []),
      ].filter((v): v is string => typeof v === "string" && v.length > 0),
    ),
  ];
}

/**
 * Return the comment IDs explicitly represented in a delivered continuation.
 * An absent list is intentionally different from an empty list: historical or
 * third-party snapshots cannot prove what the provider received.
 */
export function deliveredContinuationCommentIds(context: unknown): {
  known: boolean;
  ids: Set<string>;
} {
  const c = object(context);
  const wake = object(c.paperclipWake);
  const continuation = object(c.executionContinuation);
  const ids = new Set<string>();
  let known = false;
  const collect = (value: unknown) => {
    if (!Array.isArray(value)) return;
    known = true;
    for (const item of value) {
      const id = typeof item === "string" ? item : string(object(item).id);
      if (id) ids.add(id);
    }
  };
  collect(wake.comments);
  collect(continuation.messages);
  return { known, ids };
}

/** Keep service/tool results and generated summaries out of human authority. */
export function projectHumanInteractionResponse(row: {
  id: string; kind: string; status: string; result: unknown;
  resolvedByUserId: string | null; resolvedByAgentId: string | null;
  resolvedByRunId: string | null; resolvedAt: Date | null;
}): NonNullable<ExecutionContinuationEnvelope["humanResponses"]>[number] | null {
  if (!row.resolvedByUserId || row.resolvedByAgentId || row.resolvedByRunId || !row.resolvedAt) return null;
  const result = object(row.result);
  let response: Record<string, unknown>;
  if (row.kind === "ask_user_questions" && row.status === "answered" && Array.isArray(result.answers)) {
    response = { answers: result.answers.map(value => {
      const answer = object(value);
      return { questionId: answer.questionId, optionIds: answer.optionIds, otherText: answer.otherText };
    }) };
  } else if (["request_confirmation", "request_checkbox_confirmation"].includes(row.kind)
    && ["accepted", "rejected"].includes(row.status) && result.outcome === row.status) {
    response = { outcome: result.outcome, reason: result.reason,
      ...(Array.isArray(result.selectedOptionIds) ? { selectedOptionIds: result.selectedOptionIds } : {}) };
  } else return null;
  return { id: row.id, kind: row.kind, status: row.status, resolvedByUserId: row.resolvedByUserId,
    resolvedAt: row.resolvedAt.toISOString(), result: response };
}

/** Also retain user direction delivered after the source run's initial wake. */
export async function currentContinuationOrigins(
  db: Db,
  companyId: string,
  issueId: string,
  context: unknown,
): Promise<string[]> {
  const candidates = continuationOriginCommentIds(context);
  // A run may create an interaction on another task. Its own comments do not
  // become authority on that task. Keep unknown references for dispatch to
  // reject, rather than silently claiming complete context.
  const foreignComments = candidates.length
    ? await db.select({ id: issueComments.id }).from(issueComments).where(and(
        eq(issueComments.companyId, companyId),
        sql`${issueComments.issueId} != ${issueId}`,
        inArray(sql<string>`${issueComments.id}::text`, candidates),
      ))
    : [];
  const foreignIds = new Set(foreignComments.map(row => row.id));
  const [latest] = await db
    .select({ id: issueComments.id })
    .from(issueComments)
    .where(
      and(
        eq(issueComments.companyId, companyId),
        eq(issueComments.issueId, issueId),
        isNotNull(issueComments.authorUserId),
        isNull(issueComments.createdByRunId),
        isNull(issueComments.authorAgentId),
        isNull(issueComments.deletedAt),
      ),
    )
    .orderBy(desc(issueComments.createdAt), desc(issueComments.id))
    .limit(1);
  return [
    ...new Set([
      ...candidates.filter(id => !foreignIds.has(id)),
      ...(latest ? [latest.id] : []),
    ]),
  ];
}

/** Re-read task scope at dispatch, including messages already delivered to an earlier provider session. */
function requeueSourceRunId(context: Record<string, unknown>, retryOfRunId: string | null): string | null {
  if (retryOfRunId) return retryOfRunId;
  const retryOf = string(context.retryOfRunId);
  if (retryOf) return retryOf;
  if (!retryWakeReasons.has(string(context.wakeReason) ?? "")) return null;
  return string(object(context.explicitUserContinuation).previousRunId) ?? string(context.previousRunId);
}

async function requeuedWakeReason(db: Db, input: {
  companyId: string; issueId: string; runId?: string; context: Record<string, unknown>;
  currentRunRetryTarget?: string | null;
}): Promise<string | null> {
  let currentRetryTarget: string | null;
  if (input.currentRunRetryTarget !== undefined) {
    currentRetryTarget = input.currentRunRetryTarget;
  } else {
    const [current] = input.runId ? await db.select({ retryOfRunId: heartbeatRuns.retryOfRunId }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, input.runId))) : [];
    currentRetryTarget = current?.retryOfRunId ?? null;
  }
  let next = requeueSourceRunId(input.context, currentRetryTarget);
  const visited = new Set<string>();
  while (next && !visited.has(next) && visited.size < maxRequeueChain) {
    visited.add(next);
    const [run] = await db.select({ context: heartbeatRuns.contextSnapshot, retryOfRunId: heartbeatRuns.retryOfRunId })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, input.companyId), eq(heartbeatRuns.id, next)));
    const context = object(run?.context);
    if (!run || context.issueId !== input.issueId) return null;
    const carried = string(object(object(context.executionContinuation).trigger).retriedReason);
    if (carried) return carried;
    next = requeueSourceRunId(context, run.retryOfRunId);
    if (!next) return string(context.wakeReason);
  }
  return null;
}

async function latestDescriptionEdit(db: Db, companyId: string, issueId: string) {
  const [edit] = await db.select({
    createdMs: sql`extract(epoch from ${activityLog.createdAt}) * 1000`.mapWith(Number),
    boardEdit: sql<boolean>`
      ${activityLog.actorType} = 'user' and ${activityLog.agentId} is null and ${activityLog.runId} is null
      and ${activityLog.details}->>'source' is distinct from 'comment'`,
    revision: sql<string | null>`${activityLog.details}->>'_descriptionRevision'`,
    legacyDescription: sql<string | null>`
      case when not (${activityLog.details} ? '_descriptionRevision')
        and (${activityLog.details}#>'{changes,description,updated}' = 'true'::jsonb
          or ${activityLog.details}#>>'{_previous,description}' is distinct from ${activityLog.details}->>'description')
        then ${activityLog.details}->>'description' end`,
  }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId),
    sql`${activityLog.entityType} = 'issue' AND ${activityLog.action} = 'issue.updated'
        AND (${activityLog.details}->'_previous') ? 'description'`,
    eq(activityLog.entityId, issueId),
  )).orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(1);
  return edit;
}

function boardRevisedBrief(
  edit: Awaited<ReturnType<typeof latestDescriptionEdit>> | null,
  issue: typeof issues.$inferSelect,
  after: string,
) {
  if (!edit?.boardEdit || !issue.description || !(edit.createdMs > Date.parse(after))) return false;
  if (edit.revision === null) return edit.legacyDescription === issue.description;
  return edit.revision === issueDescriptionRevision(issue.companyId, issue.id, issue.description);
}

export async function buildExecutionContinuation(input: {
  db: Db;
  companyId: string;
  issueId: string;
  agentId: string;
  context: Record<string, unknown>;
  previousContextRunId?: string | null;
  /** Server-owned current run identity when validating dispatch authority. */
  runId?: string;
  currentRunRetryTarget?: string | null;
  hasChildIssues?: boolean;
  summary: string | null;
  exposeLowTrustRaw: boolean;
  prospectiveTaskStatus?: "todo";
}): Promise<ExecutionContinuationEnvelope> {
  const { db, companyId, issueId } = input;
  const explicitContinuation = object(input.context.explicitUserContinuation);
  const explicitUserSource = string(explicitContinuation.previousRunId);
  const interruptedSource = string(input.context.interruptedRunId);
  const resumeSourceRunId =
    explicitUserSource ??
    string(input.context.retryOfRunId) ??
    string(input.context.previousRunId) ??
    interruptedSource;
  const loadRun = async (id: string) => (await db
    .select({ context: heartbeatRuns.contextSnapshot, result: heartbeatRuns.resultJson })
    .from(heartbeatRuns)
    .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.id, id)))
  )[0];
  const hasWakeComment = deriveCommentId(input.context) || string(input.context.latestCommentId) ||
    (Array.isArray(input.context.commentIds) && input.context.commentIds.some((id) => string(id)));
  const [
    descriptionEdit,
    [issue],
    rows,
    interactions,
    previousRunRows,
    priorRuns,
    ghReceipts,
    reconciliations,
    retriedCandidate,
    earlyResumeCandidate,
  ] = await Promise.all([
    hasWakeComment ? null : latestDescriptionEdit(db, companyId, issueId),
    db
      .select()
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))),
    db
      .select()
      .from(issueComments)
      .where(
        and(
          eq(issueComments.companyId, companyId),
          eq(issueComments.issueId, issueId),
        ),
      )
      .orderBy(asc(issueComments.createdAt), asc(issueComments.id)),
    db
      .select()
      .from(issueThreadInteractions)
      .where(
        and(
          eq(issueThreadInteractions.companyId, companyId),
          eq(issueThreadInteractions.issueId, issueId),
        ),
      )
      .orderBy(
        asc(issueThreadInteractions.createdAt),
        asc(issueThreadInteractions.id),
      ),
    input.previousContextRunId
      ? db
          .select({ context: heartbeatRuns.contextSnapshot, status: heartbeatRuns.status,
            errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
          .from(heartbeatRuns)
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              eq(heartbeatRuns.agentId, input.agentId),
              eq(heartbeatRuns.id, input.previousContextRunId),
              sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
            ),
          )
      : Promise.resolve([]),
    db
      .select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt, result: historyResult, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, runtimeMode: heartbeatRuns.runtimeMode, retryOfRunId: heartbeatRuns.retryOfRunId })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          or(eq(heartbeatRuns.agentId, input.agentId),
            resumeSourceRunId ? eq(heartbeatRuns.id, resumeSourceRunId) : undefined),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      )
      .orderBy(asc(heartbeatRuns.createdAt), asc(heartbeatRuns.id)),
    githubRecoveryReceipts(db, companyId, issueId),
    db
      .select({
        id: issueRecoveryActions.id,
        evidence: issueRecoveryActions.evidence,
      })
      .from(issueRecoveryActions)
      .where(
        and(
          eq(issueRecoveryActions.companyId, companyId),
          eq(issueRecoveryActions.sourceIssueId, issueId),
          eq(issueRecoveryActions.status, "resolved"),
        ),
      )
      .orderBy(
        asc(sql`coalesce(${issueRecoveryActions.resolvedAt}, ${issueRecoveryActions.createdAt})`),
        asc(issueRecoveryActions.createdAt),
        asc(issueRecoveryActions.id),
      ),
    requeuedWakeReason(db, {
      companyId,
      issueId,
      runId: input.runId,
      context: input.context,
      currentRunRetryTarget: input.currentRunRetryTarget,
    }),
    resumeSourceRunId ? loadRun(resumeSourceRunId) : Promise.resolve(undefined),
  ]);
  if (
    !issue ||
    issue.assigneeAgentId !== input.agentId ||
    issue.status === "cancelled" ||
    (issue.status === "done" && input.prospectiveTaskStatus !== "todo" &&
      !await isCompletedOnboardingHandoffWake(db, {
        companyId, issueId, agentId: input.agentId,
        reason: string(input.context.wakeReason), contextSnapshot: input.context,
      }) &&
      !await isAuthorizedIssueTimerWake(db, {
        companyId, issueId, agentId: input.agentId,
        reason: string(input.context.wakeReason), contextSnapshot: input.context,
      }))
  )
    throw new StaleExecutionContinuationError("continuation_task_ownership_changed");
  const triggerInteraction = interactions.find(
    (row) => row.id === input.context.interactionId,
  );
  const producerRunId = triggerInteraction?.sourceRunId ?? null;
  const requestedSourceRunId = resumeSourceRunId ?? producerRunId;
  const candidate = requestedSourceRunId
    ? requestedSourceRunId === resumeSourceRunId
      ? earlyResumeCandidate
      : await loadRun(requestedSourceRunId)
    : null;
  // An interaction producer is provenance. Explicit resume history must still
  // belong to this task, and only task-scoped content can enter the envelope.
  const sourceRun = object(candidate?.context).issueId === issueId ? candidate : null;
  // interruptedRunId is a best-effort hint written when a run is interrupted.
  // After a cross-issue reassign it can name another task's run or a deleted
  // row. Unlike an explicit user resume or a retry chain, a hint that does
  // not resolve to this task must not fail the whole wake: degrade to "no
  // resume source" and continue.
  const staleInterruptedSource =
    interruptedSource !== null
    && resumeSourceRunId === interruptedSource
    && explicitUserSource === null
    && string(input.context.retryOfRunId) === null
    && string(input.context.previousRunId) === null
    && sourceRun === null;
  // A degraded hint falls back to the interaction producer so interaction
  // wakes keep their source attribution.
  const sourceRunId = staleInterruptedSource ? (producerRunId ?? null) : requestedSourceRunId;
  if (
    !staleInterruptedSource
    && ((requestedSourceRunId && !candidate) || (resumeSourceRunId && !sourceRun))
  )
    throw new Error(explicitUserSource ? "continuation_user_authorization_missing" : "continuation_source_context_missing");
  const producer = producerRunId === requestedSourceRunId ? candidate
    : producerRunId ? await loadRun(producerRunId) : null;
  if (producerRunId && !producer) throw new Error("continuation_source_context_missing");
  const producerIssueId = string(object(producer?.context).issueId);
  const producerOrigins = new Set(continuationOriginCommentIds(producer?.context));
  const recordedOrigins = triggerInteraction?.originCommentIds ?? [];
  const inheritedOrigins = recordedOrigins.filter(id => producerOrigins.has(id));
  // Older interactions copied the producer's origins without task scope.
  // Ignore only references proven to be comments on that producer's other
  // task. Missing rows, unrelated references, and explicit wake origins keep
  // the existing fail-closed check below.
  const inheritedForeignComments = producerIssueId && producerIssueId !== issueId && inheritedOrigins.length
    ? await db.select({ id: issueComments.id }).from(issueComments).where(and(
        eq(issueComments.companyId, companyId),
        sql`${issueComments.issueId}::text = ${producerIssueId}`,
        inArray(sql<string>`${issueComments.id}::text`, inheritedOrigins),
      ))
    : [];
  const inheritedForeignIds = new Set(inheritedForeignComments.map(row => row.id));
  const originCommentIds = [
    ...new Set([
      ...continuationOriginCommentIds(input.context),
      ...continuationOriginCommentIds(sourceRun?.context),
      ...recordedOrigins.filter(id => !inheritedForeignIds.has(id)),
      ...(triggerInteraction?.sourceCommentId
        ? [triggerInteraction.sourceCommentId]
        : []),
    ]),
  ];
  // Missing source rows cannot silently become a claim of complete context.
  if (originCommentIds.some((id) => !rows.some((row) => row.id === id)))
    throw new Error("continuation_source_context_missing");
  const messages = rows.map((row) => {
    const safe = row;
    const rawPageContext =
      !row.deletedAt &&
      row.metadata &&
      typeof row.metadata === "object" &&
      "pageContext" in row.metadata &&
      row.metadata.pageContext
        ? row.metadata.pageContext
        : null;
    return {
      id: row.id,
      authorType:
        row.authorType ??
        (row.authorUserId ? "user" : row.authorAgentId ? "agent" : "system"),
      authorId: row.authorUserId ?? row.authorAgentId,
      createdByRunId: row.createdByRunId,
      body: row.deletedAt ? "" : safe.body,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      deleted: row.deletedAt !== null,
      sourceTrust: row.sourceTrust,
      ...(rawPageContext
        ? {
            pageContext: {
              ...rawPageContext,
              trust: "untrusted_ui_context" as const,
            },
          }
        : {}),
    };
  });
  const previousRun = previousRunRows[0] ?? null;
  const priorEnvelope = object(previousRun?.context?.executionContinuation);
  const priorInputRejected = previousRun?.status === "failed" &&
    isProviderInputLimitError(previousRun.errorCode, previousRun.error);
  const priorResumeDelta = object(priorEnvelope.resumeDelta);
  const priorDelta = priorResumeDelta.messages;
  const priorCarriedRejectedIds =
    previousRun && previousRun.status !== "succeeded" && Array.isArray(priorResumeDelta.rejectedMessageIds)
      ? priorResumeDelta.rejectedMessageIds.filter((id): id is string => typeof id === "string" && id.length > 0)
      : [];
  const priorRejectedIds = priorInputRejected || priorCarriedRejectedIds.length > 0
    ? new Set([
        ...priorCarriedRejectedIds,
        ...(priorInputRejected
          ? (Array.isArray(priorDelta)
              ? priorDelta
              : Array.isArray(priorEnvelope.messages)
                ? priorEnvelope.messages
                : [])
              .map((message) => object(message).id)
              .filter((id): id is string => typeof id === "string" && id.length > 0)
          : []),
      ])
    : null;
  const deliveredMessages = Array.isArray(priorEnvelope.messages)
    ? priorEnvelope.messages.map(object).filter((message) =>
        !priorRejectedIds || !priorRejectedIds.has(String(message.id ?? "")))
    : null;
  const deltaMessages =
    deliveredMessages && input.previousContextRunId
      ? messages.filter(
          (message) =>
            originCommentIds.includes(message.id) ||
            !deliveredMessages.some(
              (prior) =>
                prior.id === message.id &&
                prior.updatedAt === message.updatedAt &&
                prior.body === message.body &&
                prior.deleted === message.deleted &&
                prior.authorId === message.authorId &&
                (prior.createdByRunId ?? null) === message.createdByRunId &&
                JSON.stringify(prior.sourceTrust) ===
                  JSON.stringify(message.sourceTrust) &&
                JSON.stringify(prior.pageContext ?? null) ===
                  JSON.stringify(message.pageContext ?? null),
            ),
        )
      : null;
  const rejectedMessageIds = priorRejectedIds && deltaMessages
    ? deltaMessages
        .filter((message) => !message.deleted && !message.createdByRunId && priorRejectedIds.has(message.id))
        .map((message) => message.id)
    : [];
  const resumeDelta =
    deltaMessages && input.previousContextRunId
      ? {
          baseRunId: input.previousContextRunId,
          messages: deltaMessages,
          ...(rejectedMessageIds.length > 0 ? { rejectedMessageIds } : {}),
        }
      : undefined;
  const latestComment = messages.findLast(
    (row) =>
      row.authorType === "user" && !row.createdByRunId && !row.deleted && row.body.trim().length > 0,
  );
  const revisedBrief = latestComment && issue.description?.trim() && !isConversation(issue) && !triggerInteraction
    ? boardRevisedBrief(descriptionEdit, issue, latestComment.updatedAt)
    : false;
  const latestRequest = revisedBrief ? undefined : latestComment;
  const hashObjectiveSource = (value: string) => createHash("sha256").update(value.trim()).digest("hex");
  const objectiveSource = latestRequest
    ? { kind: "comment" as const, id: latestRequest.id, revision: latestRequest.updatedAt }
    : issue.description !== null && issue.description !== undefined
      ? { kind: "description" as const, id: issue.id, revision: hashObjectiveSource(issue.description) }
      : { kind: "title" as const, id: issue.id, revision: hashObjectiveSource(issue.title) };
  if (sourceRunId && sourceRunId !== resumeSourceRunId && !priorRuns.some((r) => r.id === sourceRunId)) {
    const extraPriorRuns = await db
      .select({ id: heartbeatRuns.id, createdAt: heartbeatRuns.createdAt, result: historyResult, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, runtimeMode: heartbeatRuns.runtimeMode, retryOfRunId: heartbeatRuns.retryOfRunId })
      .from(heartbeatRuns)
      .where(
        and(
          eq(heartbeatRuns.companyId, companyId),
          eq(heartbeatRuns.id, sourceRunId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
        ),
      );
    priorRuns.push(...extraPriorRuns);
    priorRuns.sort(
      (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
    );
  }
  const completedActions = priorRuns.flatMap((run) =>
    Object.entries(object(object(run.result).apiToolReceipts)).flatMap(
      ([receiptId, receipt]) => {
        const value = object(receipt);
        return value.state === "completed" &&
          typeof value.operationId === "string"
          ? [
              {
                runId: run.id,
                receiptId,
                operationId: value.operationId,
                result: continuationApiResult(value.operationId, value.result, companyId),
              },
            ]
          : [];
      },
    ),
  );
  completedActions.push(...ghReceipts);
  const lastTerminal = priorRuns.findLast((run) =>
    ["succeeded", "failed", "timed_out", "interrupted", "cancelled"].includes(run.status) &&
    !(run.status === "cancelled" && run.errorCode === "execution_reconciliation_required"),
  );
  if (explicitUserSource) {
    const predecessor = priorRuns.find(run => run.id === explicitUserSource &&
      ["failed", "timed_out", "interrupted", "cancelled"].includes(run.status));
    const failedRunId = string(explicitContinuation.failedRunId);
    const retryWakes = failedRunId ? await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, input.agentId),
      eq(agentWakeupRequests.reason, "retry_failed_run"), eq(agentWakeupRequests.requestedByActorType, "user"),
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    )) : [];
    // Admission records the board operator's authority separately from the
    // message author. At dispatch, prove that exact queue was adopted by this
    // run; caller-supplied continuation context cannot grant this authority.
    const queueIntentId = z.string().guid().safeParse(explicitContinuation.queuedCommentInterruptId);
    const nativeQueuedContinuation = predecessor?.runtimeMode === "native" && ["cancelled", "failed"].includes(predecessor.status);
    const [recordedQueue] = nativeQueuedContinuation && input.runId && queueIntentId.success ? await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.id, queueIntentId.data), eq(agentWakeupRequests.companyId, companyId),
      eq(agentWakeupRequests.agentId, input.agentId), eq(agentWakeupRequests.status, "coalesced"),
      eq(agentWakeupRequests.runId, input.runId), sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
    )) : [];
    const taskRetryId = string(explicitContinuation.taskRetryRequestId);
    const [taskRetryWake] = taskRetryId && z.string().guid().safeParse(taskRetryId).success
      ? await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.id, taskRetryId),
        eq(agentWakeupRequests.agentId, input.agentId), eq(agentWakeupRequests.reason, "task_retry"),
        eq(agentWakeupRequests.requestedByActorType, "user"), eq(agentWakeupRequests.status, "coalesced"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
      )) : [];
    const taskRetry = readTaskRetryIntent(taskRetryWake?.payload);
    const retryAuthorization = taskRetry && taskRetry.generationId === taskRetryWake?.id
      && taskRetry.actorId === taskRetryWake.requestedByActorId
      ? object(object(taskRetryWake.payload?.taskRetry).continuation) : {};
    const continuationAuthorizations = [...reconciliations.map(row => object(row.evidence.explicitUserContinuation)),
      ...(recordedQueue ? [object(object(recordedQueue.payload?.queuedCommentInterrupt).continuation)] : []),
      retryAuthorization]
      .filter(value => value.previousRunId === explicitUserSource &&
        (!input.runId || value.runId === input.runId) &&
        value.commentId === explicitContinuation.commentId &&
        priorRuns.some(run => run.id === value.runId));
    const interruptQueueIds = [...new Set(continuationAuthorizations.flatMap(value => {
      const parsed = z.string().guid().safeParse(value.queuedCommentInterruptId);
      return parsed.success ? [parsed.data] : [];
    }))];
    const interruptQueues = interruptQueueIds.length
      ? await db.select().from(agentWakeupRequests).where(and(
        inArray(agentWakeupRequests.id, interruptQueueIds),
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, input.agentId),
        eq(agentWakeupRequests.status, "coalesced"),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issueId}`,
        sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is not null`,
        input.runId ? eq(agentWakeupRequests.runId, input.runId) : undefined,
      )) : [];
    const authorization = continuationAuthorizations.find(value => taskRetryId
          ? value.taskRetryRequestId === taskRetryId && taskRetryWake?.requestedByActorId === value.actorId && (
              // The Retry receipt stays bound to the run it admitted. A bounded
              // automatic retry of that run carries its own admission receipt.
              value.automaticRetry
                ? taskRetry?.generationId === taskRetryWake.id && taskRetry.actorId === value.actorId &&
                  object(value.automaticRetry).sourceRunId === explicitUserSource && issue.executionRunId === input.runId &&
                  priorRuns.some(run => run.id === value.runId && run.retryOfRunId === explicitUserSource)
                : taskRetryWake.runId === value.runId &&
                  object(taskRetryWake.payload?.taskRetry).sourceRunId === value.previousRunId)
          : failedRunId
          ? value.failedRunId === failedRunId && retryWakes.some(wake =>
              wake.runId === value.runId && wake.requestedByActorId === value.actorId &&
              priorRuns.some(run => run.id === wake.runId && run.retryOfRunId === failedRunId))
          : value.interactionId && value.queuedCommentInterruptId
          ? interactions.some(interaction => interaction.id === value.interactionId && interaction.id === triggerInteraction?.id &&
              ["accepted", "answered", "rejected"].includes(interaction.status) &&
              interruptQueues.some(queue => queue.id === value.queuedCommentInterruptId && queue.runId === value.runId &&
                object(queue.payload?.queuedCommentInterrupt).actorId === value.actorId &&
                queuedInteractionId(queue.payload) === interaction.id && queue.payload?.interactionStatus === interaction.status))
          : value.interactionId
          ? (!input.runId || value.runId === input.runId) && priorRuns.some(run => run.id === value.runId) &&
            interactions.some(interaction => interaction.id === value.interactionId &&
              ["accepted", "answered", "rejected"].includes(interaction.status) &&
              interaction.resolvedByUserId === value.actorId && !interaction.resolvedByAgentId)
          : rows.some(comment => comment.id === value.commentId &&
              comment.authorType === "user" &&
              (!("commentUpdatedAt" in value || "commentBodyHash" in value || value.automaticRetry) || (
                value.commentUpdatedAt === comment.updatedAt.toISOString() &&
                value.commentBodyHash === createHash("sha256").update(comment.body).digest("hex")
              )) &&
              (!value.automaticRetry || (
                object(value.automaticRetry).sourceRunId === explicitUserSource &&
                comment.body.trim().length > 0 && issue.executionRunId === input.runId &&
                priorRuns.some(run => run.id === value.runId && run.retryOfRunId === explicitUserSource)
              )) &&
              (value.queuedCommentInterruptId
                ? interruptQueues.some(queue => queue.id === value.queuedCommentInterruptId &&
                    queue.runId === value.runId &&
                    object(object(queue.payload).queuedCommentInterrupt).actorId === value.actorId &&
                    queuedCommentIdsFromWakePayload(queue.payload).includes(comment.id))
                : comment.authorUserId === value.actorId) &&
              !comment.createdByRunId && !comment.deletedAt));
    if (!predecessor || !authorization || explicitUserSource !== sourceRunId)
      throw new Error("continuation_user_authorization_missing");
  }
  const interruptedRunId = explicitUserSource ?? (staleInterruptedSource ? undefined : interruptedSource) ?? (lastTerminal && lastTerminal.status !== "succeeded" &&
    (hasConversationContinuationPolicy(lastTerminal.result) ||
      lastTerminal.status === "interrupted" || lastTerminal.errorCode === "process_lost")
    ? lastTerminal.id : undefined);
  const triggerReason = string(input.context.wakeReason) ?? "task_execution";
  const retriedReason = retriedCandidate && retriedCandidate !== triggerReason && !retryWakeReasons.has(retriedCandidate)
    ? retriedCandidate : null;
  const priorityRecoveryRunIds = new Set(
    [sourceRunId, interruptedRunId, explicitUserSource].filter((id): id is string => Boolean(id)),
  );
  return {
    ...(interruptedRunId ? { interruptedRunId } : {}),
    ...(resumeDelta ? { resumeDelta } : {}),
    recoveryOutcomes: selectBoundedRecoveryOutcomes(reconciliations, priorityRecoveryRunIds),
    version: 1,
    companyId,
    issueId,
    trigger: {
      reason: triggerReason,
      interactionId: triggerInteraction?.id ?? null,
      sourceRunId,
      ...(retriedReason ? { retriedReason } : {}),
    },
    originCommentIds,
    objective: latestRequest?.body ?? issue.description ?? issue.title,
    objectiveSource,
    messages,
    humanResponses: interactions.flatMap(row => {
      const response = projectHumanInteractionResponse(row);
      return response ? [response] : [];
    }),
    interactionOutcomes: [...interactions
      .filter((row) => row.status !== "pending")
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        status: row.status,
        result: row.result,
      })), ...(input.hasChildIssues === false ? [] : await childReviewOutcomes(db, companyId, issueId, { type: "agent", agentId: input.agentId, companyId, onBehalfOfUserId: issue.responsibleUserId }))],
    // Low-trust evidence only: renderPaperclipWakePrompt removes completedWork
    // from requestContext and encodes it in the fenced, non-authoritative
    // continuation-evidence section. It cannot supply objective or authority.
    completedWork: input.summary ??
      string(object(object(sourceRun?.result).nativeResult).summary)?.slice(0, 32_000) ??
      string(object(sourceRun?.result).summary)?.slice(0, 32_000) ?? null,
    completedActions,
    unresolvedInteractionIds: interactions
      .filter((row) => row.status === "pending")
      .map((row) => row.id),
    coverage: {
      kind: "full_task_history",
      throughCommentId: messages.at(-1)?.id ?? null,
      summaryThroughCommentId: null,
    },
  };
}
