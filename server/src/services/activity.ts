import { queryWorkPreviewsForRuns, type WorkMark } from "./heartbeat/run-work-preview.js";
import { dashboardActivityCondition, dashboardAuditConversationCondition, isDashboardActivity } from "./responsibility-privacy.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { skillAccessService } from "./skill-access.js";
import { credentialAccessConnectionNameSql } from "./credential-access-visibility.js";
import { executionProjectionsForRuns, type ExecutionProjectionRunInput } from "./execution-projection.js";
import {
  buildMatchedRunsForIssuesSubquery,
  buildRankedActivityForIssuesSubquery,
  queryActivityEnvironmentLeasesForRuns,
  queryActivityInputFactsForIssues,
  queryActivityLivenessEventStatsForRuns,
  queryActivityRetryExhaustionForRuns,
} from "./activity-issue-queries.js";
import { queryIssuesForRun, type KnownRunForIssues } from "./activity-run-issues.js";
import { and, asc, desc, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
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
const normalizeAgentActorUuid = (actorId: string) => (UUID_PATTERN.test(actorId) ? actorId.toLowerCase() : null);

function resolveActivityActorName(
  row: { actorType: string; actorId: string },
  agentName: string | null | undefined,
  userName: string | null | undefined,
): string {
  if (row.actorType === "agent") return agentName ?? activityActorFallbackName(row.actorType, row.actorId);
  if (row.actorType === "user" && row.actorId !== "local-board" && userName?.trim()) return userName.trim();
  return activityActorFallbackName(row.actorType, row.actorId);
}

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
      else (
        select jsonb_strip_nulls(jsonb_build_object(
          'inputTokens', coalesce(u."inputTokens", u."input_tokens"),
          'input_tokens', coalesce(u."input_tokens", u."inputTokens"),
          'outputTokens', coalesce(u."outputTokens", u."output_tokens"),
          'output_tokens', coalesce(u."output_tokens", u."outputTokens"),
          'cachedInputTokens', coalesce(u."cachedInputTokens", u."cached_input_tokens", u."cache_read_input_tokens"),
          'cached_input_tokens', coalesce(u."cached_input_tokens", u."cachedInputTokens", u."cache_read_input_tokens"),
          'cache_read_input_tokens', coalesce(u."cache_read_input_tokens", u."cached_input_tokens", u."cachedInputTokens"),
          'billingType', coalesce(u."billingType", u."billing_type"),
          'billing_type', coalesce(u."billing_type", u."billingType"),
          'costUsd', coalesce(u."costUsd", u."cost_usd", u."total_cost_usd"),
          'cost_usd', coalesce(u."cost_usd", u."costUsd", u."total_cost_usd"),
          'total_cost_usd', coalesce(u."total_cost_usd", u."cost_usd", u."costUsd")
        ))
        from (select ${heartbeatRuns.usageJson} as raw offset 0) _raw,
        lateral jsonb_to_record(
          case when jsonb_typeof(_raw.raw) = 'object' then _raw.raw else '{}'::jsonb end
        ) as u(
          "inputTokens" jsonb,
          "input_tokens" jsonb,
          "outputTokens" jsonb,
          "output_tokens" jsonb,
          "cachedInputTokens" jsonb,
          "cached_input_tokens" jsonb,
          "cache_read_input_tokens" jsonb,
          "billingType" jsonb,
          "billing_type" jsonb,
          "costUsd" jsonb,
          "cost_usd" jsonb,
          "total_cost_usd" jsonb
        )
      )
    end
  `.as("usageJson");
  type ResultBundle = {
    resultJson: Record<string, unknown> | null;
    failureCause: string | null;
    execResult: Record<string, unknown> | null;
  };
  type ContextBundle = {
    wakeCommentIds: string[] | null;
    firstTurnCommentIds: string[] | null;
    queuedCommentSourceWakeIds: string[] | null;
    triggeringChatInputId: string | null;
    wakeCommentId: string | null;
    contextCommentId: string | null;
    contextIssueId: string | null;
    taskRetryRequestId: string | null;
    execCtx: Record<string, unknown>;
  };
  // A denied user needs the selected connection's name to repair their task.
  // Other readers need the connection's existing human sharing permission.
  // A malformed present Stop receipt must stay unconfirmed, not disappear.
  // Single-pass `jsonb_to_record` detoasts `result_json` once per row instead
  // of 30+ times across separate JSONB operators and execution-projection reads.
  const summarizedResultBundle = (viewerUserId: string | null) => sql<ResultBundle | null>`
    case
      when ${heartbeatRuns.resultJson} is null then null
      else (
        select jsonb_build_object(
          'resultJson', jsonb_strip_nulls(jsonb_build_object(
            'conversationReset', r."conversationReset",
            'executionCancellation', case when _raw.raw ? 'executionCancellation'
              then jsonb_build_object('state', case
                when jsonb_typeof(r."executionCancellation") = 'object'
                  and r."executionCancellation" ->> 'state' in ('requested', 'acknowledged')
                then r."executionCancellation" ->> 'state' else 'unknown' end) end,
            'nativeCancellation', case
              when jsonb_typeof(r."nativeCancellation") = 'object'
                and r."nativeCancellation" ->> 'schema' = 'paperclip.native-cancellation.v1'
                and r."nativeCancellation" ->> 'runId' = ${heartbeatRuns.id}::text
                and r."nativeCancellation" ->> 'companyId' = ${heartbeatRuns.companyId}::text
                and r."nativeCancellation" ->> 'dispatchState' in ('pending', 'acknowledged')
              then jsonb_build_object('schema', 'paperclip.native-cancellation.v1',
                'runId', ${heartbeatRuns.id}, 'companyId', ${heartbeatRuns.companyId},
                'dispatchState', r."nativeCancellation" ->> 'dispatchState') end,
            'configurationIncomplete', case
              when r."configurationIncomplete" ->> 'reason' = 'workspace_base_ref_unresolved'
              then jsonb_build_object('reason', 'workspace_base_ref_unresolved')
              when ${heartbeatRuns.errorCode} = 'configuration_incomplete'
              and (r."configurationIncomplete" ->> 'selectionFailure' = 'ai_connection_credential_not_shared'
                or ${heartbeatRuns.error} = 'This credential is not shared with the responsible user')
              then jsonb_build_object(
                'selectionFailure', case when r."configurationIncomplete" ->> 'selectionFailure' = 'ai_connection_credential_not_shared'
                  then 'ai_connection_credential_not_shared' end,
                'credentialAccess', jsonb_build_object(
                  'connectionName', ${credentialAccessConnectionNameSql(viewerUserId)}
                )
              ) end,
            'workspaceRestoreFailure', case when r."workspaceRestoreFailure" #>> '{}'
              in (${workspaceRestoreFailureCodesSql})
              then r."workspaceRestoreFailure" end,
            'workspaceRestorePath', case when length(r."workspaceRestorePath" #>> '{}') <= 180
              then r."workspaceRestorePath" end,
            'providerFailure', case when ${heartbeatRuns.errorCode} = 'antigravity_swarm_unavailable'
              and jsonb_typeof(r."providerFailure") = 'object'
              then jsonb_strip_nulls(jsonb_build_object(
                'provider', r."providerFailure" ->> 'provider',
                'retryability', r."providerFailure" ->> 'retryability')) end,
            'finalResponseRecorded', case when jsonb_typeof(r."finalResponseRecorded") = 'boolean'
              then r."finalResponseRecorded" end,
            'billingType', coalesce(r."billingType", r."billing_type"),
            'billing_type', coalesce(r."billing_type", r."billingType"),
            'costUsd', coalesce(r."costUsd", r."cost_usd", r."total_cost_usd"),
            'cost_usd', coalesce(r."cost_usd", r."costUsd", r."total_cost_usd"),
            'total_cost_usd', coalesce(r."total_cost_usd", r."cost_usd", r."costUsd"),
            'stopReason', r."stopReason",
            'effectiveTimeoutSec', r."effectiveTimeoutSec",
            'effectiveTimeoutMs', r."effectiveTimeoutMs",
            'timeoutConfigured', r."timeoutConfigured",
            'timeoutSource', r."timeoutSource",
            'timeoutFired', r."timeoutFired"
          )),
          'failureCause', case when jsonb_typeof(r."failureCause") = 'string'
            then left(r."failureCause" #>> '{}', ${RUN_FAILURE_CAUSE_MAX_LENGTH + 1}) end,
          'execResult', jsonb_build_object(
            'cancellation', jsonb_build_object(
              'source', left(r.cancellation ->> 'source', 32),
              'expected', r.cancellation -> 'expected',
              'initiator', jsonb_build_object('type', left(r.cancellation -> 'initiator' ->> 'type', 32)),
              'reason', left(r.cancellation ->> 'reason', 512),
              'recordedAt', left(r.cancellation ->> 'recordedAt', 64)
            ),
            'executionCancellation', jsonb_build_object(
              'state', left(r."executionCancellation" ->> 'state', 32),
              'proof', left(r."executionCancellation" ->> 'proof', 64)
            ),
            'finalizationPhase', r."finalizationPhase",
            'finalizationReasonCode', r."finalizationReasonCode"
          )
        )
        from (select ${heartbeatRuns.resultJson} as raw offset 0) _raw,
        lateral jsonb_to_record(
          case when jsonb_typeof(_raw.raw) = 'object' then _raw.raw else '{}'::jsonb end
        ) as r(
          "conversationReset" jsonb,
          "executionCancellation" jsonb,
          "nativeCancellation" jsonb,
          "configurationIncomplete" jsonb,
          "workspaceRestoreFailure" jsonb,
          "workspaceRestorePath" jsonb,
          "providerFailure" jsonb,
          "finalResponseRecorded" jsonb,
          "billingType" jsonb,
          "billing_type" jsonb,
          "costUsd" jsonb,
          "cost_usd" jsonb,
          "total_cost_usd" jsonb,
          "stopReason" jsonb,
          "effectiveTimeoutSec" jsonb,
          "effectiveTimeoutMs" jsonb,
          "timeoutConfigured" jsonb,
          "timeoutSource" jsonb,
          "timeoutFired" jsonb,
          "failureCause" jsonb,
          cancellation jsonb,
          "finalizationPhase" jsonb,
          "finalizationReasonCode" jsonb
        )
      )
    end
  `.as("_resultBundle");
  // Single-pass `jsonb_to_record` detoasts `context_snapshot` once per row.
  const summarizedContextBundle = sql<ContextBundle | null>`
    case
      when ${heartbeatRuns.contextSnapshot} is null then null
      else (
        select jsonb_build_object(
          'wakeCommentIds', c."wakeCommentIds",
          'firstTurnCommentIds', case
            when c."firstTurnQueuedInput" ->> 'schema' = 'paperclip.first-turn-queued-input.v1'
              and c."firstTurnQueuedInput" ->> 'runId' = ${heartbeatRuns.id}::text
              and c."firstTurnQueuedInput" ->> 'claimedAt' is not null
              and jsonb_typeof(c."firstTurnQueuedInput" -> 'commentIds') = 'array'
              and exists (select 1 from ${heartbeatRunEvents} accepted
                where accepted.company_id = ${heartbeatRuns.companyId} and accepted.run_id = ${heartbeatRuns.id}
                  and accepted.event_type in ('turn.accepted', 'turn.started'))
            then (select jsonb_agg(sealed_comment.id::text order by sealed.position)
              from (select case when raw.id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  then raw.id::uuid end as id, raw.position
                from jsonb_array_elements_text(c."firstTurnQueuedInput" -> 'commentIds')
                  with ordinality as raw(id, position)) sealed
              join ${issueComments} sealed_comment on sealed_comment.id = sealed.id
                and sealed_comment.company_id = ${heartbeatRuns.companyId}
              where (c."firstTurnQueuedInput" ->> 'claimedAt')::timestamptz
                >= date_trunc('milliseconds', sealed_comment.updated_at)) end,
          'queuedCommentSourceWakeIds', c."queuedCommentSourceWakeIds",
          'triggeringChatInputId', case when c."wakeReason" #>> '{}' = 'issue_commented'
            then coalesce(c."interactionId", c."wakeCommentId", c."commentId") end,
          'wakeCommentId', c."wakeCommentId",
          'contextCommentId', c."commentId",
          'contextIssueId', c."issueId" #>> '{}',
          'taskRetryRequestId', c."taskRetryRequestId",
          'execCtx', jsonb_build_object(
            'issueId', c."issueId",
            'wakeReason', c."wakeReason",
            'failureRetriesBeforeAiConnectionWait', c."failureRetriesBeforeAiConnectionWait",
            'failureRetriesBeforeWorkspaceWait', c."failureRetriesBeforeWorkspaceWait",
            'executionRetryAccounting', c."executionRetryAccounting"
          )
        )
        from (select ${heartbeatRuns.contextSnapshot} as raw offset 0) _raw,
        lateral jsonb_to_record(
          case when jsonb_typeof(_raw.raw) = 'object' then _raw.raw else '{}'::jsonb end
        ) as c(
          "wakeCommentIds" jsonb,
          "firstTurnQueuedInput" jsonb,
          "queuedCommentSourceWakeIds" jsonb,
          "wakeReason" jsonb,
          "interactionId" text,
          "wakeCommentId" text,
          "commentId" text,
          "issueId" jsonb,
          "taskRetryRequestId" text,
          "failureRetriesBeforeAiConnectionWait" jsonb,
          "failureRetriesBeforeWorkspaceWait" jsonb,
          "executionRetryAccounting" jsonb
        )
      )
    end
  `.as("_ctxBundle");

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

    const eventStatsByRunId = await queryActivityLivenessEventStatsForRuns(
      db,
      companyId,
      runs.map((run) => run.id),
    );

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

      const eventStats = eventStatsByRunId.get(run.id);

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
    runtimeMode: heartbeatRuns.runtimeMode,
    wakeupRequestId: heartbeatRuns.wakeupRequestId, status: heartbeatRuns.status, agentId: heartbeatRuns.agentId,
    adapterType: agents.adapterType, startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt,
    createdAt: heartbeatRuns.createdAt, invocationSource: heartbeatRuns.invocationSource,
    responsibleUserId: heartbeatRuns.responsibleUserId, errorCode: heartbeatRuns.errorCode,
    error: sql<string | null>`case when ${heartbeatRuns.status} = 'failed'
      and ${heartbeatRuns.errorCode} = 'native_provider_model_rejected' then left(${heartbeatRuns.error}, 2000)
      when ${heartbeatRuns.status} = 'failed' and ${heartbeatRuns.error} = 'This credential is not shared with the responsible user'
      then 'This credential is not shared with the responsible user' else null end`,
    usageJson: summarizedUsageJson,
    _resultBundle: summarizedResultBundle(viewerUserId),
    _ctxBundle: summarizedContextBundle,
    logBytes: heartbeatRuns.logBytes, retryOfRunId: heartbeatRuns.retryOfRunId,
    scheduledRetryAt: heartbeatRuns.scheduledRetryAt, scheduledRetryAttempt: heartbeatRuns.scheduledRetryAttempt,
    scheduledRetryReason: heartbeatRuns.scheduledRetryReason, livenessState: heartbeatRuns.livenessState,
    livenessReason: heartbeatRuns.livenessReason, continuationAttempt: heartbeatRuns.continuationAttempt,
    lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt, nextAction: heartbeatRuns.nextAction,
    // Extra scalar columns required by `executionProjectionsForRuns`, stripped in `formatRun`.
    _driverKind: heartbeatRuns.driverKind,
    _executionControlDeadlineAt: heartbeatRuns.executionControlDeadlineAt,
    _lastOutputAt: heartbeatRuns.lastOutputAt,
    _nativeIssueId: heartbeatRuns.nativeIssueId,
    _processPid: heartbeatRuns.processPid,
  });

  const sampleProjectedRunSelect = (viewerUserId: string | null) =>
    db.select({ runId: heartbeatRuns.id, ...runProjectionRestColumns(viewerUserId) }).from(heartbeatRuns)
      .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)));
  type ProjectedRunRow = Awaited<ReturnType<typeof sampleProjectedRunSelect>>[number];

  function buildPreloadedExecutionRunFromProjected(
    companyId: string,
    run: ProjectedRunRow,
  ): ExecutionProjectionRunInput {
    const execCtx = run._ctxBundle?.execCtx;
    const execResult = run._resultBundle?.execResult ?? null;
    return {
      id: run.runId,
      companyId,
      agentId: run.agentId,
      finishedAt: run.finishedAt,
      lastOutputAt: run._lastOutputAt,
      lastUsefulActionAt: run.lastUsefulActionAt,
      nextAction: run.nextAction,
      runtimeMode: run.runtimeMode,
      startedAt: run.startedAt,
      status: run.status,
      driverKind: run._driverKind,
      errorCode: run.errorCode,
      executionControlDeadlineAt: run._executionControlDeadlineAt,
      nativeIssueId: run._nativeIssueId,
      processPid: run._processPid,
      retryOfRunId: run.retryOfRunId,
      scheduledRetryAt: run.scheduledRetryAt,
      scheduledRetryAttempt: run.scheduledRetryAttempt,
      scheduledRetryReason: run.scheduledRetryReason,
      contextSnapshot: execCtx
        ? {
            issueId: execCtx.issueId ?? null,
            wakeReason: execCtx.wakeReason ?? null,
            failureRetriesBeforeAiConnectionWait: execCtx.failureRetriesBeforeAiConnectionWait ?? null,
            failureRetriesBeforeWorkspaceWait: execCtx.failureRetriesBeforeWorkspaceWait ?? null,
            executionRetryAccounting: execCtx.executionRetryAccounting ?? null,
          }
        : {
            issueId: null,
            wakeReason: null,
            failureRetriesBeforeAiConnectionWait: null,
            failureRetriesBeforeWorkspaceWait: null,
            executionRetryAccounting: null,
          },
      resultJson: execResult,
    };
  }

  function queryEnvironmentLeasesForRuns(companyId: string, runIds: string[]) {
    return queryActivityEnvironmentLeasesForRuns(db, companyId, runIds);
  }

  type PrecomputedLeaseRows = ReturnType<typeof queryEnvironmentLeasesForRuns>;

  async function enrichRunsForIssues(
    companyId: string,
    runsByIssue: ReadonlyMap<string, ProjectedRunRow[]>,
    precomputedExecutionProjections?: PrecomputedExecutionProjections,
    precomputedLeaseRows?: PrecomputedLeaseRows,
    precomputedExecutionProjectionsLiveOnly = false,
  ) {
    const allRuns = [...runsByIssue.values()].flat();
    const runIds = [...new Set(allRuns.map((run) => run.runId))];
    if (runIds.length === 0) {
      return new Map([...runsByIssue.keys()].map((id) => [id, [] as Array<ReturnType<typeof formatRun>>]));
    }
    const preloadedByRunId = new Map<string, ExecutionProjectionRunInput>();
    for (const run of allRuns) {
      if (!preloadedByRunId.has(run.runId)) {
        preloadedByRunId.set(run.runId, buildPreloadedExecutionRunFromProjected(companyId, run));
      }
    }
    const exhaustionCandidateRunIds = [...new Set(
      allRuns
        .filter((run) =>
          run.status === "failed"
          || run.status === "timed_out"
          || run.status === "interrupted"
          || run.status === "cancelled",
        )
        .map((run) => run.runId),
    )];
    const exhaustionRowsQuery = exhaustionCandidateRunIds.length
      ? queryActivityRetryExhaustionForRuns(db, companyId, exhaustionCandidateRunIds)
      : Promise.resolve([]);

    const nativeRunIds = [...new Set(
      allRuns.filter((run) => run.runtimeMode === "native").map((run) => run.runId),
    )];
    const workPreviewsQuery = nativeRunIds.length
      ? queryWorkPreviewsForRuns(db, companyId, nativeRunIds)
      : Promise.resolve(new Map<string, WorkMark[]>());

    const leaseRowsQuery = precomputedLeaseRows ?? queryEnvironmentLeasesForRuns(companyId, runIds);

    const restoreFailureIssueIds = [...runsByIssue.entries()]
      .filter(([issueId, issueRuns]) => UUID_PATTERN.test(issueId) && issueRuns.some((run) => hasWorkspaceRestoreFailure(run._resultBundle?.resultJson ?? null)))
      .map(([issueId]) => issueId);
    const savedPlansQuery = restoreFailureIssueIds.length
      ? db.select({ issueId: issueDocuments.issueId, revisionId: documentRevisions.id, runId: documentRevisions.createdByRunId })
          .from(issueDocuments)
          .innerJoin(documents, and(eq(documents.id, issueDocuments.documentId), eq(documents.companyId, companyId)))
          .innerJoin(documentRevisions, and(eq(documentRevisions.id, documents.latestRevisionId),
            eq(documentRevisions.documentId, documents.id), eq(documentRevisions.companyId, companyId)))
          .where(and(eq(issueDocuments.companyId, companyId), inUuidArray(issueDocuments.issueId, restoreFailureIssueIds), eq(issueDocuments.key, "plan")))
      : Promise.resolve([]);

    const retryWakeId = (run: ProjectedRunRow) => {
      const taskRetryRequestId = run._ctxBundle?.taskRetryRequestId ?? null;
      return taskRetryRequestId && UUID_PATTERN.test(taskRetryRequestId)
        ? taskRetryRequestId
        : run.retryOfRunId
          ? run.wakeupRequestId
          : null;
    };
    const retryWakeIds = [...new Set(allRuns.flatMap((run) => { const id = retryWakeId(run); return id ? [id] : []; }))];
    const retryWakesQuery = retryWakeIds.length
      ? db.select({
          id: agentWakeupRequests.id,
          reason: agentWakeupRequests.reason,
          requestedByActorType: agentWakeupRequests.requestedByActorType,
          requestedByActorId: agentWakeupRequests.requestedByActorId,
          requestedByUserName: authUsers.name,
        }).from(agentWakeupRequests)
          .leftJoin(
            authUsers,
            and(
              eq(agentWakeupRequests.requestedByActorType, "user"),
              sql`${agentWakeupRequests.requestedByActorId} <> 'local-board'`,
              eq(authUsers.id, agentWakeupRequests.requestedByActorId),
            ),
          )
          .where(and(eq(agentWakeupRequests.companyId, companyId), inUuidArray(agentWakeupRequests.id, retryWakeIds)))
      : Promise.resolve([]);

    const hasLiveRuns = allRuns.some((run) => run.status === "queued" || run.status === "running");
    const usePrecomputedProjections = Boolean(
      precomputedExecutionProjections && (!precomputedExecutionProjectionsLiveOnly || hasLiveRuns),
    );
    // When skipping a caller-provided live-only promise for settled runs, attach
    // a rejection handler immediately so a concurrent presence failure cannot
    // surface as an unhandled rejection.
    if (precomputedExecutionProjections && !usePrecomputedProjections) {
      void precomputedExecutionProjections.catch(() => {});
    }
    const executionProjectionsPromise = usePrecomputedProjections
      ? precomputedExecutionProjections!.then(async (precomputed) => {
          const missingRunIds = runIds.filter((id) => !precomputed.has(id));
          if (missingRunIds.length === 0) return precomputed;
          const fetched = await executionProjectionsForRuns(db, companyId, missingRunIds, new Date(), {
            retryDatabaseReads: true,
            preloadedRuns: missingRunIds.map((id) => preloadedByRunId.get(id)!),
          });
          const merged = new Map(precomputed);
          for (const [id, value] of fetched) merged.set(id, value);
          return merged;
        })
      : executionProjectionsForRuns(db, companyId, runIds, new Date(), {
          retryDatabaseReads: true,
          preloadedRuns: runIds.map((id) => preloadedByRunId.get(id)!),
        });

    const [exhaustionRows, leaseRows, executionByRunId, savedPlans, retryWakes, workPreviewsByRunId] = await Promise.all([
      exhaustionRowsQuery, leaseRowsQuery, executionProjectionsPromise, savedPlansQuery, retryWakesQuery, workPreviewsQuery,
    ]);
    const savedPlanByIssueId = new Map(savedPlans.map((plan) => [plan.issueId, plan]));
    const retryWakeById = new Map(retryWakes.map((wake) => [wake.id, wake]));
    const retriedBy = (run: ProjectedRunRow) => {
      const wakeId = retryWakeId(run);
      const wake = wakeId ? retryWakeById.get(wakeId) ?? null : null;
      const actorId = wake?.requestedByActorId ?? null;
      const personName = wake?.requestedByActorType === "user" && actorId
        ? (wake.requestedByUserName?.trim() || activityActorFallbackName("user", actorId))
        : null;
      return describeRunRetry(
        {
          retryOfRunId: run.retryOfRunId,
          taskRetryRequestId: run._ctxBundle?.taskRetryRequestId ?? null,
          invocationSource: run.invocationSource,
        },
        wake,
        personName,
      );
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
      const workspacePath = leaseRow?.lease.workspacePath ?? null;
      const {
        _resultBundle,
        _ctxBundle,
        _driverKind: _dk,
        _executionControlDeadlineAt: _ecda,
        _lastOutputAt: _loa,
        _nativeIssueId: _nid,
        _processPid: _pp,
        ...publicRun
      } = run;
      const rawResultJson = _resultBundle?.resultJson ?? null;
      const rawFailureCause = _resultBundle?.failureCause ?? null;
      return {
        ...publicRun,
        wakeCommentIds: _ctxBundle?.wakeCommentIds ?? null,
        firstTurnCommentIds: _ctxBundle?.firstTurnCommentIds ?? null,
        queuedCommentSourceWakeIds: _ctxBundle?.queuedCommentSourceWakeIds ?? null,
        triggeringChatInputId: _ctxBundle?.triggeringChatInputId ?? null,
        wakeCommentId: _ctxBundle?.wakeCommentId ?? null,
        contextCommentId: _ctxBundle?.contextCommentId ?? null,
        contextIssueId: _ctxBundle?.contextIssueId ?? null,
        taskRetryRequestId: _ctxBundle?.taskRetryRequestId ?? null,
        workPreview: run.runtimeMode === "native" ? (workPreviewsByRunId.get(run.runId) ?? []) : [],
        failureCause: normalizeRunFailureCause(rawFailureCause),
        resultJson: rawResultJson ? {
          ...rawResultJson,
          ...(Object.hasOwn(rawResultJson, "workspaceRestorePath") ? { workspaceRestorePath: safeWorkspaceRestorePath(rawResultJson.workspaceRestorePath) } : {}),
          ...(hasWorkspaceRestoreFailure(rawResultJson) && savedPlan?.runId === run.runId ? { savedPlanRevisionId: savedPlan.revisionId } : {}),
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

  async function buildMatchedActivitySubquery(filters: ActivityFilters) {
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
    return sql`(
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
  }

  return {
    list: async (filters: ActivityFilters) => {
      if (filters.entityType === "case") return [];
      const matchedSubquery = await buildMatchedActivitySubquery(filters);
      return db.select({ activityLog }).from(activityLog)
        .innerJoin(matchedSubquery, sql`${activityLog.id} = matched.matched_id`)
        .where(eq(activityLog.companyId, filters.companyId))
        .orderBy(sql`matched.ord asc`)
        .then((rows) => rows.map((r) => r.activityLog));
    },

    listWithActorNames: async (filters: ActivityFilters) => {
      if (filters.entityType === "case") return [];
      const matchedSubquery = await buildMatchedActivitySubquery(filters);
      const actorAgentUuid = sql<string | null>`case when ${activityLog.actorType} = 'agent' then ${textAsUuid(sql`lower(${activityLog.actorId})`)} else null end`;
      return db.select({ activityLog, agentName: agents.name, userName: authUsers.name })
        .from(activityLog)
        .innerJoin(matchedSubquery, sql`${activityLog.id} = matched.matched_id`)
        .leftJoin(agents, and(eq(activityLog.actorType, "agent"), eq(agents.companyId, activityLog.companyId), sql`${agents.id} = ${actorAgentUuid}`))
        .leftJoin(authUsers, and(eq(activityLog.actorType, "user"), sql`${activityLog.actorId} <> 'local-board'`, eq(authUsers.id, activityLog.actorId)))
        .where(eq(activityLog.companyId, filters.companyId))
        .orderBy(sql`matched.ord asc`)
        .then((rows) => rows.map((row) => ({ ...row.activityLog, actorName: resolveActivityActorName(row.activityLog, row.agentName, row.userName) })));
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

    inputFactsForIssues: (
      companyId: string,
      commentIdsByIssue: ReadonlyMap<string, readonly string[]>,
      options: {
        minCreatedAt?: Date | null;
        minCreatedAtByIssue?: ReadonlyMap<string, Date>;
      } = {},
    ) => queryActivityInputFactsForIssues(db, companyId, commentIdsByIssue, options),

    /** Adds actorName to each row; agents and API readers name the actor without its raw id. */
    withActorNames: async <T extends { actorType: string; actorId: string; companyId: string }>(rows: T[]): Promise<Array<T & { actorName: string }>> => {
      const agentIds = [...new Set(rows.filter(row => row.actorType === "agent").map(row => normalizeAgentActorUuid(row.actorId)).filter((id): id is string => id !== null))];
      const userIds = [...new Set(rows.filter(row => row.actorType === "user" && row.actorId !== "local-board").map(row => row.actorId))];
      const [agentRows, userRows] = await Promise.all([
        agentIds.length ? db.select({ id: agents.id, companyId: agents.companyId, name: agents.name }).from(agents).where(inUuidArray(agents.id, agentIds)) : [],
        userIds.length ? db.select({ id: authUsers.id, name: authUsers.name }).from(authUsers).where(sql`${authUsers.id} = any(${sql.param(userIds)}::text[])`) : [],
      ]);
      const agentNames = new Map(agentRows.map(row => [`${row.companyId}:${row.id.toLowerCase()}`, row.name]));
      const userNames = new Map(userRows.map(row => [row.id, row.name]));
      return rows.map((row) => {
        const normalizedAgentId = row.actorType === "agent" ? normalizeAgentActorUuid(row.actorId) : null;
        return {
          ...row,
          actorName: resolveActivityActorName(row, normalizedAgentId ? agentNames.get(`${row.companyId}:${normalizedAgentId}`) : undefined, row.actorType === "user" ? userNames.get(row.actorId) : undefined),
        };
      });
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
      const recordBranchBase = db
        .select()
        .from(activityLog)
        .where(
          and(
            companyPredicate,
            eq(activityLog.entityType, "record"),
            inArray(activityLog.action, [
              "record.created",
              "record.upserted",
              "record.updated",
              "record.document_updated",
              "record.attachment_uploaded",
              "record.relations_linked",
              "record.relations_unlinked",
            ]),
            sql`${activityLog.details}->>'sourceIssueId' = ${issueId}`,
          ),
        );
      const combined = limit === undefined
        ? unionAll(issueBranchBase, projectBranchBase, skillBranchBase, recordBranchBase)
          .orderBy(...orderCols)
        : unionAll(
            issueBranchBase.orderBy(...orderCols).limit(limit),
            projectBranchBase.orderBy(...orderCols).limit(limit),
            skillBranchBase.orderBy(...orderCols).limit(limit),
            recordBranchBase.orderBy(...orderCols).limit(limit),
          )
          .orderBy(...orderCols)
          .limit(limit);
      return combined;
    },

    forIssues: async (companyId: string, issueIds: readonly string[], limitPerIssue = 50) => {
      const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
      const result = new Map<string, Array<typeof activityLog.$inferSelect>>(uniqueIssueIds.map((id) => [id, []]));
      if (uniqueIssueIds.length === 0) return result;
      const rankedSubquery = buildRankedActivityForIssuesSubquery(companyId, uniqueIssueIds, limitPerIssue);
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

    forIssueWithActorNames: async (companyId: string, issueId: string, limit = 50) => {
      if (!issueId) return [] as Array<typeof activityLog.$inferSelect & { actorName: string }>;
      const rankedSubquery = buildRankedActivityForIssuesSubquery(companyId, [issueId], limit);
      const actorAgentUuid = sql<string | null>`case when ${activityLog.actorType} = 'agent' then ${textAsUuid(sql`lower(${activityLog.actorId})`)} else null end`;
      const rows = await db
        .select({ activity: activityLog, agentName: agents.name, userName: authUsers.name })
        .from(activityLog)
        .innerJoin(rankedSubquery, sql`${activityLog.id} = ranked.activity_id`)
        .leftJoin(
          agents,
          and(
            eq(activityLog.actorType, "agent"),
            eq(agents.companyId, activityLog.companyId),
            sql`${agents.id} = ${actorAgentUuid}`,
          ),
        )
        .leftJoin(
          authUsers,
          and(
            eq(activityLog.actorType, "user"),
            sql`${activityLog.actorId} <> 'local-board'`,
            eq(authUsers.id, activityLog.actorId),
          ),
        )
        .where(eq(activityLog.companyId, companyId))
        .orderBy(desc(activityLog.createdAt), desc(activityLog.id));
      return rows.map((row) => ({
        ...row.activity,
        actorName: resolveActivityActorName(row.activity, row.agentName, row.userName),
      }));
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
        precomputedExecutionProjectionsLiveOnly?: boolean;
        conversationIssueIds?: ReadonlySet<string>;
      } = {},
    ) => {
      if (options.precomputedExecutionProjections && options.precomputedExecutionProjectionsLiveOnly) {
        void options.precomputedExecutionProjections.catch(() => {});
      }
      if (selectedRunIds && !selectedRunIds.length) return [];
      if (!UUID_PATTERN.test(issueId)) return [];
      if (!options.skipLivenessBackfill) scheduleRunLivenessBackfill(companyId, issueId);
      const uniqueSelectedRunIds = selectedRunIds ? [...new Set(selectedRunIds)] : undefined;
      const matchedRunsSubquery = buildMatchedRunsForIssuesSubquery({
        companyId,
        validIssueIds: [issueId],
        limitPerIssue: limit,
        selectedRunIds: uniqueSelectedRunIds,
        conversationIssueIds: options.conversationIssueIds,
      });
      const localExecutionProjections =
        !options.precomputedExecutionProjections && uniqueSelectedRunIds
          ? executionProjectionsForRuns(db, companyId, uniqueSelectedRunIds, new Date(), { retryDatabaseReads: true })
          : undefined;
      if (localExecutionProjections) void localExecutionProjections.catch(() => {});
      const precomputedExecutionProjections = options.precomputedExecutionProjections ?? localExecutionProjections;
      const precomputedLeaseRows = uniqueSelectedRunIds
        ? queryEnvironmentLeasesForRuns(companyId, uniqueSelectedRunIds)
        : undefined;
      if (precomputedLeaseRows) void precomputedLeaseRows.catch(() => {});
      const runs = await db
        .select({
          runId: heartbeatRuns.id,
          ...runProjectionRestColumns(viewerUserId),
        })
        .from(heartbeatRuns)
        .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
        .innerJoin(matchedRunsSubquery, sql`${heartbeatRuns.id} = matched_runs.run_id`)
        .where(eq(heartbeatRuns.companyId, companyId))
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id));
      if (runs.length === 0) return [];
      const enriched = await enrichRunsForIssues(
        companyId,
        new Map([[issueId, runs]]),
        precomputedExecutionProjections,
        precomputedLeaseRows,
        Boolean(options.precomputedExecutionProjections && options.precomputedExecutionProjectionsLiveOnly),
      );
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
        precomputedExecutionProjectionsLiveOnly?: boolean;
        conversationIssueIds?: ReadonlySet<string>;
      } = {},
    ) => {
      if (options.precomputedExecutionProjections && options.precomputedExecutionProjectionsLiveOnly) {
        void options.precomputedExecutionProjections.catch(() => {});
      }
      const uniqueIssueIds = [...new Set(issueIds.filter(Boolean))];
      const validIssueIds = uniqueIssueIds.filter((id) => UUID_PATTERN.test(id));
      if (!options.skipLivenessBackfill) {
        for (const issueId of validIssueIds) scheduleRunLivenessBackfill(companyId, issueId);
      }
      const runsByIssue = new Map<string, ProjectedRunRow[]>(uniqueIssueIds.map((id) => [id, []]));
      if (validIssueIds.length === 0) return enrichRunsForIssues(companyId, runsByIssue);
      const matchedRunsSubquery = buildMatchedRunsForIssuesSubquery({
        companyId,
        validIssueIds,
        limitPerIssue,
        conversationIssueIds: options.conversationIssueIds,
      });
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
      return enrichRunsForIssues(
        companyId,
        runsByIssue,
        options.precomputedExecutionProjections,
        undefined,
        Boolean(options.precomputedExecutionProjections && options.precomputedExecutionProjectionsLiveOnly),
      );
    },

    issuesForRun: async (runId: string, readCondition: SQL<boolean>, knownRun?: KnownRunForIssues) => {
      const run = knownRun
        ? knownRun
        : await db
            .select({
              companyId: heartbeatRuns.companyId,
              issueId: heartbeatRuns.issueId,
            })
            .from(heartbeatRuns)
            .where(eq(heartbeatRuns.id, runId))
            .then((rows) => rows[0] ?? null);
      if (!run) return [];
      return queryIssuesForRun(db, runId, readCondition, run);
    },

    create: (data: typeof activityLog.$inferInsert) => db.transaction(async tx => {
      if (data.entityType === "issue") await notifyDeliveryWork(tx, DELIVERY_QUEUES.mcpEvents, `task:${data.entityId}`);
      const [row] = await tx.insert(activityLog).values(data).returning();
      return row;
    }),
  };
}
