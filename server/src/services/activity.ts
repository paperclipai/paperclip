import { queryWorkPreviewsForRuns, type WorkMark } from "./heartbeat/run-work-preview.js";
import { dashboardActivityCondition, dashboardAuditConversationCondition, isDashboardActivity } from "./responsibility-privacy.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import { skillAccessService } from "./skill-access.js";
import { executionProjectionsForRuns, type ExecutionProjectionRunInput } from "./execution-projection.js";
import {
  activityRunProjectionRestColumns,
  buildPreloadedExecutionRunFromProjected,
  type ProjectedActivityRunRow,
} from "./activity-run-projection.js";
import {
  bindLateralHeartbeatRunColumns,
  buildLateralActivityPkJoinSource,
  buildLateralHeartbeatRunsPkJoinSource,
  buildMatchedRunsForIssuesSubquery,
  buildRankedActivityForIssuesSubquery,
  issueActivityBeforeCondition,
  lateralActivityLogColumns,
  queryActivityEnvironmentLeasesForRuns,
  queryActivityInputFactsForIssues,
  queryActivityRetryExhaustionForRuns,
  queryBoundedActivityFeed,
  queryBoundedActivityFeedWithActorNames,
} from "./activity-issue-queries.js";
import { queryIssuesForRun, type KnownRunForIssues } from "./activity-run-issues.js";
import { and, asc, desc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  authUsers,
  documentRevisions,
  documents,
  heartbeatRuns,
  issueDocuments,
} from "@paperclipai/db";
import { hasWorkspaceRestoreFailure, safeWorkspaceRestorePath, normalizeRunFailureCause } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { inUuidArray, textAsUuid } from "../database-id-filter.js";
import { visibleIssueCondition } from "./issue-visibility.js";
import { currentIssueRunsReadContext, type IssueRunsTiming } from "./issue-runs-timing.js";
import { backfillMissingRunLivenessForIssue } from "./run-liveness-backfill-query.js";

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

export interface IssueHistoryOptions {
  limit?: number;
  before?: string;
}

const DEFAULT_ISSUE_HISTORY_LIMIT = 50;
const MAX_ISSUE_HISTORY_LIMIT = 100;

export function normalizeIssueHistoryLimit(limit: number | undefined) {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_ISSUE_HISTORY_LIMIT;
  return Math.max(1, Math.min(MAX_ISSUE_HISTORY_LIMIT, Math.floor(limit)));
}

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
const isRealDrizzleDb = (db: Db) =>
  typeof db === "object"
  && db !== null
  && typeof (db as { transaction?: unknown }).transaction === "function"
  && "_" in db;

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

  function scheduleRunLivenessBackfill(companyId: string, issueId: string) {
    const key = `${companyId}:${issueId}`;
    if (scheduledLivenessBackfills.has(key)) return;
    const cleanUntil = livenessCleanUntil.get(key);
    if (cleanUntil !== undefined) {
      if (cleanUntil > Date.now()) return;
      livenessCleanUntil.delete(key);
    }
    scheduledLivenessBackfills.add(key);
    void backfillMissingRunLivenessForIssue(db, companyId, issueId, RUN_LIVENESS_BACKFILL_BATCH)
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

  const runProjectionRestColumns = activityRunProjectionRestColumns;
  type ProjectedRunRow = ProjectedActivityRunRow;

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

  async function prepareActivityFeedConditions(filters: ActivityFilters) {
    const joinsIssues = !filters.entityType || filters.entityType === "issue";
    const needsDashboardActivityFilter = !filters.entityType || isDashboardActivity(filters.entityType);
    const needsConversationFilter = !filters.entityType
      || ["issue", "issue_comment", "issue_document"].includes(filters.entityType);
    const skillCondition = filters.skillCondition
      ?? await skillAccessService(db).activityCondition(filters.companyId, filters.entityType);
    const streamConditions: SQL[] = [
      eq(activityLog.companyId, filters.companyId),
      ...(!filters.entityType ? [sql<boolean>`${activityLog.entityType} <> 'case'`] : []),
    ];
    if (filters.agentId) streamConditions.push(eq(activityLog.agentId, filters.agentId));
    if (filters.entityType) streamConditions.push(eq(activityLog.entityType, filters.entityType));
    if (filters.entityId) streamConditions.push(eq(activityLog.entityId, filters.entityId));
    const filterConditions: SQL[] = [
      skillCondition,
      ...(needsDashboardActivityFilter ? [dashboardActivityCondition(filters.dashboardUserId)] : []),
      ...(needsConversationFilter ? [dashboardAuditConversationCondition(filters.dashboardUserId, { joinedIssues: joinsIssues })] : []),
    ];
    if (joinsIssues) {
      filterConditions.push(or(
        sql`${activityLog.entityType} != 'issue'`,
        and(visibleIssueCondition(), filters.readCondition ?? sql<boolean>`true`),
      )!);
    }
    return { joinsIssues, streamConditions, filterConditions };
  }

  return {
    list: async (filters: ActivityFilters) => {
      if (filters.entityType === "case") return [];
      const limit = normalizeActivityLimit(filters.limit);
      const prepared = await prepareActivityFeedConditions(filters);
      return queryBoundedActivityFeed({
        db,
        companyId: filters.companyId,
        limit,
        issueEntityUuid,
        prepared,
      });
    },

    listWithActorNames: async (filters: ActivityFilters) => {
      if (filters.entityType === "case") return [];
      const limit = normalizeActivityLimit(filters.limit);
      const prepared = await prepareActivityFeedConditions(filters);
      return queryBoundedActivityFeedWithActorNames({
        db,
        companyId: filters.companyId,
        limit,
        issueEntityUuid,
        prepared,
        resolveActorName: resolveActivityActorName,
      });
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

    forIssue: (issueId: string, limitOrOptions?: IssueHistoryOptions | number, companyId?: string) => {
      const options = typeof limitOrOptions === "number" ? { limit: limitOrOptions } : limitOrOptions;
      if (options?.before && !UUID_PATTERN.test(options.before)) return Promise.resolve([]);
      const limit = options?.limit === undefined && !options?.before ? undefined : normalizeIssueHistoryLimit(options?.limit);
      const companyPredicate = companyId
        ? eq(activityLog.companyId, companyId)
        : sql`${activityLog.companyId} = (select company_id from issues where id = ${issueId})`;
      const beforeCondition = options?.before ? issueActivityBeforeCondition(companyPredicate, issueId, options.before) : undefined;
      const orderCols = [desc(activityLog.createdAt), desc(activityLog.id)] as const;
      const issueBranchBase = db
        .select()
        .from(activityLog)
        .where(
          and(
            ...(companyId ? [eq(activityLog.companyId, companyId)] : []),
            eq(activityLog.entityType, "issue"),
            eq(activityLog.entityId, issueId),
            beforeCondition,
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
            beforeCondition,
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
            beforeCondition,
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
            beforeCondition,
          ),
        );
      const routineBranchBase = db
        .select()
        .from(activityLog)
        .where(
          and(
            companyPredicate,
            eq(activityLog.entityType, "routine"),
            inArray(activityLog.action, [
              "routine.revision_created",
              "routine.revision_restored",
            ]),
            sql`${activityLog.details}->>'sourceIssueId' = ${issueId}`,
            beforeCondition,
          ),
        );
      const combined = limit === undefined
        ? unionAll(issueBranchBase, projectBranchBase, skillBranchBase, recordBranchBase, routineBranchBase)
          .orderBy(...orderCols)
        : unionAll(
            issueBranchBase.orderBy(...orderCols).limit(limit),
            projectBranchBase.orderBy(...orderCols).limit(limit),
            skillBranchBase.orderBy(...orderCols).limit(limit),
            recordBranchBase.orderBy(...orderCols).limit(limit),
            routineBranchBase.orderBy(...orderCols).limit(limit),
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
        .select({ targetIssueId: sql<string>`ranked.target_issue_id`, activity: lateralActivityLogColumns })
        .from(buildLateralActivityPkJoinSource(rankedSubquery, sql`ranked.activity_id`, companyId))
        .orderBy(sql`ranked.target_issue_id asc`, desc(lateralActivityLogColumns.createdAt), desc(lateralActivityLogColumns.id));
      for (const row of rows) {
        result.get(row.targetIssueId)?.push(row.activity);
      }
      return result;
    },

    forIssueWithActorNames: async (companyId: string, issueId: string, limit = 50) => {
      if (!issueId) return [] as Array<typeof activityLog.$inferSelect & { actorName: string }>;
      const rankedSubquery = buildRankedActivityForIssuesSubquery(companyId, [issueId], limit);
      const actorAgentUuid = sql<string | null>`case when ${lateralActivityLogColumns.actorType} = 'agent' then ${textAsUuid(sql`lower(${lateralActivityLogColumns.actorId})`)} else null end`;
      const rows = await db
        .select({ activity: lateralActivityLogColumns, agentName: agents.name, userName: authUsers.name })
        .from(buildLateralActivityPkJoinSource(rankedSubquery, sql`ranked.activity_id`, companyId))
        .leftJoin(
          agents,
          and(
            sql`${lateralActivityLogColumns.actorType} = 'agent'`,
            sql`${agents.companyId} = ${lateralActivityLogColumns.companyId}`,
            sql`${agents.id} = ${actorAgentUuid}`,
          ),
        )
        .leftJoin(
          authUsers,
          and(
            sql`${lateralActivityLogColumns.actorType} = 'user'`,
            sql`${lateralActivityLogColumns.actorId} <> 'local-board'`,
            sql`${authUsers.id} = ${lateralActivityLogColumns.actorId}`,
          ),
        )
        .orderBy(desc(lateralActivityLogColumns.createdAt), desc(lateralActivityLogColumns.id));
      return rows.map((row) => ({
        ...row.activity,
        actorName: resolveActivityActorName(row.activity, row.agentName, row.userName),
      }));
    },

    runsForIssue: async (
      companyId: string,
      issueId: string,
      viewerUserId: string | null = null,
      limitOrOptions?: IssueHistoryOptions | number,
      selectedRunIds?: string[],
      // Read-only callers (the chat bootstrap) skip the background liveness
      // backfill: it writes to runs and outlives the request's own limits.
      // The task page's own `/runs` read still schedules it after foreground
      // queries finish so background writes never contend with the read itself.
      runtimeOptions: {
        skipLivenessBackfill?: boolean;
        precomputedExecutionProjections?: PrecomputedExecutionProjections;
        precomputedExecutionProjectionsLiveOnly?: boolean;
        conversationIssueIds?: ReadonlySet<string>;
        timing?: Pick<IssueRunsTiming, "time">;
      } = {},
    ) => {
      if (runtimeOptions.precomputedExecutionProjections && runtimeOptions.precomputedExecutionProjectionsLiveOnly) {
        void runtimeOptions.precomputedExecutionProjections.catch(() => {});
      }
      if (selectedRunIds && !selectedRunIds.length) return [];
      if (!UUID_PATTERN.test(issueId)) return [];
      const options = typeof limitOrOptions === "number" ? { limit: limitOrOptions } : limitOrOptions;
      if (options?.before && !UUID_PATTERN.test(options.before)) return [];
      const limit = options?.limit === undefined && !options?.before ? undefined : normalizeIssueHistoryLimit(options?.limit);
      const scheduleBackfill = !options?.before && !runtimeOptions.skipLivenessBackfill;
      const readContext = currentIssueRunsReadContext();
      const timing = runtimeOptions.timing ?? readContext?.timing;
      const conversationIssueIds = runtimeOptions.conversationIssueIds ?? readContext?.conversationIssueIds;
      const realDb = isRealDrizzleDb(db);
      if (!realDb && scheduleBackfill) scheduleRunLivenessBackfill(companyId, issueId);
      try {
        const uniqueSelectedRunIds = selectedRunIds ? [...new Set(selectedRunIds)] : undefined;
        const matchedRunsSubquery = buildMatchedRunsForIssuesSubquery({
          companyId,
          validIssueIds: [issueId],
          limitPerIssue: limit,
          beforeRunId: options?.before,
          selectedRunIds: uniqueSelectedRunIds,
          conversationIssueIds,
        });
        const localExecutionProjections =
          !runtimeOptions.precomputedExecutionProjections && uniqueSelectedRunIds
            ? executionProjectionsForRuns(db, companyId, uniqueSelectedRunIds, new Date(), { retryDatabaseReads: true })
            : undefined;
        if (localExecutionProjections) void localExecutionProjections.catch(() => {});
        const precomputedExecutionProjections = runtimeOptions.precomputedExecutionProjections ?? localExecutionProjections;
        const precomputedLeaseRows = uniqueSelectedRunIds
          ? queryEnvironmentLeasesForRuns(companyId, uniqueSelectedRunIds)
          : undefined;
        if (precomputedLeaseRows) void precomputedLeaseRows.catch(() => {});
        const readProjectedRuns = () =>
          realDb
            ? db
                .select(
                  bindLateralHeartbeatRunColumns({
                    runId: heartbeatRuns.id,
                    ...runProjectionRestColumns(viewerUserId),
                  }),
                )
                .from(buildLateralHeartbeatRunsPkJoinSource(matchedRunsSubquery, companyId))
                .innerJoin(
                  agents,
                  sql`${agents.id} = "heartbeat_runs"."agent_id" and ${agents.companyId} = "heartbeat_runs"."company_id"`,
                )
                .orderBy(sql`"heartbeat_runs"."created_at" desc`, sql`"heartbeat_runs"."id" desc`)
            : db
                .select({
                  runId: heartbeatRuns.id,
                  ...runProjectionRestColumns(viewerUserId),
                })
                .from(heartbeatRuns)
                .innerJoin(agents, and(eq(agents.id, heartbeatRuns.agentId), eq(agents.companyId, heartbeatRuns.companyId)))
                .innerJoin(matchedRunsSubquery, sql`${heartbeatRuns.id} = matched_runs.run_id`)
                .where(eq(heartbeatRuns.companyId, companyId))
                .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id));
        const runs = timing
          ? await timing.time("query", readProjectedRuns)
          : await readProjectedRuns();
        if (runs.length === 0) return [];
        const enrichRuns = () =>
          enrichRunsForIssues(
            companyId,
            new Map([[issueId, runs]]),
            precomputedExecutionProjections,
            precomputedLeaseRows,
            Boolean(runtimeOptions.precomputedExecutionProjections && runtimeOptions.precomputedExecutionProjectionsLiveOnly),
          );
        const enriched = timing
          ? await timing.time("enrich", enrichRuns)
          : await enrichRuns();
        return enriched.get(issueId) ?? [];
      } finally {
        if (realDb && scheduleBackfill) {
          if (readContext?.onDeferLivenessBackfill) {
            readContext.onDeferLivenessBackfill(() => scheduleRunLivenessBackfill(companyId, issueId));
          } else {
            scheduleRunLivenessBackfill(companyId, issueId);
          }
        }
      }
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
      try {
        const runsByIssue = new Map<string, ProjectedRunRow[]>(uniqueIssueIds.map((id) => [id, []]));
        if (validIssueIds.length === 0) return await enrichRunsForIssues(companyId, runsByIssue);
        const matchedRunsSubquery = buildMatchedRunsForIssuesSubquery({
          companyId,
          validIssueIds,
          limitPerIssue,
          conversationIssueIds: options.conversationIssueIds,
        });
        const projectedRows = await db
          .select({
            ...bindLateralHeartbeatRunColumns({
              runId: heartbeatRuns.id,
              ...runProjectionRestColumns(viewerUserId),
            }),
            targetIssueId: sql<string>`matched_runs.target_issue_id`.as("target_issue_id"),
          })
          .from(buildLateralHeartbeatRunsPkJoinSource(matchedRunsSubquery, companyId))
          .innerJoin(
            agents,
            sql`${agents.id} = "heartbeat_runs"."agent_id" and ${agents.companyId} = "heartbeat_runs"."company_id"`,
          )
          .orderBy(
            sql`matched_runs.target_issue_id asc`,
            sql`"heartbeat_runs"."created_at" desc`,
            sql`"heartbeat_runs"."id" desc`,
          );
        for (const row of projectedRows) {
          const { targetIssueId, ...run } = row;
          runsByIssue.get(targetIssueId)?.push(run);
        }
        return await enrichRunsForIssues(
          companyId,
          runsByIssue,
          options.precomputedExecutionProjections,
          undefined,
          Boolean(options.precomputedExecutionProjections && options.precomputedExecutionProjectionsLiveOnly),
        );
      } finally {
        if (!options.skipLivenessBackfill) {
          for (const issueId of validIssueIds) scheduleRunLivenessBackfill(companyId, issueId);
        }
      }
    },

    scheduleRunLivenessBackfill: (companyId: string, issueId: string) => {
      if (!UUID_PATTERN.test(issueId)) return;
      scheduleRunLivenessBackfill(companyId, issueId);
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
