import { runWorkPreview } from "./heartbeat/run-work-preview.js";
import { dashboardActivityCondition, dashboardAuditConversationCondition, isDashboardActivity } from "./responsibility-privacy.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { skillAccessService } from "./skill-access.js";
import { credentialAccessConnectionNameSql } from "./credential-access-visibility.js";
import { acceptedFirstTurnCommentIdsSql } from "./queued-comment-delivery.js";
import { executionProjectionsForRuns } from "./execution-projection.js";
import { and, asc, desc, eq, getTableColumns, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  heartbeatRunEvents,
  heartbeatRuns,
  workspaceRestoreFailureCodesSql,
  issueComments,
  issueDocuments,
  issues,
  issueWorkProducts,
  workspaceOperations,
} from "@paperclipai/db";
import { hasWorkspaceRestoreFailure, safeWorkspaceRestorePath, ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY, normalizeRunFailureCause, RUN_FAILURE_CAUSE_MAX_LENGTH } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { inUuidArray, sqlPositiveIntLiteral, textAsUuid } from "../database-id-filter.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { classifyRunLiveness } from "./run-liveness.js";
import { missingRunLivenessCandidatesQuery } from "./run-liveness-backfill-query.js";

export interface ActivityFilters {
  companyId: string;
  agentId?: string;
  entityType?: string;
  entityId?: string;
  limit?: number;
  readCondition?: SQL<boolean>;
  skillCondition?: SQL;
  dashboardUserId?: string | null;
}

const DEFAULT_ACTIVITY_LIMIT = 100;
const MAX_ACTIVITY_LIMIT = 500;

export function normalizeActivityLimit(limit: number | undefined) {
  if (!Number.isFinite(limit)) return DEFAULT_ACTIVITY_LIMIT;
  return Math.max(1, Math.min(MAX_ACTIVITY_LIMIT, Math.floor(limit ?? DEFAULT_ACTIVITY_LIMIT)));
}

const RUN_LIVENESS_BACKFILL_BATCH = 20;
// Runs finalize with a liveness classification. The backfill only repairs rows
// that missed it (older rows or a failed finalization), so a delay is safe.
const RUN_LIVENESS_CLEAN_TTL_MS = 10 * 60_000;
const RUN_LIVENESS_CLEAN_MAX_ENTRIES = 10_000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A person-facing name for an activity actor, so readers never see a raw id such as local-board. */
export function activityActorFallbackName(actorType: string, actorId: string) {
  if (actorType === "user") return actorId === "local-board" ? "Board" : "A board member";
  if (actorType === "agent") return "An agent";
  if (actorType === "plugin") return "A plugin";
  return "Paperclip";
}

/** Wake reasons recorded when a person presses Retry on a failed run or task. */
const PERSON_RETRY_WAKE_REASONS = new Set(["retry_failed_run", "task_retry"]);

export type RunRetriedBy = { kind: "person"; personName: string; summary: string } | { kind: "automatic"; summary: string };

/**
 * Who started a retry run, in plain words. A run's own invocation fields do
 * not say this: a person's Retry is an on-demand run whose responsible user
 * may also own automatic retries. The run's wake request records whether a
 * person pressed Retry; automatic recovery creates an automation run. Returns
 * null for a run that is not a retry or whose starter is not recorded, rather
 * than guessing.
 */
export function describeRunRetry(
  run: { retryOfRunId: string | null; taskRetryRequestId?: string | null; invocationSource: string | null },
  wake: { reason: string | null; requestedByActorType: string | null } | null,
  personName: string | null,
): RunRetriedBy | null {
  if (!run.retryOfRunId && !run.taskRetryRequestId) return null;
  // The run's own start decides first: automatic recovery after a person's
  // Task Retry inherits that Retry's request, but the person did not start it.
  if (run.invocationSource === "automation") {
    return { kind: "automatic", summary: "Paperclip retried the failed run automatically; no person pressed Retry." };
  }
  if (wake?.requestedByActorType === "user" && wake.reason && PERSON_RETRY_WAKE_REASONS.has(wake.reason)) {
    const name = personName?.trim() || "A board member";
    return { kind: "person", personName: name, summary: `${name} pressed Retry on the failed run. Paperclip did not retry it automatically.` };
  }
  return null;
}

export function activityService(db: Db) {
  const scheduledLivenessBackfills = new Set<string>();
  // Issues whose last backfill pass left no missing liveness, keyed like
  // `scheduledLivenessBackfills`. Values are the time the skip window ends.
  // The map keeps insertion order, so the first entry is the oldest.
  const livenessCleanUntil = new Map<string, number>();
  function rememberLivenessClean(key: string) {
    livenessCleanUntil.delete(key);
    livenessCleanUntil.set(key, Date.now() + RUN_LIVENESS_CLEAN_TTL_MS);
    while (livenessCleanUntil.size > RUN_LIVENESS_CLEAN_MAX_ENTRIES) {
      const oldest = livenessCleanUntil.keys().next().value;
      if (oldest === undefined) break;
      livenessCleanUntil.delete(oldest);
    }
  }
  const issueEntityUuid = sql<string | null>`case when ${activityLog.entityType} = 'issue' then ${textAsUuid(activityLog.entityId)} else null end`;
  const summarizedUsageJson = sql<Record<string, unknown> | null>`
    case
      when ${heartbeatRuns.usageJson} is null then null
      else jsonb_strip_nulls(jsonb_build_object(
        'inputTokens', coalesce(${heartbeatRuns.usageJson} -> 'inputTokens', ${heartbeatRuns.usageJson} -> 'input_tokens'),
        'input_tokens', coalesce(${heartbeatRuns.usageJson} -> 'input_tokens', ${heartbeatRuns.usageJson} -> 'inputTokens'),
        'outputTokens', coalesce(${heartbeatRuns.usageJson} -> 'outputTokens', ${heartbeatRuns.usageJson} -> 'output_tokens'),
        'output_tokens', coalesce(${heartbeatRuns.usageJson} -> 'output_tokens', ${heartbeatRuns.usageJson} -> 'outputTokens'),
        'cachedInputTokens', coalesce(
          ${heartbeatRuns.usageJson} -> 'cachedInputTokens',
          ${heartbeatRuns.usageJson} -> 'cached_input_tokens',
          ${heartbeatRuns.usageJson} -> 'cache_read_input_tokens'
        ),
        'cached_input_tokens', coalesce(
          ${heartbeatRuns.usageJson} -> 'cached_input_tokens',
          ${heartbeatRuns.usageJson} -> 'cachedInputTokens',
          ${heartbeatRuns.usageJson} -> 'cache_read_input_tokens'
        ),
        'cache_read_input_tokens', coalesce(
          ${heartbeatRuns.usageJson} -> 'cache_read_input_tokens',
          ${heartbeatRuns.usageJson} -> 'cached_input_tokens',
          ${heartbeatRuns.usageJson} -> 'cachedInputTokens'
        ),
        'billingType', coalesce(${heartbeatRuns.usageJson} -> 'billingType', ${heartbeatRuns.usageJson} -> 'billing_type'),
        'billing_type', coalesce(${heartbeatRuns.usageJson} -> 'billing_type', ${heartbeatRuns.usageJson} -> 'billingType'),
        'costUsd', coalesce(
          ${heartbeatRuns.usageJson} -> 'costUsd',
          ${heartbeatRuns.usageJson} -> 'cost_usd',
          ${heartbeatRuns.usageJson} -> 'total_cost_usd'
        ),
        'cost_usd', coalesce(
          ${heartbeatRuns.usageJson} -> 'cost_usd',
          ${heartbeatRuns.usageJson} -> 'costUsd',
          ${heartbeatRuns.usageJson} -> 'total_cost_usd'
        ),
        'total_cost_usd', coalesce(
          ${heartbeatRuns.usageJson} -> 'total_cost_usd',
          ${heartbeatRuns.usageJson} -> 'cost_usd',
          ${heartbeatRuns.usageJson} -> 'costUsd'
        )
      ))
    end
  `.as("usageJson");
  // A denied user needs the selected connection's name to repair their task.
  // Other readers need the connection's existing human sharing permission.
  // A malformed present Stop receipt must stay unconfirmed, not disappear.
  const summarizedResultJson = (viewerUserId: string | null) => sql<Record<string, unknown> | null>`
    case
      when ${heartbeatRuns.resultJson} is null then null
      else jsonb_strip_nulls(jsonb_build_object(
        'conversationReset', ${heartbeatRuns.resultJson} -> 'conversationReset',
        'executionCancellation', case when ${heartbeatRuns.resultJson} ? 'executionCancellation'
          then jsonb_build_object('state', case
            when jsonb_typeof(${heartbeatRuns.resultJson} -> 'executionCancellation') = 'object'
              and ${heartbeatRuns.resultJson} #>> '{executionCancellation,state}' in ('requested', 'acknowledged')
            then ${heartbeatRuns.resultJson} #>> '{executionCancellation,state}' else 'unknown' end) end,
        'nativeCancellation', case
          when jsonb_typeof(${heartbeatRuns.resultJson} -> 'nativeCancellation') = 'object'
            and ${heartbeatRuns.resultJson} #>> '{nativeCancellation,schema}' = 'paperclip.native-cancellation.v1'
            and ${heartbeatRuns.resultJson} #>> '{nativeCancellation,runId}' = ${heartbeatRuns.id}::text
            and ${heartbeatRuns.resultJson} #>> '{nativeCancellation,companyId}' = ${heartbeatRuns.companyId}::text
            and ${heartbeatRuns.resultJson} #>> '{nativeCancellation,dispatchState}' in ('pending', 'acknowledged')
          then jsonb_build_object('schema', 'paperclip.native-cancellation.v1',
            'runId', ${heartbeatRuns.id}, 'companyId', ${heartbeatRuns.companyId},
            'dispatchState', ${heartbeatRuns.resultJson} #>> '{nativeCancellation,dispatchState}') end,
        'configurationIncomplete', case
          when ${heartbeatRuns.resultJson} -> 'configurationIncomplete' ->> 'reason' = 'workspace_base_ref_unresolved'
          then jsonb_build_object('reason', 'workspace_base_ref_unresolved')
          when ${heartbeatRuns.errorCode} = 'configuration_incomplete'
          and (${heartbeatRuns.resultJson} #>> '{configurationIncomplete,selectionFailure}' = 'ai_connection_credential_not_shared'
            or ${heartbeatRuns.error} = 'This credential is not shared with the responsible user')
          then jsonb_build_object(
            'selectionFailure', case when ${heartbeatRuns.resultJson} #>> '{configurationIncomplete,selectionFailure}' = 'ai_connection_credential_not_shared'
              then 'ai_connection_credential_not_shared' end,
            'credentialAccess', jsonb_build_object(
              'connectionName', ${credentialAccessConnectionNameSql(viewerUserId)}
            )
          ) end,
        'workspaceRestoreFailure', case when ${heartbeatRuns.resultJson} ->> 'workspaceRestoreFailure'
          in (${workspaceRestoreFailureCodesSql})
          then ${heartbeatRuns.resultJson} -> 'workspaceRestoreFailure' end,
        'workspaceRestorePath', case when length(${heartbeatRuns.resultJson} ->> 'workspaceRestorePath') <= 180
          then ${heartbeatRuns.resultJson} -> 'workspaceRestorePath' end,
        -- A failed /swarm offers Retry unless the swarm route said the person must
        -- change something first (task-interruption-presentation.ts decides the same).
        'providerFailure', case when ${heartbeatRuns.errorCode} = 'antigravity_swarm_unavailable'
          and jsonb_typeof(${heartbeatRuns.resultJson} -> 'providerFailure') = 'object'
          then jsonb_strip_nulls(jsonb_build_object(
            'provider', ${heartbeatRuns.resultJson} #>> '{providerFailure,provider}',
            'retryability', ${heartbeatRuns.resultJson} #>> '{providerFailure,retryability}')) end,
        'finalResponseRecorded', case when jsonb_typeof(${heartbeatRuns.resultJson} -> 'finalResponseRecorded') = 'boolean'
          then ${heartbeatRuns.resultJson} -> 'finalResponseRecorded' end,
        'billingType', coalesce(${heartbeatRuns.resultJson} -> 'billingType', ${heartbeatRuns.resultJson} -> 'billing_type'),
        'billing_type', coalesce(${heartbeatRuns.resultJson} -> 'billing_type', ${heartbeatRuns.resultJson} -> 'billingType'),
        'costUsd', coalesce(
          ${heartbeatRuns.resultJson} -> 'costUsd',
          ${heartbeatRuns.resultJson} -> 'cost_usd',
          ${heartbeatRuns.resultJson} -> 'total_cost_usd'
        ),
        'cost_usd', coalesce(
          ${heartbeatRuns.resultJson} -> 'cost_usd',
          ${heartbeatRuns.resultJson} -> 'costUsd',
          ${heartbeatRuns.resultJson} -> 'total_cost_usd'
        ),
        'total_cost_usd', coalesce(
          ${heartbeatRuns.resultJson} -> 'total_cost_usd',
          ${heartbeatRuns.resultJson} -> 'cost_usd',
          ${heartbeatRuns.resultJson} -> 'costUsd'
        ),
        'stopReason', ${heartbeatRuns.resultJson} -> 'stopReason',
        'effectiveTimeoutSec', ${heartbeatRuns.resultJson} -> 'effectiveTimeoutSec',
        'effectiveTimeoutMs', ${heartbeatRuns.resultJson} -> 'effectiveTimeoutMs',
        'timeoutConfigured', ${heartbeatRuns.resultJson} -> 'timeoutConfigured',
        'timeoutSource', ${heartbeatRuns.resultJson} -> 'timeoutSource',
        'timeoutFired', ${heartbeatRuns.resultJson} -> 'timeoutFired'
      ))
    end
  `.as("resultJson");

  function countValue(value: unknown) {
    const parsed = Number(value ?? 0);
    return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
  }

  function dateValue(value: unknown) {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value === "string" || typeof value === "number") {
      const parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    return null;
  }

  function latestDate(...values: unknown[]) {
    let latest: Date | null = null;
    for (const value of values) {
      const parsed = dateValue(value);
      if (!parsed) continue;
      if (!latest || parsed.getTime() > latest.getTime()) latest = parsed;
    }
    return latest;
  }

  function asRecord(value: unknown): Record<string, unknown> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  }

  function readNumber(value: unknown) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  async function backfillMissingRunLivenessForIssue(companyId: string, issueId: string) {
    const runs = await missingRunLivenessCandidatesQuery(db, companyId, issueId, RUN_LIVENESS_BACKFILL_BATCH);

    if (runs.length === 0) return 0;

    const issue = await db
      .select({
        status: issues.status,
        title: issues.title,
        description: issues.description,
        workMode: issues.workMode,
      })
      .from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)))
      .then((rows) => rows[0] ?? null);

    for (const run of runs) {
      const context = asRecord(run.contextSnapshot);
      const continuationAttempt =
        readNumber(context?.continuationAttempt) ??
        readNumber(context?.livenessContinuationAttempt) ??
        run.continuationAttempt ??
        0;

      const [commentStats] = await db
        .select({
          count: sql<number>`count(*)::int`,
          latestAt: sql<Date | null>`max(${issueComments.createdAt})`,
        })
        .from(issueComments)
        .where(
          and(
            eq(issueComments.companyId, companyId),
            eq(issueComments.issueId, issueId),
            eq(issueComments.createdByRunId, run.id),
          ),
        );

      const [documentStats] = await db
        .select({
          count: sql<number>`count(*)::int`,
          planCount: sql<number>`count(*) filter (where ${issueDocuments.key} = 'plan')::int`,
          latestAt: sql<Date | null>`max(${documentRevisions.createdAt})`,
        })
        .from(documentRevisions)
        .innerJoin(issueDocuments, eq(documentRevisions.documentId, issueDocuments.documentId))
        .where(
          and(
            eq(documentRevisions.companyId, companyId),
            eq(documentRevisions.createdByRunId, run.id),
            eq(issueDocuments.companyId, companyId),
            eq(issueDocuments.issueId, issueId),
            sql`${issueDocuments.key} != ${ISSUE_CONTINUATION_SUMMARY_DOCUMENT_KEY}`,
          ),
        );

      const [workProductStats] = await db
        .select({
          count: sql<number>`count(*)::int`,
          latestAt: sql<Date | null>`max(${issueWorkProducts.createdAt})`,
        })
        .from(issueWorkProducts)
        .where(
          and(
            eq(issueWorkProducts.companyId, companyId),
            eq(issueWorkProducts.issueId, issueId),
            eq(issueWorkProducts.createdByRunId, run.id),
          ),
        );

      const [workspaceOperationStats] = await db
        .select({
          count: sql<number>`count(*)::int`,
          latestAt: sql<Date | null>`max(${workspaceOperations.startedAt})`,
        })
        .from(workspaceOperations)
        .where(and(eq(workspaceOperations.companyId, companyId), eq(workspaceOperations.heartbeatRunId, run.id)));

      const [activityStats] = await db
        .select({
          count: sql<number>`count(*)::int`,
          latestAt: sql<Date | null>`max(${activityLog.createdAt})`,
        })
        .from(activityLog)
        .where(and(eq(activityLog.companyId, companyId), eq(activityLog.runId, run.id)));

      const [eventStats] = await db
        .select({
          count: sql<number>`count(*) filter (where ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error'))::int`,
          latestAt: sql<Date | null>`max(${heartbeatRunEvents.createdAt}) filter (where ${heartbeatRunEvents.eventType} not in ('lifecycle', 'adapter.invoke', 'error'))`,
        })
        .from(heartbeatRunEvents)
        .where(and(eq(heartbeatRunEvents.companyId, companyId), eq(heartbeatRunEvents.runId, run.id)));

      const classification = classifyRunLiveness({
        runStatus: run.status,
        issue,
        resultJson: asRecord(run.resultJson),
        stdoutExcerpt: run.stdoutExcerpt,
        stderrExcerpt: run.stderrExcerpt,
        error: run.error,
        errorCode: run.errorCode,
        continuationAttempt,
        evidence: {
          issueCommentsCreated: countValue(commentStats?.count),
          documentRevisionsCreated: countValue(documentStats?.count),
          planDocumentRevisionsCreated: countValue(documentStats?.planCount),
          workProductsCreated: countValue(workProductStats?.count),
          workspaceOperationsCreated: countValue(workspaceOperationStats?.count),
          activityEventsCreated: countValue(activityStats?.count),
          toolOrActionEventsCreated: countValue(eventStats?.count),
          latestEvidenceAt: latestDate(
            commentStats?.latestAt,
            documentStats?.latestAt,
            workProductStats?.latestAt,
            workspaceOperationStats?.latestAt,
            activityStats?.latestAt,
            eventStats?.latestAt,
          ),
        },
      });

      await db
        .update(heartbeatRuns)
        .set({
          livenessState: classification.livenessState,
          livenessReason: classification.livenessReason,
          continuationAttempt: classification.continuationAttempt,
          lastUsefulActionAt: classification.lastUsefulActionAt,
          nextAction: classification.nextAction,
          updatedAt: new Date(),
        })
        .where(and(eq(heartbeatRuns.id, run.id), isNull(heartbeatRuns.livenessState)));
    }
    return runs.length;
  }

  function scheduleRunLivenessBackfill(companyId: string, issueId: string) {
    const key = `${companyId}:${issueId}`;
    if (scheduledLivenessBackfills.has(key)) return;
    const cleanUntil = livenessCleanUntil.get(key);
    if (cleanUntil !== undefined) {
      if (cleanUntil > Date.now()) return;
      livenessCleanUntil.delete(key);
    }
    scheduledLivenessBackfills.add(key);
    void backfillMissingRunLivenessForIssue(companyId, issueId)
      .then((found) => {
        // A partial batch means this pass classified every remaining candidate.
        // Skip this issue for a while, so page reads do not repeat the lookup.
        if (found < RUN_LIVENESS_BACKFILL_BATCH) rememberLivenessClean(key);
      })
      .catch((err: unknown) => {
        logger.warn({ err, companyId, issueId }, "run liveness backfill failed");
      })
      .finally(() => {
        scheduledLivenessBackfills.delete(key);
      });
  }

  type PrecomputedExecutionProjections = Promise<
    ReadonlyMap<string, Awaited<ReturnType<typeof executionProjectionsForRuns>> extends Map<string, infer V> ? V : never>
  >;

  const runProjectionRestColumns = (viewerUserId: string | null) => ({
    workPreview: runWorkPreview, runtimeMode: heartbeatRuns.runtimeMode,
    wakeupRequestId: heartbeatRuns.wakeupRequestId, status: heartbeatRuns.status, agentId: heartbeatRuns.agentId,
    adapterType: agents.adapterType, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt,
    createdAt: heartbeatRuns.createdAt, invocationSource: heartbeatRuns.invocationSource,
    responsibleUserId: heartbeatRuns.responsibleUserId, errorCode: heartbeatRuns.errorCode,
    error: sql<string | null>`case when ${heartbeatRuns.status} = 'failed'
      and ${heartbeatRuns.errorCode} = 'native_provider_model_rejected' then left(${heartbeatRuns.error}, 2000)
      when ${heartbeatRuns.status} = 'failed' and ${heartbeatRuns.error} = 'This credential is not shared with the responsible user'
      then 'This credential is not shared with the responsible user' else null end`,
    usageJson: summarizedUsageJson, resultJson: summarizedResultJson(viewerUserId),
    failureCause: sql<string | null>`case when jsonb_typeof(${heartbeatRuns.resultJson} -> 'failureCause') = 'string'
      then left(${heartbeatRuns.resultJson} ->> 'failureCause', ${RUN_FAILURE_CAUSE_MAX_LENGTH + 1}) end`,
    logBytes: heartbeatRuns.logBytes, retryOfRunId: heartbeatRuns.retryOfRunId,
    scheduledRetryAt: heartbeatRuns.scheduledRetryAt, scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
    scheduledRetryReason: heartbeatRuns.scheduledRetryReason, livenessState: heartbeatRuns.livenessState,
    livenessReason: heartbeatRuns.livenessReason, continuationAttempt: heartbeatRuns.continuationAttempt,
    lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt, nextAction: heartbeatRuns.nextAction,
    wakeCommentIds: sql<string[] | null>`${heartbeatRuns.contextSnapshot} -> 'wakeCommentIds'`,
    firstTurnCommentIds: acceptedFirstTurnCommentIdsSql(heartbeatRuns),
    queuedCommentSourceWakeIds: sql<string[] | null>`${heartbeatRuns.contextSnapshot} -> 'queuedCommentSourceWakeIds'`,
    triggeringChatInputId: sql<string | null>`case when ${heartbeatRuns.contextSnapshot} ->> 'wakeReason' = 'issue_commented'
      then coalesce(${heartbeatRuns.contextSnapshot} ->> 'interactionId',
        ${heartbeatRuns.contextSnapshot} ->> 'wakeCommentId', ${heartbeatRuns.contextSnapshot} ->> 'commentId') end`,
    wakeCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'wakeCommentId'`,
    contextCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'commentId'`,
    contextIssueId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`,
    taskRetryRequestId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'taskRetryRequestId'`,
  });

  const sampleProjectedRunSelect = (viewerUserId: string | null) =>
    db.select({ runId: heartbeatRuns.id, ...runProjectionRestColumns(viewerUserId) }).from(heartbeatRuns)
      .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)));
  type ProjectedRunRow = Awaited<ReturnType<typeof sampleProjectedRunSelect>>[number];

  async function enrichRunsForIssues(
    companyId: string,
    runsByIssue: ReadonlyMap<string, ProjectedRunRow[]>,
    precomputedExecutionProjections?: PrecomputedExecutionProjections,
  ) {
    const allRuns = [...runsByIssue.values()].flat();
    const runIds = [...new Set(allRuns.map((run) => run.runId))];
    if (runIds.length === 0) {
      return new Map([...runsByIssue.keys()].map((id) => [id, [] as Array<ReturnType<typeof formatRun>>]));
    }
    const exhaustionRowsQuery = db.select({ runId: heartbeatRunEvents.runId, message: heartbeatRunEvents.message })
      .from(heartbeatRunEvents)
      .where(and(eq(heartbeatRunEvents.companyId, companyId), inUuidArray(heartbeatRunEvents.runId, runIds),
        eq(heartbeatRunEvents.eventType, "lifecycle"), sql`${heartbeatRunEvents.message} like 'Bounded retry exhausted%'`))
      .orderBy(asc(heartbeatRunEvents.runId), desc(heartbeatRunEvents.id));

    const leaseRowsQuery = db.select({
      lease: environmentLeases,
      environment: { id: environments.id, name: environments.name, driver: environments.driver },
    }).from(environmentLeases)
      .innerJoin(environments, eq(environmentLeases.environmentId, environments.id))
      .where(and(eq(environmentLeases.companyId, companyId), inUuidArray(environmentLeases.heartbeatRunId, runIds)))
      .orderBy(desc(environmentLeases.lastUsedAt), desc(environmentLeases.createdAt), desc(environmentLeases.id));

    const restoreFailureIssueIds = [...runsByIssue.entries()]
      .filter(([issueId, issueRuns]) => UUID_PATTERN.test(issueId) && issueRuns.some((run) => hasWorkspaceRestoreFailure(run.resultJson)))
      .map(([issueId]) => issueId);
    const savedPlansQuery = restoreFailureIssueIds.length
      ? db.select({ issueId: issueDocuments.issueId, revisionId: documentRevisions.id, runId: documentRevisions.createdByRunId })
          .from(issueDocuments)
          .innerJoin(documents, and(eq(documents.id, issueDocuments.documentId), eq(documents.companyId, companyId)))
          .innerJoin(documentRevisions, and(eq(documentRevisions.id, documents.latestRevisionId),
            eq(documentRevisions.documentId, documents.id), eq(documentRevisions.companyId, companyId)))
          .where(and(eq(issueDocuments.companyId, companyId), inUuidArray(issueDocuments.issueId, restoreFailureIssueIds), eq(issueDocuments.key, "plan")))
      : Promise.resolve([]);

    const retryWakeId = (run: ProjectedRunRow) => run.taskRetryRequestId && UUID_PATTERN.test(run.taskRetryRequestId)
      ? run.taskRetryRequestId : run.retryOfRunId ? run.wakeupRequestId : null;
    const retryWakeIds = [...new Set(allRuns.flatMap((run) => { const id = retryWakeId(run); return id ? [id] : []; }))];
    const retryWakesQuery = retryWakeIds.length
      ? db.select({
          id: agentWakeupRequests.id, reason: agentWakeupRequests.reason,
          requestedByActorType: agentWakeupRequests.requestedByActorType, requestedByActorId: agentWakeupRequests.requestedByActorId,
        }).from(agentWakeupRequests)
          .where(and(eq(agentWakeupRequests.companyId, companyId), inUuidArray(agentWakeupRequests.id, retryWakeIds)))
      : Promise.resolve([]);

    const executionProjectionsPromise = precomputedExecutionProjections
      ? precomputedExecutionProjections.then(async (precomputed) => {
          const missingRunIds = runIds.filter((id) => !precomputed.has(id));
          if (missingRunIds.length === 0) return precomputed;
          const fetched = await executionProjectionsForRuns(db, companyId, missingRunIds, new Date(), { retryDatabaseReads: true });
          const merged = new Map(precomputed);
          for (const [id, value] of fetched) merged.set(id, value);
          return merged;
        })
      : executionProjectionsForRuns(db, companyId, runIds, new Date(), { retryDatabaseReads: true });

    const [exhaustionRows, leaseRows, executionByRunId, savedPlans, retryWakes] = await Promise.all([
      exhaustionRowsQuery, leaseRowsQuery, executionProjectionsPromise, savedPlansQuery, retryWakesQuery,
    ]);
    const savedPlanByIssueId = new Map(savedPlans.map((plan) => [plan.issueId, plan]));
    const retryWakeById = new Map(retryWakes.map((wake) => [wake.id, wake]));
    const retryPersonIds = [...new Set(retryWakes.flatMap((wake) =>
      wake.requestedByActorType === "user" && wake.requestedByActorId && wake.requestedByActorId !== "local-board" ? [wake.requestedByActorId] : []))];
    const retryPersonNames = new Map((retryPersonIds.length
      ? await db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(sql`${authUsers.id} = any(${sql.param(retryPersonIds)}::text[])`)
      : []).filter((row) => row.name?.trim()).map((row) => [row.id, row.name!.trim()]));
    const retriedBy = (run: ProjectedRunRow) => {
      const wakeId = retryWakeId(run);
      const wake = wakeId ? retryWakeById.get(wakeId) ?? null : null;
      const actorId = wake?.requestedByActorId ?? null;
      const personName = wake?.requestedByActorType === "user" && actorId
        ? retryPersonNames.get(actorId) ?? activityActorFallbackName("user", actorId) : null;
      return describeRunRetry(run, wake, personName);
    };
    const retryExhaustedReasonByRunId = new Map<string, string>();
    for (const row of exhaustionRows) {
      if (!row.message || retryExhaustedReasonByRunId.has(row.runId)) continue;
      retryExhaustedReasonByRunId.set(row.runId, row.message);
    }
    const leaseByRunId = new Map<string, (typeof leaseRows)[number]>();
    for (const row of leaseRows) {
      if (row.lease.heartbeatRunId && !leaseByRunId.has(row.lease.heartbeatRunId)) {
        leaseByRunId.set(row.lease.heartbeatRunId, row);
      }
    }
    function formatRun(issueId: string, run: ProjectedRunRow) {
      const savedPlan = savedPlanByIssueId.get(issueId);
      const leaseRow = leaseByRunId.get(run.runId);
      const leaseMetadata = leaseRow?.lease.metadata ?? null;
      const workspacePath = typeof leaseMetadata?.remoteCwd === "string" && leaseMetadata.remoteCwd.trim().length > 0
        ? leaseMetadata.remoteCwd
        : typeof leaseMetadata?.remoteWorkspacePath === "string" && leaseMetadata.remoteWorkspacePath.trim().length > 0
          ? leaseMetadata.remoteWorkspacePath : null;
      return {
        ...run,
        failureCause: normalizeRunFailureCause(run.failureCause),
        resultJson: run.resultJson ? {
          ...run.resultJson,
          ...(Object.hasOwn(run.resultJson, "workspaceRestorePath") ? { workspaceRestorePath: safeWorkspaceRestorePath(run.resultJson.workspaceRestorePath) } : {}),
          ...(hasWorkspaceRestoreFailure(run.resultJson) && savedPlan?.runId === run.runId ? { savedPlanRevisionId: savedPlan.revisionId } : {}),
        } : null,
        execution: executionByRunId.get(run.runId) ?? null,
        environment: leaseRow ? { id: leaseRow.environment.id, name: leaseRow.environment.name, driver: leaseRow.environment.driver } : null,
        environmentLease: leaseRow ? {
          id: leaseRow.lease.id, status: leaseRow.lease.status, leasePolicy: leaseRow.lease.leasePolicy,
          provider: leaseRow.lease.provider, providerLeaseId: leaseRow.lease.providerLeaseId,
          executionWorkspaceId: leaseRow.lease.executionWorkspaceId, workspacePath,
          failureReason: leaseRow.lease.failureReason, cleanupStatus: leaseRow.lease.cleanupStatus,
          acquiredAt: leaseRow.lease.acquiredAt, releasedAt: leaseRow.lease.releasedAt,
        } : null,
        retryExhaustedReason: retryExhaustedReasonByRunId.get(run.runId) ?? null,
        retriedBy: retriedBy(run),
      };
    }
    return new Map([...runsByIssue.entries()].map(([issueId, issueRuns]) => [issueId, issueRuns.map((run) => formatRun(issueId, run))]));
  }

  return {
    list: async (filters: ActivityFilters) => {
      if (filters.entityType === "case") return [];
      const limit = normalizeActivityLimit(filters.limit);
      const limitLiteral = sqlPositiveIntLiteral(limit);
      const joinsIssues = !filters.entityType || filters.entityType === "issue";
      const needsDashboardActivityFilter = !filters.entityType || isDashboardActivity(filters.entityType);
      const needsConversationFilter = !filters.entityType
        || ["issue", "issue_comment", "issue_document"].includes(filters.entityType);
      const skillCondition = filters.skillCondition
        ?? await skillAccessService(db).activityCondition(filters.companyId, filters.entityType);
      const conditions: SQL[] = [
        eq(activityLog.companyId, filters.companyId),
        skillCondition,
        ...(needsDashboardActivityFilter ? [dashboardActivityCondition(filters.dashboardUserId)] : []),
        ...(needsConversationFilter ? [dashboardAuditConversationCondition(filters.dashboardUserId, { joinedIssues: joinsIssues })] : []),
        ...(!filters.entityType ? [sql<boolean>`${activityLog.entityType} <> 'case'`] : []),
      ];
      if (filters.agentId) conditions.push(eq(activityLog.agentId, filters.agentId));
      if (filters.entityType) conditions.push(eq(activityLog.entityType, filters.entityType));
      if (filters.entityId) conditions.push(eq(activityLog.entityId, filters.entityId));
      if (joinsIssues) {
        conditions.push(or(
          sql`${activityLog.entityType} != 'issue'`,
          and(visibleIssueCondition(), filters.readCondition ?? sql<boolean>`true`),
        )!);
      }

      const optionalIssuesJoinSql = joinsIssues
        ? sql`left join ${issues} on ${activityLog.entityType} = 'issue'
            and ${issues.companyId} = ${activityLog.companyId} and ${issues.id} = ${issueEntityUuid}`
        : sql``;
      const matchedSubquery = sql`(
        select inner_matched.matched_id,
          row_number() over (order by inner_matched.matched_created_at desc, inner_matched.matched_id desc) as ord
        from (
          select ${activityLog.id} as matched_id, ${activityLog.createdAt} as matched_created_at
          from ${activityLog}
          ${optionalIssuesJoinSql}
          where ${and(...conditions)}
          order by ${activityLog.createdAt} desc
          limit ${limitLiteral}
        ) inner_matched
      ) as matched`;

      return db.select({ activityLog }).from(activityLog)
        .innerJoin(matchedSubquery, sql`${activityLog.id} = matched.matched_id`)
        .where(eq(activityLog.companyId, filters.companyId))
        .orderBy(sql`matched.ord asc`)
        .then((rows) => rows.map((r) => r.activityLog));
    },

    inputFactsForIssue: async (companyId: string, issueId: string, commentIds: string[]) => {
      if (!commentIds.length) return [];
      const commentId = sql<string>`${activityLog.details}->>'commentId'`;
      return db.selectDistinctOn([commentId, activityLog.action])
        .from(activityLog)
        .where(and(
          eq(activityLog.companyId, companyId),
          eq(activityLog.entityType, "issue"),
          eq(activityLog.entityId, issueId),
          inArray(commentId, commentIds),
          inArray(activityLog.action, ["issue.queued_comment_steered", "issue.comment_added"]),
          sql`${activityLog.details}->>'duplicate' is distinct from 'true'`,
        ))
        .orderBy(commentId, activityLog.action, asc(activityLog.createdAt), asc(activityLog.id));
    },

    inputFactsForIssues: async (
      companyId: string,
      commentIdsByIssue: ReadonlyMap<string, readonly string[]>,
      options: {
        minCreatedAt?: Date | null;
        minCreatedAtByIssue?: ReadonlyMap<string, Date>;
      } = {},
    ) => {
      const result = new Map<string, Array<typeof activityLog.$inferSelect>>();
      const nonEmptyIssueIds: string[] = [];
      const allCommentIds = new Set<string>();
      const allowedByIssue = new Map<string, Set<string>>();
      for (const [issueId, ids] of commentIdsByIssue) {
        result.set(issueId, []);
        if (ids.length === 0) continue;
        nonEmptyIssueIds.push(issueId);
        const allowed = new Set(ids);
        allowedByIssue.set(issueId, allowed);
        for (const id of allowed) allCommentIds.add(id);
      }
      if (nonEmptyIssueIds.length === 0 || allCommentIds.size === 0) return result;
      const commentId = sql<string>`${activityLog.details}->>'commentId'`;
      const hasAnyFloor = nonEmptyIssueIds.some(
        (issueId) => (options.minCreatedAtByIssue?.get(issueId) ?? options.minCreatedAt ?? null) !== null,
      );
      const perIssueMinIso = hasAnyFloor
        ? nonEmptyIssueIds.map((issueId) => {
            const floor = options.minCreatedAtByIssue?.get(issueId) ?? options.minCreatedAt ?? null;
            return floor ? floor.toISOString() : "-infinity";
          })
        : [];
      const rows = hasAnyFloor
        ? await db
            .selectDistinctOn([activityLog.entityId, commentId, activityLog.action], getTableColumns(activityLog))
            .from(activityLog)
            .innerJoin(
              sql`unnest(${sql.param(nonEmptyIssueIds)}::text[], ${sql.param(perIssueMinIso)}::text[]) as ti(issue_id, min_created_at_iso)`,
              and(
                sql`${activityLog.entityId} = ti.issue_id`,
                sql`${activityLog.createdAt} >= ti.min_created_at_iso::timestamptz`,
              ),
            )
            .where(and(
              eq(activityLog.companyId, companyId),
              eq(activityLog.entityType, "issue"),
              sql`(${activityLog.details}->>'commentId') = any(${sql.param([...allCommentIds])}::text[])`,
              inArray(activityLog.action, ["issue.queued_comment_steered", "issue.comment_added"]),
              sql`${activityLog.details}->>'duplicate' is distinct from 'true'`,
            ))
            .orderBy(asc(activityLog.entityId), asc(commentId), asc(activityLog.action), asc(activityLog.createdAt), asc(activityLog.id))
        : await db
            .selectDistinctOn([activityLog.entityId, commentId, activityLog.action])
            .from(activityLog)
            .where(and(
              eq(activityLog.companyId, companyId),
              eq(activityLog.entityType, "issue"),
              inArray(activityLog.entityId, nonEmptyIssueIds),
              sql`(${activityLog.details}->>'commentId') = any(${sql.param([...allCommentIds])}::text[])`,
              inArray(activityLog.action, ["issue.queued_comment_steered", "issue.comment_added"]),
              sql`${activityLog.details}->>'duplicate' is distinct from 'true'`,
            ))
            .orderBy(asc(activityLog.entityId), asc(commentId), asc(activityLog.action), asc(activityLog.createdAt), asc(activityLog.id));
      for (const row of rows) {
        const rowCommentId = typeof row.details?.commentId === "string" ? row.details.commentId : null;
        if (!rowCommentId || !allowedByIssue.get(row.entityId)?.has(rowCommentId)) continue;
        result.get(row.entityId)!.push(row);
      }
      return result;
    },

    /** Adds actorName to each row; agents and API readers name the actor without its raw id. */
    withActorNames: async <T extends { actorType: string; actorId: string; companyId: string }>(rows: T[]): Promise<Array<T & { actorName: string }>> => {
      // actorId is free text; only a UUID can name a row in agents.
      const agentIds = [...new Set(rows.filter(row => row.actorType === "agent" && UUID_PATTERN.test(row.actorId)).map(row => row.actorId))];
      const userIds = [...new Set(rows.filter(row => row.actorType === "user" && row.actorId !== "local-board").map(row => row.actorId))];
      const [agentRows, userRows] = await Promise.all([
        agentIds.length ? db.select({ id: agents.id, companyId: agents.companyId, name: agents.name }).from(agents).where(inUuidArray(agents.id, agentIds)) : [],
        userIds.length ? db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(sql`${authUsers.id} = any(${sql.param(userIds)}::text[])`) : [],
      ]);
      const agentNames = new Map(agentRows.map(row => [`${row.companyId}:${row.id}`, row.name]));
      const userNames = new Map(userRows.filter(row => row.name?.trim()).map(row => [row.id, row.name!.trim()]));
      return rows.map(row => ({ ...row, actorName: (row.actorType === "agent" ? agentNames.get(`${row.companyId}:${row.actorId}`)
        : row.actorType === "user" ? userNames.get(row.actorId) : undefined) ?? activityActorFallbackName(row.actorType, row.actorId) }));
    },

    forIssue: (issueId: string, limit?: number, companyId?: string) => {
      const companyPredicate = companyId
        ? eq(activityLog.companyId, companyId)
        : sql`${activityLog.companyId} = (select company_id from issues where id = ${issueId})`;
      const orderCols = [desc(activityLog.createdAt), desc(activityLog.id)] as const;
      const issueBranchBase = db
        .select()
        .from(activityLog)
        .where(
          and(
            ...(companyId ? [eq(activityLog.companyId, companyId)] : []),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issueId),
          ),
        );
      const projectBranchBase = db
        .select()
        .from(activityLog)
        .where(
          and(
            companyPredicate,
            eq(activityLog.entityType, "project"),
            eq(activityLog.action, "project.created"),
            sql`${activityLog.details}->>'sourceIssueId' = ${issueId}`,
          ),
        );
      const skillBranchBase = db
        .select()
        .from(activityLog)
        .where(
          and(
            companyPredicate,
            eq(activityLog.entityType, "company_skill"),
            eq(activityLog.action, "company.skill_created"),
            sql`${activityLog.details}->>'sourceIssueId' = ${issueId}`,
          ),
        );
      const combined = limit === undefined
        ? unionAll(issueBranchBase, projectBranchBase, skillBranchBase)
          .orderBy(...orderCols)
        : unionAll(
            issueBranchBase.orderBy(...orderCols).limit(limit),
            projectBranchBase.orderBy(...orderCols).limit(limit),
            skillBranchBase.orderBy(...orderCols).limit(limit),
          )
          .orderBy(...orderCols)
          .limit(limit);
      return combined;
    },

    forIssues: async (companyId: string, issueIds: readonly string[], limitPerIssue = 50) => {
      const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
      const result = new Map<string, Array<typeof activityLog.$inferSelect>>(uniqueIssueIds.map((id) => [id, []]));
      if (uniqueIssueIds.length === 0) return result;
      const limitLiteral = sqlPositiveIntLiteral(limitPerIssue);
      const rankedSubquery = sql`(
        select combined_ranked.target_issue_id, combined_ranked.activity_id
        from (
          select combined.target_issue_id, combined.activity_id,
            row_number() over (
              partition by combined.target_issue_id
              order by combined.created_at desc, combined.activity_id desc
            ) as rn
          from (
            select ti.issue_id as target_issue_id, al.id as activity_id, al.created_at
            from unnest(${sql.param(uniqueIssueIds)}::text[]) as ti(issue_id)
            cross join lateral (
              select id, created_at
              from ${activityLog}
              where company_id = ${companyId}::uuid
                and entity_type = 'issue'
                and entity_id = ti.issue_id
              order by created_at desc, id desc
              limit ${limitLiteral}
            ) al
            union all
            select (details ->> 'sourceIssueId') as target_issue_id, id as activity_id, created_at
            from ${activityLog}
            where company_id = ${companyId}::uuid
              and entity_type in ('project', 'company_skill')
              and (
                (entity_type = 'project' and action = 'project.created')
                or (entity_type = 'company_skill' and action = 'company.skill_created')
              )
              and (details ->> 'sourceIssueId') = any(${sql.param(uniqueIssueIds)}::text[])
          ) combined
        ) combined_ranked
        where combined_ranked.rn <= ${limitLiteral}
      ) as ranked`;
      const rows = await db
        .select({ targetIssueId: sql<string>`ranked.target_issue_id`, activity: activityLog })
        .from(activityLog)
        .innerJoin(rankedSubquery, sql`${activityLog.id} = ranked.activity_id`)
        .where(eq(activityLog.companyId, companyId))
        .orderBy(sql`ranked.target_issue_id asc`, desc(activityLog.createdAt), desc(activityLog.id));
      for (const row of rows) {
        result.get(row.targetIssueId)?.push(row.activity);
      }
      return result;
    },

    runsForIssue: async (
      companyId: string,
      issueId: string,
      viewerUserId: string | null = null,
      limit?: number,
      selectedRunIds?: string[],
      // Read-only callers (the chat bootstrap) skip the background liveness
      // backfill: it writes to runs and outlives the request's own limits.
      // The task page's own `/runs` read still schedules it.
      options: {
        skipLivenessBackfill?: boolean;
        precomputedExecutionProjections?: PrecomputedExecutionProjections;
      } = {},
    ) => {
      if (selectedRunIds && !selectedRunIds.length) return [];
      if (!options.skipLivenessBackfill) scheduleRunLivenessBackfill(companyId, issueId);
      const runsQuery = db
        .select({
          runId: heartbeatRuns.id,
          ...runProjectionRestColumns(viewerUserId),
        })
        .from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          sql`(not exists (select 1 from ${issues} where ${issues.id} = ${issueId}
            and ${issues.companyId} = ${companyId} and ${issues.conversationAgentId} is not null)
            or coalesce(${heartbeatRuns.nativeIssueId}::text, ${heartbeatRuns.issueId}::text,
              ${heartbeatRuns.contextSnapshot} ->> 'issueId', ${heartbeatRuns.contextSnapshot} ->> 'taskId') = ${issueId})`,
          ...(selectedRunIds ? [inUuidArray(heartbeatRuns.id, selectedRunIds)] : []),
          sql`${heartbeatRuns.id} in (
            select hr.id from ${heartbeatRuns} hr where hr.company_id = ${companyId} and hr.issue_id = ${issueId}
            union
            select al.run_id from ${activityLog} al where al.company_id = ${companyId}
              and al.entity_type = 'issue' and al.entity_id = ${issueId} and al.run_id is not null)`,
        ))
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id));
      const runs = await (limit === undefined ? runsQuery : runsQuery.limit(limit));
      if (runs.length === 0) return [];
      const enriched = await enrichRunsForIssues(companyId, new Map([[issueId, runs]]), options.precomputedExecutionProjections);
      return enriched.get(issueId) ?? [];
    },

    runsForIssues: async (
      companyId: string,
      issueIds: readonly string[],
      viewerUserId: string | null = null,
      limitPerIssue = 2,
      options: {
        skipLivenessBackfill?: boolean;
        precomputedExecutionProjections?: PrecomputedExecutionProjections;
        conversationIssueIds?: ReadonlySet<string>;
      } = {},
    ) => {
      const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
      const validIssueIds = uniqueIssueIds.filter((id) => UUID_PATTERN.test(id));
      if (!options.skipLivenessBackfill) {
        for (const issueId of validIssueIds) scheduleRunLivenessBackfill(companyId, issueId);
      }
      const runsByIssue = new Map<string, ProjectedRunRow[]>(uniqueIssueIds.map((id) => [id, []]));
      if (validIssueIds.length === 0) return enrichRunsForIssues(companyId, runsByIssue);
      const limitLiteral = sqlPositiveIntLiteral(limitPerIssue);
      const preknownConvIds = options.conversationIssueIds
        ? validIssueIds.filter((id) => options.conversationIssueIds!.has(id))
        : null;
      const targetIssuesSource = preknownConvIds !== null
        ? sql`(
            select
              raw_ti.issue_id,
              ${preknownConvIds.length > 0
                ? sql`raw_ti.issue_id = any(${sql.param(preknownConvIds)}::uuid[])`
                : sql`false`} as is_conversation
            from unnest(${sql.param(validIssueIds)}::uuid[]) as raw_ti(issue_id)
          ) as ti`
        : sql`(
            select raw_ti.issue_id, coalesce(iss.conversation_agent_id is not null, false) as is_conversation
            from unnest(${sql.param(validIssueIds)}::uuid[]) as raw_ti(issue_id)
            left join ${issues} iss
              on iss.company_id = ${companyId}::uuid and iss.id = raw_ti.issue_id
          ) as ti`;
      const matchedRunsSubquery = sql`(
        select ti.issue_id::text as target_issue_id, top_runs.run_id
        from ${targetIssuesSource}
        cross join lateral (
          select combined_runs.run_id
          from (
            (
              select hr2.id as run_id, hr2.created_at
              from ${heartbeatRuns} hr2
              inner join ${agents} ag2
                on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
              where hr2.company_id = ${companyId}::uuid
                and hr2.issue_id = ti.issue_id
                and (
                  not ti.is_conversation
                  or coalesce(hr2.native_issue_id::text, hr2.issue_id::text) = ti.issue_id::text
                )
              order by hr2.created_at desc, hr2.id desc
              limit ${limitLiteral}
            )
            union
            (
              select hr2.id as run_id, hr2.created_at
              from (
                select distinct al.run_id
                from ${activityLog} al
                where al.company_id = ${companyId}::uuid
                  and al.entity_type = 'issue'
                  and al.entity_id = ti.issue_id::text
                  and al.run_id is not null
              ) al_runs
              inner join ${heartbeatRuns} hr2
                on hr2.id = al_runs.run_id and hr2.company_id = ${companyId}::uuid
              inner join ${agents} ag2
                on ag2.id = hr2.agent_id and ag2.company_id = hr2.company_id
              where hr2.issue_id is distinct from ti.issue_id
                and (
                  not ti.is_conversation
                  or coalesce(
                    hr2.native_issue_id::text,
                    hr2.issue_id::text,
                    hr2.context_snapshot ->> 'issueId',
                    hr2.context_snapshot ->> 'taskId'
                  ) = ti.issue_id::text
                )
              order by hr2.created_at desc, hr2.id desc
              limit ${limitLiteral}
            )
          ) combined_runs
          order by combined_runs.created_at desc, combined_runs.run_id desc
          limit ${limitLiteral}
        ) top_runs
      ) as matched_runs`;
      const projectedRows = await db
        .select({
          runId: heartbeatRuns.id,
          ...runProjectionRestColumns(viewerUserId),
          targetIssueId: sql<string>`matched_runs.target_issue_id`.as("target_issue_id"),
        })
        .from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .innerJoin(matchedRunsSubquery, sql`${heartbeatRuns.id} = matched_runs.run_id`)
        .where(eq(heartbeatRuns.companyId, companyId))
        .orderBy(sql`matched_runs.target_issue_id asc`, desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id));
      for (const row of projectedRows) {
        const { targetIssueId, ...run } = row;
        runsByIssue.get(targetIssueId)?.push(run);
      }
      return enrichRunsForIssues(companyId, runsByIssue, options.precomputedExecutionProjections);
    },

    issuesForRun: async (runId: string, readCondition: SQL<boolean>) => {
      const run = await db
        .select({
          companyId: heartbeatRuns.companyId,
          issueId: heartbeatRuns.issueId,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, runId))
        .then((rows) => rows[0] ?? null);
      if (!run) return [];

      const fromActivity = await db
        .selectDistinctOn([issues.id], {
          issueId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
        })
        .from(activityLog)
        .innerJoin(issues, sql`${issues.id} = ${issueEntityUuid}`)
        .where(
          and(
            eq(activityLog.companyId, run.companyId),
            eq(activityLog.runId, runId),
            eq(activityLog.entityType, "issue"),
            eq(issues.companyId, run.companyId),
            visibleIssueCondition(),
            readCondition,
          ),
        )
        .orderBy(issues.id);

      const contextIssueId = run.issueId;
      if (!contextIssueId) return fromActivity;
      if (fromActivity.some((issue) => issue.issueId === contextIssueId)) return fromActivity;

      const fromContext = await db
        .select({
          issueId: issues.id,
          identifier: issues.identifier,
          title: issues.title,
          status: issues.status,
          priority: issues.priority,
        })
        .from(issues)
        .where(
          and(
            eq(issues.companyId, run.companyId),
            eq(issues.id, contextIssueId),
            visibleIssueCondition(),
            readCondition,
          ),
        )
        .then((rows) => rows[0] ?? null);

      if (!fromContext) return fromActivity;
      return [fromContext, ...fromActivity];
    },

    create: (data: typeof activityLog.$inferInsert) => db.transaction(async tx => {
      if (data.entityType === "issue") await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpEvents, `task:${data.entityId}`);
      const [row] = await tx.insert(activityLog).values(data).returning();
      return row;
    }),
  };
}
