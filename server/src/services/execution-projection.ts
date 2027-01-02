import { and, desc, eq, gt, isNotNull, isNull, or, sql } from "drizzle-orm";
import { inUuidArray, textAsUuid } from "../database-id-filter.js";
import {
  agents,
  heartbeatRuns,
  issues,
  dotAgentBindings,
  dotRunnerAssignments,
  museAgentBindings,
  museRunnerAssignments,
  issueRecoveryActions,
  issueThreadInteractions,
  nativeRunFinalizations,
  type Db,
} from "@paperclipai/db";
import type { ExecutionProjection, PendingWorkspaceSelectionStale } from "@paperclipai/shared";
import { pendingWorkspaceSelectionStaleDetails } from "./execution-workspace-policy.js";
import { EXECUTION_CONTROL_DEADLINE_MS } from "./execution-control-deadline.js";
import { executionFailureRetryCount } from "./execution-recovery-attempt.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import { workspaceRecoveryDisplay } from "./workspace-recovery-receipt.js";
import { readTaskDrain } from "./task-admission.js";
import { getStartupRecoveryState, startupQueuedRunPassOutstanding } from "../startup-recovery-state.js";
import { pendingRunCleanupRunIds } from "./execution-blocker.js";
import { nativeSessionCleanupBlock } from "../vendor/paperclip-runner/index.js";
import { isAgentAwaitingSetup } from "../modules/agent-lifecycle/index.js";
import { NATIVE_RESPONSE_WAKE_WAITING_REASON } from "./native-runtime/status-arbiter.js";
import { isExternalRunnerControllerHandoff } from "./native-runtime/native-runner-recovery-contract.js";
import { activeNativeReviewRunIds, readNativeReviewAssignmentContext } from "./native-runtime/native-review-participant.js";
import { agentQueueLinesForRuns } from "./heartbeat/queued-run-line.js";
import {
  assignmentStopFieldsSql, assignmentStopRequested, duetPickupStatesForRuns, expiredPickupProvider, type DuetPickupState,
  isTerminalOrStoppingNativePhase,
  museDetectorCheckOverdue, museOfferGuidance, museOfferStateSql, type MuseOfferState,
  museQueueWaitsByAgent, unacceptedExpirySql, type MuseQueueWait,
} from "../modules/external-agents/index.js";
import { isAcknowledgedLegacyUserStop } from "./run-cancellation.js";
import { pendingRunRetryAt } from "./task-retry-eligibility.js";
import { RUNNER_REVISION_MISMATCH_CODE } from "./runner-revision-mismatch.js";
import { ACPX_STALLED_TOOL_ERROR_CODE } from "./native-runtime/native-provider-failure.js";
import {
  executionRunColumns,
  type ExecutionProjectionRunInput,
} from "./live-run-projection-columns.js";
import { preparedStatement } from "./prepared-statements.js";
export type { ExecutionProjectionRunInput } from "./live-run-projection-columns.js";

function supportsPreparedStatements(db: Pick<Db, "select">): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}
const MAX_PREDECESSOR_CLEANUP_CHECKS = 16;
const ANOTHER_ROUTINE_TASK = "another task in this routine";
const STRICT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown) => (typeof v === "string" ? v : null);
export type ExecutionProjectionPhase = "finalizations" | "queue_lines" | "predecessor_cleanup";
type Run = ExecutionProjectionRunInput;
const coordinatorColumns = {
  runId: nativeRunFinalizations.runId,
  issueId: nativeRunFinalizations.issueId,
  phase: nativeRunFinalizations.phase,
  attempt: nativeRunFinalizations.attempt,
  leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
  resultId: nativeRunFinalizations.resultId,
  decisionId: nativeRunFinalizations.decisionId,
  failureCode: nativeRunFinalizations.failureCode,
  failureDetail: nativeRunFinalizations.failureDetail,
  controlDeadlineAt: nativeRunFinalizations.controlDeadlineAt,
  nextAttemptAt: nativeRunFinalizations.nextAttemptAt,
};
type Coordinator = Pick<typeof nativeRunFinalizations.$inferSelect, keyof typeof coordinatorColumns> & {
  unacceptedExpiry?: boolean;
};
function coordinatorReadColumns() {
  return { ...coordinatorColumns, unacceptedExpiry: unacceptedExpirySql() };
}

const executionProjectionRunsStatement = preparedStatement((db: Db) =>
  db
    .select(executionRunColumns)
    .from(heartbeatRuns)
    .where(
      and(
        sql`coalesce(${heartbeatRuns.companyId}, ${heartbeatRuns.companyId}) = ${sql.placeholder("companyId")}::uuid`,
        sql`${heartbeatRuns.id} = any(${sql.placeholder("runIds")}::uuid[])`,
      ),
    )
    .prepare("execution_projection_runs_by_ids"),
);

const executionProjectionCoordinatorsStatement = preparedStatement((db: Db) =>
  db
    .select(coordinatorReadColumns())
    .from(nativeRunFinalizations)
    .where(
      and(
        sql`coalesce(${nativeRunFinalizations.companyId}, ${nativeRunFinalizations.companyId}) = ${sql.placeholder("companyId")}::uuid`,
        sql`${nativeRunFinalizations.runId} = any(${sql.placeholder("runIds")}::uuid[])`,
      ),
    )
    .prepare("execution_projection_coordinators_by_run_ids"),
);

const executionProjectionRunningAgentCountsStatement = preparedStatement((db: Db) =>
  db
    .select({ agentId: heartbeatRuns.agentId, count: sql<number>`count(*)::int` })
    .from(heartbeatRuns)
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        sql`${heartbeatRuns.agentId} = any(${sql.placeholder("agentIds")}::uuid[])`,
        sql`${heartbeatRuns.status} = 'running'`,
      ),
    )
    .groupBy(heartbeatRuns.agentId)
    .prepare("execution_projection_running_agent_counts"),
);
const externalProviderLabels = {
  muse: "Muse",
  openai_dot: "Dot",
  grok_bot: "Grok Bot",
  claude_duet: "Claude Duet",
} as const;
const museSilentLabel = "No recent Muse detector check";
type ExternalProviderWait =
  | { provider: "muse"; offeredAt?: Date; reconnecting?: false; state: MuseOfferState | "stopping"; receiverContactAt?: Date | null }
  | { provider: "openai_dot" | "grok_bot"; offeredAt?: Date; reconnecting?: false }
  | { provider: "claude_duet"; offeredAt: Date; reconnecting?: false; pickupDeadline: Date; current: boolean }
  | { provider: typeof dotAgentBindings.$inferSelect.providerKind; reconnecting: true };
type Recovery = Pick<
  typeof issueRecoveryActions.$inferSelect,
  "cause" | "nextAction"
> &
  Partial<
    Pick<typeof issueRecoveryActions.$inferSelect, "status" | "evidence">
  >;

/** Batched reads; list consumers do not perform per-task polling. */
export async function executionProjectionsForRuns(
  db: Db,
  companyId: string,
  runIds: string[],
  now = new Date(),
  options: {
    retryDatabaseReads?: boolean;
    preloadedRuns?: ReadonlyArray<ExecutionProjectionRunInput>;
    timePhase?: <T>(phase: ExecutionProjectionPhase, work: () => Promise<T>) => Promise<T>;
  } = {},
) {
  const projections = new Map<string, ExecutionProjection>();
  if (!runIds.length) return projections;
  // Opt in only with a pooled Db outside a transaction. Issue enrichment also
  // calls this helper with a transaction, whose failed reads must not replay.
  const read = <T>(query: () => Promise<T>) => options.retryDatabaseReads
    ? retryIdempotentDatabaseOperation(query)
    : query();
  const timePhase = <T>(phase: ExecutionProjectionPhase, work: () => Promise<T>) =>
    options.timePhase ? options.timePhase(phase, work) : work();

  const uniqueRunIds = [...new Set(runIds)];
  const preloadedById = options.preloadedRuns
    ? new Map(
        options.preloadedRuns
          .filter((run) => run.companyId === companyId)
          .map((run) => [run.id, run]),
      )
    : null;
  const runs = preloadedById && uniqueRunIds.every((id) => preloadedById.has(id))
    ? uniqueRunIds.map((id) => preloadedById.get(id)!)
    : await read(async () =>
      supportsPreparedStatements(db)
        ? executionProjectionRunsStatement(db).execute({
            companyId,
            runIds: uniqueRunIds,
          })
        : db
            .select(executionRunColumns)
            .from(heartbeatRuns)
            .where(
              and(
                sql`coalesce(${heartbeatRuns.companyId}, ${heartbeatRuns.companyId}) = ${companyId}::uuid`,
                inUuidArray(heartbeatRuns.id, uniqueRunIds),
              ),
            ));
  if (!runs.length) return projections;

  const issueIdOf = (run: Run) => run.nativeIssueId ?? text(run.contextSnapshot?.issueId);
  const issueIds = [
    ...new Set(
      runs
        .map(issueIdOf)
        .filter((id): id is string => !!id),
    ),
  ];
  // Pending thread interactions only affect `succeeded` runs in `projectExecution`.
  const succeededIssueIds = [
    ...new Set(
      runs
        .filter((run) => run.status === "succeeded")
        .map(issueIdOf)
        .filter((id): id is string => !!id),
    ),
  ];
  const externalRunIds = (driverKind: string) => runs
    .filter((run) => run.status === "running" && run.runtimeMode === "native" && run.driverKind === driverKind)
    .map((run) => run.id);
  const nativeRunIds = [...new Set(runs.filter((run) => run.runtimeMode === "native").map((run) => run.id))];
  const coordinatorTargetRunIds = options.preloadedRuns
    ? nativeRunIds
    : (nativeRunIds.length ? nativeRunIds : uniqueRunIds);
  const museRunIds = externalRunIds("muse_external");
  const dotJournalProviderByRun = new Map<string, typeof dotAgentBindings.$inferSelect.providerKind>();
  for (const id of externalRunIds("openai_dot_mcp")) dotJournalProviderByRun.set(id, "openai_dot");
  for (const id of externalRunIds("grok_bot_mcp")) dotJournalProviderByRun.set(id, "grok_bot");
  for (const id of externalRunIds("claude_duet_mcp")) dotJournalProviderByRun.set(id, "claude_duet");
  const dotAssignmentOffered = and(eq(dotRunnerAssignments.status, "offered"), isNull(dotRunnerAssignments.acceptedAt));
  const liveAssignment = and(
    eq(dotAgentBindings.status, "ready"),
    gt(dotRunnerAssignments.expiresAt, now),
    or(and(dotAssignmentOffered, gt(dotRunnerAssignments.acceptBy, now)),
      and(eq(dotRunnerAssignments.status, "accepted"), isNotNull(dotRunnerAssignments.acceptedAt))),
  );
  const queuedRuns = runs.filter((run) => run.status === "queued");
  const unstartedQueuedRuns = queuedRuns.filter((run) => !run.startedAt);
  const unstartedAgentIds = [...new Set(unstartedQueuedRuns.map((run) => run.agentId))];
  const unstartedIssueIds = [...new Set(unstartedQueuedRuns.map(issueIdOf).filter((id): id is string => !!id && STRICT_UUID_PATTERN.test(id)))];
  const queuedPairMap = new Map<string, { agentId: string; issueId: string }>();
  for (const run of queuedRuns) {
    const issueId = issueIdOf(run);
    if (!issueId) continue;
    const key = `${run.agentId}:${issueId}`;
    if (!queuedPairMap.has(key)) queuedPairMap.set(key, { agentId: run.agentId, issueId });
  }
  const queuedPairs = [...queuedPairMap.values()];
  const queuedIssueIds = [...new Set(queuedPairs.map((pair) => pair.issueId))];
  const uuidQueuedIssueIds = queuedIssueIds.filter((id) => STRICT_UUID_PATTERN.test(id));
  const responseWaitRuns = runs.filter((run) => run.status === "succeeded"
    && run.resultJson?.finalizationReasonCode === NATIVE_RESPONSE_WAKE_WAITING_REASON && issueIdOf(run));
  const responseWaitIssueIds = [...new Set(responseWaitRuns.map((run) => issueIdOf(run)!).filter((id) => STRICT_UUID_PATTERN.test(id)))];
  const combinedLookupIssueIds = [...new Set([...uuidQueuedIssueIds, ...responseWaitIssueIds])];
  const runIdsText = runs.map((run) => run.id);

  // Wave 1: run every independent projection lookup in parallel instead of
  // serializing 7+ sequential database round-trips.
  const [
    coordinators,
    pending,
    recovery,
    museOffered,
    dotJournalAssignments,
    unstartedAgentRows,
    runningAgentRows,
    routineHolders,
    lookedUpIssues,
    latestSettled,
  ] = await timePhase("finalizations", () => Promise.all([
    coordinatorTargetRunIds.length
      ? read(async () =>
        supportsPreparedStatements(db)
          ? executionProjectionCoordinatorsStatement(db).execute({
              companyId,
              runIds: coordinatorTargetRunIds,
            })
          : db
              .select(coordinatorReadColumns())
              .from(nativeRunFinalizations)
              .where(
                and(
                  sql`coalesce(${nativeRunFinalizations.companyId}, ${nativeRunFinalizations.companyId}) = ${companyId}::uuid`,
                  inUuidArray(nativeRunFinalizations.runId, coordinatorTargetRunIds),
                ),
              ))
      : Promise.resolve([]),
    succeededIssueIds.length
      ? read(async () => db
        .select({
          issueId: issueThreadInteractions.issueId,
          kind: issueThreadInteractions.kind,
        })
        .from(issueThreadInteractions)
        .where(
          and(
            eq(issueThreadInteractions.companyId, companyId),
            inUuidArray(issueThreadInteractions.issueId, succeededIssueIds),
            eq(issueThreadInteractions.status, "pending"),
          ),
        ))
      : Promise.resolve([]),
    issueIds.length
      ? read(async () => db
        .select({
          issueId: issueRecoveryActions.sourceIssueId,
          cause: issueRecoveryActions.cause,
          nextAction: issueRecoveryActions.nextAction,
          evidence: issueRecoveryActions.evidence,
          status: issueRecoveryActions.status,
        })
        .from(issueRecoveryActions)
        .where(
          and(
            eq(issueRecoveryActions.companyId, companyId),
            inUuidArray(issueRecoveryActions.sourceIssueId, issueIds),
            sql`${issueRecoveryActions.status} in ('active', 'escalated', 'resolved')`,
            sql`(${issueRecoveryActions.evidence}->>'runId' = any(${sql.param(runIdsText)}::text[])
              or ${issueRecoveryActions.evidence}->>'sourceRunId' = any(${sql.param(runIdsText)}::text[]))`,
          ),
        )
        .orderBy(desc(issueRecoveryActions.updatedAt)))
      : Promise.resolve([]),
    // A live controller is not evidence that an external agent accepted work.
    // Read each provider journal once for the batch, never once per task.
    museRunIds.length
      ? read(async () => db
        .select({
          runId: heartbeatRuns.id, nativePhase: heartbeatRuns.nativePhase, stopFields: assignmentStopFieldsSql,
          bindingId: museAgentBindings.id, offeredAt: museRunnerAssignments.offeredAt,
          state: museOfferStateSql(now), receiverContactAt: museAgentBindings.receiverContactAt,
        })
        .from(heartbeatRuns)
        .leftJoin(museRunnerAssignments, and(
          eq(museRunnerAssignments.runId, heartbeatRuns.id),
          eq(museRunnerAssignments.companyId, heartbeatRuns.companyId),
          eq(museRunnerAssignments.agentId, heartbeatRuns.agentId),
          sql`${museRunnerAssignments.status} in ('offered', 'claimed')`,
          isNull(museRunnerAssignments.nativeAcceptedAt),
        ))
        .leftJoin(museAgentBindings, and(
          eq(museAgentBindings.id, museRunnerAssignments.bindingId),
          eq(museAgentBindings.companyId, museRunnerAssignments.companyId),
          eq(museAgentBindings.agentId, museRunnerAssignments.agentId),
          eq(museAgentBindings.generation, museRunnerAssignments.bindingGeneration),
          isNull(museAgentBindings.revokedAt),
        ))
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          inUuidArray(heartbeatRuns.id, museRunIds),
        )))
      : Promise.resolve([]),
    dotJournalProviderByRun.size
      ? read(async () => db
        .select({
          runId: heartbeatRuns.id,
          bindingId: dotRunnerAssignments.bindingId,
          provider: dotAgentBindings.providerKind,
          offeredAt: dotRunnerAssignments.createdAt,
          offered: sql<boolean>`(${dotAssignmentOffered})`,
          pickupDeadline: sql`least(${dotRunnerAssignments.acceptBy}, ${dotRunnerAssignments.expiresAt})`.mapWith(dotRunnerAssignments.acceptBy),
          assignmentControllerGeneration: dotRunnerAssignments.controllerGeneration,
          controllerGeneration: nativeRunFinalizations.controllerGeneration,
          recoveryState: nativeRunFinalizations.recoveryState,
          leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
          phase: nativeRunFinalizations.phase,
          lastRecoveryDisposition: sql<string | null>`case when ${nativeRunFinalizations.recoveryState} = 'awaiting_runner_reattach'
            then ${nativeRunFinalizations.recoveryHistory} -> -1 ->> 'disposition' end`,
          lastRecoveryAt: sql<string | null>`case when ${nativeRunFinalizations.recoveryState} = 'awaiting_runner_reattach'
            then ${nativeRunFinalizations.recoveryHistory} -> -1 ->> 'at' end`,
          matchingSession: sql<boolean>`(${and(
            eq(heartbeatRuns.nativeIssueId, nativeRunFinalizations.issueId),
            eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
            eq(heartbeatRuns.nativeSessionId, textAsUuid(dotRunnerAssignments.normalizedSessionId)),
            isNull(heartbeatRuns.errorCode),
          )})`,
          nativePhase: heartbeatRuns.nativePhase,
          stopFields: assignmentStopFieldsSql,
          ownsTask: sql<boolean>`${issues.id} is not null`,
          nativeReviewInteractionId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'nativeReviewInteractionId'`,
          nativeReviewDecisionId: sql<string | null>`${heartbeatRuns.contextSnapshot} ->> 'nativeReviewDecisionId'`,
        })
        .from(heartbeatRuns)
        .leftJoin(dotRunnerAssignments, and(
          eq(dotRunnerAssignments.runId, heartbeatRuns.id),
          eq(dotRunnerAssignments.companyId, heartbeatRuns.companyId),
          eq(dotRunnerAssignments.agentId, heartbeatRuns.agentId),
        ))
        .leftJoin(dotAgentBindings, and(
          eq(dotAgentBindings.id, dotRunnerAssignments.bindingId),
          eq(dotAgentBindings.companyId, dotRunnerAssignments.companyId),
          eq(dotAgentBindings.agentId, dotRunnerAssignments.agentId),
          eq(dotAgentBindings.generation, dotRunnerAssignments.bindingGeneration),
          isNull(dotAgentBindings.revokedAt),
        ))
        .leftJoin(nativeRunFinalizations, and(
          liveAssignment,
          eq(nativeRunFinalizations.runId, dotRunnerAssignments.runId),
          eq(nativeRunFinalizations.companyId, dotRunnerAssignments.companyId),
          or(eq(nativeRunFinalizations.recoveryState, "awaiting_runner_reattach"),
            and(eq(dotAgentBindings.providerKind, "claude_duet"), dotAssignmentOffered)),
          eq(nativeRunFinalizations.phase, "observed"),
          isNull(nativeRunFinalizations.resultId),
          isNull(nativeRunFinalizations.failureCode),
        ))
        .leftJoin(issues, and(
          isNotNull(nativeRunFinalizations.runId),
          eq(issues.id, heartbeatRuns.nativeIssueId), eq(issues.companyId, heartbeatRuns.companyId),
          eq(issues.assigneeAgentId, heartbeatRuns.agentId),
          or(eq(issues.checkoutRunId, heartbeatRuns.id), eq(issues.executionRunId, heartbeatRuns.id)),
        ))
        .where(and(
          eq(heartbeatRuns.companyId, companyId),
          inUuidArray(heartbeatRuns.id, [...dotJournalProviderByRun.keys()]),
          or(dotAssignmentOffered, isNotNull(nativeRunFinalizations.runId), eq(heartbeatRuns.driverKind, "claude_duet_mcp")),
        )))
      : Promise.resolve([]),
    unstartedAgentIds.length
      ? read(async () => db
        .select()
        .from(agents)
        .where(and(eq(agents.companyId, companyId), inUuidArray(agents.id, unstartedAgentIds))))
      : Promise.resolve([]),
    unstartedAgentIds.length
      ? read(async () =>
        supportsPreparedStatements(db)
          ? executionProjectionRunningAgentCountsStatement(db).execute({
              companyId,
              agentIds: unstartedAgentIds,
            })
          : db
              .select({ agentId: heartbeatRuns.agentId, count: sql<number>`count(*)::int` })
              .from(heartbeatRuns)
              .where(and(
                eq(heartbeatRuns.companyId, companyId),
                inUuidArray(heartbeatRuns.agentId, unstartedAgentIds),
                sql`${heartbeatRuns.status} = 'running'`,
              ))
              .groupBy(heartbeatRuns.agentId))
      : Promise.resolve([]),
    // A routine runs one execution at a time (issues_open_routine_execution_uq):
    // a never-started run of a routine task waits while another open task of
    // the same routine holds an execution. One read for the batch.
    unstartedIssueIds.length
      ? read(async () => db.execute<{ issueId: string; holderIdentifier: string | null }>(sql`
        -- A private holder is never named: this projection has no reader to check access for.
        select waiting.id as "issueId", case when holder.visibility = 'open' then holder.identifier end as "holderIdentifier"
        from ${issues} waiting
        join ${issues} holder on holder.company_id = waiting.company_id
          and holder.origin_kind = 'routine_execution'
          and holder.origin_id = waiting.origin_id
          and holder.origin_fingerprint is not distinct from waiting.origin_fingerprint
          and holder.id <> waiting.id
          and holder.hidden_at is null
          and holder.execution_run_id is not null
          and holder.status in ('backlog', 'todo', 'in_progress', 'in_review', 'blocked')
        where waiting.company_id = ${companyId}
          and waiting.origin_kind = 'routine_execution'
          and waiting.origin_id is not null
          and ${inUuidArray(sql`waiting.id`, unstartedIssueIds)}`))
      : Promise.resolve([]),
    combinedLookupIssueIds.length
      ? read(async () => db
        .select({
          id: issues.id,
          executionRunId: issues.executionRunId,
          status: issues.status,
          lastStatusDecisionId: issues.lastStatusDecisionId,
          workspacePendingSelection: issues.workspacePendingSelection,
          workspaceBindingRevision: issues.workspaceBindingRevision,
        })
        .from(issues)
        .where(and(eq(issues.companyId, companyId), inUuidArray(issues.id, combinedLookupIssueIds))))
      : Promise.resolve([]),
    // Probe the newest settled run per distinct queued (agentId, issueId) pair via
    // LATERAL ... LIMIT 1 against heartbeat_runs_company_native_issue_created_idx
    // and heartbeat_runs_company_ctx_issue_created_idx instead of scanning full
    // historical run logs on long-lived chat/routine issues.
    queuedPairs.length
      ? read(async () => {
        const pairAgentIds = queuedPairs.map((pair) => pair.agentId);
        const pairIssueIds = queuedPairs.map((pair) => pair.issueId);
        const rows = await db.execute<{ id: string; agentId: string; issueId: string }>(sql`
          select
            case
              when native_hit.id is null then ctx_hit.id
              when ctx_hit.id is null then native_hit.id
              when native_hit.created_at > ctx_hit.created_at then native_hit.id
              when ctx_hit.created_at > native_hit.created_at then ctx_hit.id
              when native_hit.id >= ctx_hit.id then native_hit.id
              else ctx_hit.id
            end as id,
            t.agent_id as "agentId",
            t.issue_id as "issueId"
          from unnest(
            ${sql.param(pairAgentIds)}::uuid[],
            ${sql.param(pairIssueIds)}::text[]
          ) as t(agent_id, issue_id)
          cross join lateral (
            select ${textAsUuid(sql`lower(t.issue_id)`)} as native_issue_uuid
          ) parsed
          left join lateral (
            select hr.id, hr.created_at
            from ${heartbeatRuns} hr
            where parsed.native_issue_uuid is not null
              and hr.company_id = ${companyId}::uuid
              and hr.native_issue_id = parsed.native_issue_uuid
              and hr.native_issue_id is not null
              -- Intentional planner fence: keep agent_id non-sargable so PostgreSQL probes
              -- heartbeat_runs_company_native_issue_created_idx per issue rather than scanning
              -- an entire busy agent's run history via heartbeat_runs_company_agent_created_id_idx.
              and coalesce(hr.agent_id, hr.agent_id) = t.agent_id
              and hr.status in ('succeeded', 'failed', 'cancelled', 'timed_out')
            order by hr.created_at desc, hr.id desc
            limit 1
          ) native_hit on true
          left join lateral (
            select hr.id, hr.created_at
            from ${heartbeatRuns} hr
            where hr.company_id = ${companyId}::uuid
              and hr.native_issue_id is null
              and (hr.context_snapshot ->> 'issueId') = t.issue_id
              -- Intentional planner fence: keep agent_id non-sargable so PostgreSQL probes
              -- heartbeat_runs_company_ctx_issue_created_idx per issue rather than scanning
              -- an entire busy agent's run history via heartbeat_runs_company_agent_created_id_idx.
              and coalesce(hr.agent_id, hr.agent_id) = t.agent_id
              and hr.status in ('succeeded', 'failed', 'cancelled', 'timed_out')
            order by hr.created_at desc, hr.id desc
            limit 1
          ) ctx_hit on true
          where coalesce(native_hit.id, ctx_hit.id) is not null
        `);
        return [...rows];
      })
      : Promise.resolve([]),
  ]));

  const duetOffers = new Map<string, string>();
  const stoppingDuetRuns = new Set<string>();
  const coordinatorByRun = new Map(coordinators.map(row => [row.runId, row]));
  const waitingByRun = new Map<string, ExternalProviderWait>();
  for (const { runId, nativePhase, stopFields, bindingId, offeredAt, ...offer } of museOffered) {
    if (assignmentStopRequested(stopFields) || nativePhase === "turn_stopping" || nativePhase === "turn_stopped") {
      waitingByRun.set(runId, { provider: "muse", state: "stopping" });
    } else if (bindingId && offeredAt) {
      waitingByRun.set(runId, { provider: "muse", offeredAt, ...offer });
    }
  }
  const reviews = new Set(dotJournalAssignments
    .filter(row => row.controllerGeneration !== null && readNativeReviewAssignmentContext(row))
    .map(row => row.runId));
  const activeReviews = reviews.size ? await read(() => activeNativeReviewRunIds(db, companyId, [...reviews])) : new Set<string>();
  for (const assignment of dotJournalAssignments) {
    const { runId, provider, offeredAt, offered, controllerGeneration, assignmentControllerGeneration, phase } = assignment;
    const matchingSession = assignment.matchingSession && !isTerminalOrStoppingNativePhase(assignment.nativePhase);
    const driver = dotJournalProviderByRun.get(runId);
    if (driver === "claude_duet" && (assignmentStopRequested(assignment.stopFields) ||
        assignment.nativePhase === "turn_stopping" || assignment.nativePhase === "turn_stopped")) {
      stoppingDuetRuns.add(runId);
      continue;
    }
    if (!provider || driver !== provider || !assignment.bindingId || !offeredAt || assignmentControllerGeneration === null) continue;
    if (provider !== "claude_duet" && controllerGeneration !== null && (!matchingSession || assignmentStopRequested(assignment.stopFields))) continue;
    const ownsTask = reviews.has(runId) ? activeReviews.has(runId) : assignment.ownsTask;
    // A replacement controller cannot offer pickup until it has adopted this assignment.
    if (offered) {
      if (provider === "claude_duet") {
        const current = ownsTask && matchingSession && controllerGeneration === assignmentControllerGeneration;
        waitingByRun.set(runId, { provider, offeredAt, pickupDeadline: assignment.pickupDeadline, current });
        if (current && assignment.pickupDeadline > now) duetOffers.set(runId, assignment.bindingId);
      } else if (controllerGeneration === null || controllerGeneration === assignmentControllerGeneration) {
        waitingByRun.set(runId, { provider, offeredAt });
      }
    }
    const coordinator = coordinatorByRun.get(runId);
    if (ownsTask && matchingSession && controllerGeneration !== null && phase && coordinator &&
        !coordinator.resultId && !coordinator.failureCode &&
        isExternalRunnerControllerHandoff({ ...assignment, assignmentControllerGeneration, controllerGeneration, phase, now })) {
      // Recheck the operator and task even when Duet has already accepted the assignment.
      if (provider === "claude_duet") duetOffers.set(runId, assignment.bindingId);
      waitingByRun.set(runId, { provider, reconnecting: true });
    }
  }

  const setupByAgent = new Map(unstartedAgentRows.map((agent) => {
    const op = agent.lifecycleOperation && typeof agent.lifecycleOperation === "object" && !Array.isArray(agent.lifecycleOperation)
      ? agent.lifecycleOperation as unknown as Record<string, unknown>
      : null;
    const retryRequired = op?.retryRequired === true || op?.retryRequired === "true";
    return [agent.id, { id: agent.id, lifecycleState: agent.lifecycleState, lifecycleHolds: agent.lifecycleHolds, retryRequired }] as const;
  }));
  const runningByAgent = new Map(runningAgentRows.map((row) => [row.agentId, Number(row.count)]));

  const routineHolderByIssue = new Map<string, string>();
  for (const row of [...routineHolders]) {
    if (!routineHolderByIssue.has(row.issueId)) routineHolderByIssue.set(row.issueId, row.holderIdentifier ?? ANOTHER_ROUTINE_TASK);
  }

  // A queued turn cannot start while its predecessor's cleanup is pending
  // (for example a stopped run whose runner has not released yet). Name that
  // wait instead of an unexplained "Queued".
  const ownerByIssue = new Map(lookedUpIssues.map((row) => [row.id, row.executionRunId]));
  const latestByAgentIssue = new Map(latestSettled.map((row) => [`${row.agentId}:${row.issueId}`, row.id]));
  const candidatesByRun = new Map<string, string[]>();
  for (const run of queuedRuns) {
    const issueId = issueIdOf(run);
    if (!issueId) continue;
    candidatesByRun.set(run.id, [...new Set([
      ownerByIssue.get(issueId),
      run.retryOfRunId,
      latestByAgentIssue.get(`${run.agentId}:${issueId}`),
    ].filter((id): id is string => !!id && id !== run.id))]);
  }
  const distinctPredecessors = [...new Set([...candidatesByRun.values()].flat())];
  const revisionWaitParentRuns = runs.filter((run) => {
    if (run.status !== "failed") return false;
    const coordinator = coordinatorByRun.get(run.id);
    if (text(coordinator?.failureDetail?.successorRunId)) return false;
    return (
      run.errorCode === RUNNER_REVISION_MISMATCH_CODE ||
      coordinator?.failureCode === RUNNER_REVISION_MISMATCH_CODE
    );
  });
  const revisionWaitParentIds = revisionWaitParentRuns.map((run) => run.id);
  const revisionWaitAgentIds = [...new Set(revisionWaitParentRuns.map((run) => run.agentId))];

  // Wave 2: overlap full-agent queue line computation with batched predecessor cleanup.
  const [agentQueueByRun, pendingPredecessorIds, revisionWaitSuccessors, duetStates, museWaits] = await Promise.all([
    unstartedQueuedRuns.length
      ? timePhase("queue_lines", () =>
        read(() => agentQueueLinesForRuns(db, companyId, unstartedQueuedRuns, now, {
          agentRows: unstartedAgentRows,
          runningByAgent,
        })))
      : Promise.resolve(new Map<string, NonNullable<ExecutionProjection["agentQueue"]>>()),
    // A label is not worth an unbounded fan-out on large list reads.
    distinctPredecessors.length > 0 && distinctPredecessors.length <= MAX_PREDECESSOR_CLEANUP_CHECKS
      ? timePhase("predecessor_cleanup", () => read(() => pendingRunCleanupRunIds(db, companyId, distinctPredecessors)))
      : Promise.resolve(new Set<string>()),
    revisionWaitParentIds.length
      ? read(async () => db
        .select({
          id: heartbeatRuns.id,
          retryOfRunId: heartbeatRuns.retryOfRunId,
        })
        .from(heartbeatRuns)
        .where(
          and(
            eq(heartbeatRuns.companyId, companyId),
            inUuidArray(heartbeatRuns.agentId, revisionWaitAgentIds),
            inUuidArray(heartbeatRuns.retryOfRunId, revisionWaitParentIds),
            isNotNull(heartbeatRuns.retryOfRunId),
            sql`${heartbeatRuns.scheduledRetryReason} = 'runner_revision_wait'`,
          ),
        )
        .orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)))
      : Promise.resolve([]),
    read(() => duetPickupStatesForRuns(db, companyId, {
      runs, unstartedQueuedRuns, unstartedAgentRows, offeredBindings: duetOffers,
    })),
    read(() => museQueueWaitsByAgent(db, companyId, unstartedAgentRows, now)),
  ]);

  const revisionWaitSuccessorByRun = new Map<string, string>();
  for (const row of revisionWaitSuccessors) {
    if (row.retryOfRunId && !revisionWaitSuccessorByRun.has(row.retryOfRunId)) {
      revisionWaitSuccessorByRun.set(row.retryOfRunId, row.id);
    }
  }

  const settlingPredecessorKeys = new Set<string>();
  const cleanupRequiredKeys = new Set<string>();
  for (const [runId, candidates] of candidatesByRun) {
    if (candidates.some((id) => pendingPredecessorIds.has(id))) settlingPredecessorKeys.add(runId);
  }
  for (const run of queuedRuns) {
    const issueId = issueIdOf(run);
    if (!issueId) continue;
    const cleanupBlock = nativeSessionCleanupBlock({ companyId, issueId });
    if (cleanupBlock === "operator_required") {
      cleanupRequiredKeys.add(run.id);
    } else if (cleanupBlock === "pending") {
      settlingPredecessorKeys.add(run.id);
    }
  }

  const responseWaitIssueById = new Map(lookedUpIssues.map((row) => [row.id, row]));
  const staleSelectionByIssue = new Map(lookedUpIssues.flatMap((row) => {
    const stale = pendingWorkspaceSelectionStaleDetails(row.workspacePendingSelection, row.workspaceBindingRevision);
    return stale ? [[row.id, stale] as const] : [];
  }));
  const currentResponseWait = (run: Run) => {
    const issue = responseWaitIssueById.get(issueIdOf(run) ?? "");
    const decisionId = coordinatorByRun.get(run.id)?.decisionId;
    return Boolean(issue && decisionId && issue.status === "in_progress" && issue.lastStatusDecisionId === decisionId);
  };
  for (const run of runs) {
    const issueId = run.nativeIssueId ?? text(run.contextSnapshot?.issueId);
    const matching = recovery.filter(
      (row) =>
        row.issueId === issueId &&
        (row.status !== "resolved" || row.evidence.executionReconciliation || row.evidence.automaticRecovery) &&
        (row.evidence.runId === run.id || row.evidence.sourceRunId === run.id),
    );
    const action =
      matching.find((row) => row.status !== "resolved") ?? matching[0];
    projections.set(
      run.id,
      projectExecution(
        run,
        coordinatorByRun.get(run.id),
        pending.filter((row) => row.issueId === issueId),
        action,
        now,
        waitingByRun.get(run.id),
        settlingPredecessorKeys.has(run.id),
        setupByAgent.get(run.agentId),
        currentResponseWait(run),
        agentQueueByRun.get(run.id),
        run.status === "queued" && !run.startedAt ? routineHolderByIssue.get(issueIdOf(run) ?? "") : undefined,
        cleanupRequiredKeys.has(run.id),
        revisionWaitSuccessorByRun.get(run.id) ?? null,
        stoppingDuetRuns.has(run.id) ? "stopping" : duetStates.get(run.id) ?? null,
        museWaits.get(run.agentId),
        run.status === "queued" && !run.startedAt ? staleSelectionByIssue.get(issueId ?? "") ?? null : null,
      ),
    );
  }
  return projections;
}
export async function executionProjectionForRun(
  db: Db,
  companyId: string,
  runId: string,
  now = new Date(),
): Promise<ExecutionProjection | null> {
  return (
    (await executionProjectionsForRuns(db, companyId, [runId], now)).get(
      runId,
    ) ?? null
  );
}
export function projectExecution(
  run: Run,
  coordinator: Coordinator | undefined,
  pending: Array<{ kind: string }>,
  recoveryAction: Recovery | undefined,
  now = new Date(),
  waitingForProvider?: ExternalProviderWait,
  waitingForPredecessor = false,
  setupAgent?: { lifecycleState: string; lifecycleHolds: readonly string[]; retryRequired?: boolean },
  responseWaitCurrent = false,
  agentQueue?: ExecutionProjection["agentQueue"],
  /** The open task of the same routine that holds the routine's one execution. */
  routineHolder?: string,
  predecessorCleanupRequired = false,
  retrySuccessorRunId: string | null = null,
  duetState: DuetPickupState | null = null,
  museWait?: MuseQueueWait,
  pendingWorkspaceSelectionStale: PendingWorkspaceSelectionStale | null = null,
): ExecutionProjection {
  const detail = coordinator?.failureDetail ?? {};
  const successorRunId = text(detail.successorRunId) ?? retrySuccessorRunId ?? null;
  const projection: ExecutionProjection = {
    canStop: run.status === "running" || run.status === "queued" ||
      (run.status === "scheduled_retry" && !run.startedAt) || (
      run.runtimeMode === "native" && run.status === "failed" && run.driverKind !== "grok_bot_mcp" && !!run.nativeIssueId
      && coordinator?.runId === run.id && coordinator.issueId === run.nativeIssueId && coordinator.resultId === null
      && coordinator.phase === "retryable_failure"),
    phase: "queued",
    label: "Queued",
    cause: run.errorCode ?? coordinator?.failureCode ?? null,
    lastConfirmedActivityAt:
      (
        run.lastUsefulActionAt ??
        run.lastOutputAt ??
        run.startedAt
      )?.toISOString() ?? null,
    retryAt: (coordinator?.nextAttemptAt ?? pendingRunRetryAt(run))?.toISOString() ?? null,
    attempt: coordinator?.attempt ?? executionFailureRetryCount(run) + 1,
    maxAttempts: 3,
    recoveryOwner: null,
    nextAction: text(detail.nextAction) ?? run.nextAction,
    permittedActions: ["inspect_run"],
    predecessorRunId: run.retryOfRunId,
    successorRunId,
  };
  if (run.runtimeMode === "native" && run.status === "failed" && run.errorCode === "native_provider_terminal_failed"
    && coordinator?.unacceptedExpiry && coordinator.runId === run.id && coordinator.issueId === run.nativeIssueId && !successorRunId) {
    const provider = expiredPickupProvider(run.driverKind, detail.originalFailureCode);
    if (provider) projection.pickupExpiredFor = provider;
  }
  const set = (phase: ExecutionProjection["phase"], label: string) =>
    Object.assign(projection, { phase, label });
  if (waitingForProvider?.provider === "muse" && waitingForProvider.state === "stopping" && run.status === "running") {
    projection.canStop = false;
    projection.cause = "muse_stopping";
    projection.nextAction = "Wait for the run to end. Check Runtime for any outstanding worker review.";
    return set("finishing", "Stopping in Paperclip");
  }
  if (duetState === "stopping" && (run.status === "running" || run.status === "queued")) {
    projection.canStop = false;
    projection.cause = "duet_stopping";
    projection.nextAction = "Paperclip is stopping this run. Check Claude Duet for work that may still be running.";
    return set("finishing", "Stopping in Paperclip");
  }
  const duetUnavailable = () => {
    projection.cause = "agent_setup_failed";
    projection.recoveryOwner = "board";
    projection.nextAction = "Check that Claude Duet is enabled in experimental settings and reconnect the agent with an authorized operator.";
    return set("recovery_needed", "Claude Duet connection unavailable");
  };
  const duetAccess = () => {
    projection.cause = "duet_task_access";
    projection.recoveryOwner = "board";
    projection.nextAction = "Check task access for Claude Duet, the person who connected it and the person responsible for this run. Stop the run if access should stay restricted.";
    return set(run.status === "queued" ? "queued" : "waiting_for_provider", "Claude Duet needs task access");
  };
  if (recoveryAction?.status === "resolved" && recoveryAction.evidence?.automaticRecovery) {
    projection.cause = recoveryAction.cause;
    projection.nextAction = workspaceRecoveryDisplay(recoveryAction.evidence, run.id, { status: run.status, retryOffered: false })?.message
      ?? recoveryAction.nextAction;
    const continuation = recoveryAction.evidence.explicitUserContinuation as
      { previousRunId?: unknown; runId?: unknown } | undefined;
    const explicitSuccessor = text(continuation?.runId);
    if (continuation?.previousRunId === run.id && explicitSuccessor && explicitSuccessor !== run.id) {
      // The admission transaction already recorded the user's successor. Keep
      // the old failure diagnostic without making it hold the newer attempt.
      projection.successorRunId = explicitSuccessor;
      projection.nextAction = null;
      return set("completed", "Continued in another run");
    }
    // Diagnostic projection only: no user decision or replay affordance.
    return set("recovery_needed", "Stopped");
  }
  if (
    recoveryAction?.status === "resolved" &&
    recoveryAction.evidence?.executionReconciliation
  ) {
    if (recoveryAction.evidence.continuationDelivery === "invalidated") {
      projection.cause = "continuation_ownership_changed";
      projection.nextAction = "The task changed before this continuation started, so it was not started.";
      return set("failed", "Continuation cancelled");
    }
    // A hold the fresh-continuation fallback settled together with another:
    // the task continues through that record.
    if (recoveryAction.evidence.continuationDelivery === "coalesced") {
      projection.cause = null;
      projection.nextAction = "Paperclip continues the task in a fresh run from its saved work.";
      return set("queued", "Continuing automatically");
    }
    const reconciliation = recoveryAction.evidence.executionReconciliation;
    if (recoveryAction.cause === "native_restart_recovery_blocked"
      && recoveryAction.evidence.reason === "controller_process_space_unverified"
      && recoveryAction.evidence.continuationDelivery === "not_requested"
      && reconciliation && typeof reconciliation === "object" && !Array.isArray(reconciliation)
      && "runId" in reconciliation && reconciliation.runId === run.id
      && "controllerStopped" in reconciliation && reconciliation.controllerStopped === true
      && "providerStopped" in reconciliation && reconciliation.providerStopped === true
      && "controllerAuthorityDigest" in reconciliation && typeof reconciliation.controllerAuthorityDigest === "string" && /^[0-9a-f]{64}$/.test(reconciliation.controllerAuthorityDigest)) {
      const continuation = recoveryAction.evidence.explicitUserContinuation as
        { previousRunId?: unknown; runId?: unknown } | undefined;
      const explicitSuccessor = text(continuation?.runId);
      if (continuation?.previousRunId === run.id && explicitSuccessor && explicitSuccessor !== run.id) {
        projection.successorRunId = explicitSuccessor;
        projection.nextAction = null;
        return set("completed", "Continued in another run");
      }
      projection.cause = null;
      projection.nextAction = "The original execution was contained and its action outcomes reviewed. Use Retry to request another attempt.";
      return set("failed", "Execution contained");
    }
    const deliveredRunId = text(recoveryAction.evidence.continuationRunId);
    projection.successorRunId = deliveredRunId;
    projection.cause = null;
    projection.nextAction = deliveredRunId
      ? null
      : recoveryAction.evidence.freshContinuationSettlement
        ? "Paperclip continues the task in a fresh run from its saved work."
        : "The previous execution is reconciled. Its continuation is queued for delivery.";
    return set(
      deliveredRunId ? "completed" : "queued",
      deliveredRunId ? "Continued in another run"
        : recoveryAction.evidence.freshContinuationSettlement ? "Continuing automatically" : "Continuation queued",
    );
  }
  if (
    (run.status === "running" &&
      (run.executionControlDeadlineAt || coordinator?.controlDeadlineAt)) ||
    [
      "result_persisted",
      "ready_for_assessment",
      "arbitrating",
      "workspace_pending",
    ].includes(coordinator?.phase ?? "")
  )
    return set("finishing", "Finishing");
  if (successorRunId) return set("completed", "Continued in another run");
  if (run.status === "scheduled_retry" && run.scheduledRetryReason === "ai_connection_busy") {
    projection.nextAction = "Waiting for the AI subscription's current execution to finish; the scheduled check will revalidate access.";
    return set("retry_scheduled", "Waiting for AI subscription");
  }
  if (run.status === "scheduled_retry"
      && (run.scheduledRetryReason === "provider_limit_wait"
        || (run.scheduledRetryReason === "ai_connection_pool_wait"
          && run.contextSnapshot?.wakeReason === "provider_limit_retry"))) {
    const recheckAt = run.scheduledRetryAt ? ` at ${new Date(run.scheduledRetryAt).toISOString()}` : " when its scheduled check is due";
    projection.nextAction = `Paperclip will recheck the agent's provider usage limit${recheckAt} before starting work. The provider may still refuse it. To continue sooner, restore the provider allowance or change the agent's AI connection, then start a manual run.`;
    return set("retry_scheduled", "Waiting for provider usage");
  }
  if (run.status === "scheduled_retry" && run.scheduledRetryReason === "agent_directory_busy") {
    projection.nextAction = "Waiting for another run of this agent to finish with its files; this task continues automatically.";
    return set("retry_scheduled", "Waiting for agent files");
  }
  if (run.status === "scheduled_retry" && run.scheduledRetryReason === "workspace_busy") {
    projection.nextAction = "Waiting for the live workspace holder to finish; the scheduled check will revalidate ownership.";
    return set("retry_scheduled", "Waiting for workspace");
  }
  // Cleanup can fail before a finalization coordinator exists. The missing
  // row must not turn a quarantined native session into an ordinary Retry.
  const cleanupQuarantined = run.runtimeMode === "native" &&
    ["failed", "timed_out"].includes(run.status) &&
    run.errorCode === "native_session_cleanup_quarantined";
  if (!cleanupQuarantined && (
    coordinator?.phase === "retryable_failure" ||
    run.status === "scheduled_retry"
  )) {
    projection.recoveryOwner = "agent";
    if (coordinator?.failureCode === "native_governed_wait_settlement_pending") {
      projection.nextAction = "The work and waiting state are saved. Paperclip is confirming shutdown before continuing.";
      return set("finishing", "Finishing shutdown");
    }
    return set(
      projection.retryAt && new Date(projection.retryAt) > now
        ? "retry_scheduled"
        : "reconnecting",
      projection.retryAt && new Date(projection.retryAt) > now
        ? "Retry scheduled"
        : "Reconnecting",
    );
  }
  if (coordinator?.phase === "terminal_failure" || recoveryAction || cleanupQuarantined) {
    if (
      !cleanupQuarantined &&
      (coordinator?.failureCode === "native_provider_terminal_failed" ||
        coordinator?.failureCode === ACPX_STALLED_TOOL_ERROR_CODE) &&
      !detail.replacementDenied &&
      run.finishedAt &&
      now.getTime() - run.finishedAt.getTime() < EXECUTION_CONTROL_DEADLINE_MS
    ) {
      projection.recoveryOwner = "agent";
      projection.nextAction =
        "Checking that the previous provider stopped and its action outcomes are known before continuing.";
      return set("reconnecting", "Checking recovery");
    }
    projection.recoveryOwner = "board";
    projection.cause =
      recoveryAction?.cause ??
      text(detail.replacementDenied) ??
      projection.cause;
    projection.nextAction = recoveryAction?.nextAction ?? projection.nextAction;
    if (cleanupQuarantined && !projection.nextAction) {
      projection.nextAction = "Verify the stopped session and its saved work before starting a new attempt.";
    }
    projection.permittedActions.push("inspect_recovery");
    return set("recovery_needed", "Recovery needed");
  }
  if (run.status === "succeeded") {
    if (pending.length)
      return set(
        pending.some((row) => row.kind === "connection_intent")
          ? "waiting_for_access"
          : "waiting_for_answer",
        pending.some((row) => row.kind === "connection_intent")
          ? "Waiting for access"
          : "Waiting for answer",
      );
    if (responseWaitCurrent && run.resultJson?.finalizationPhase === "committed" &&
        run.resultJson.finalizationReasonCode === NATIVE_RESPONSE_WAKE_WAITING_REASON) {
      projection.nextAction = "The agent finished its turn and is waiting for a reply. Comment on the task or change its status to continue.";
      return set("waiting_for_answer", "Waiting for a reply");
    }
    return set("completed", "Completed");
  }
  if (isAcknowledgedLegacyUserStop(run)) {
    projection.cause = null;
    projection.nextAction = "Send a new message to continue from saved work.";
    return set("completed", "Stopped");
  }
  if (["failed", "cancelled", "timed_out", "interrupted"].includes(run.status))
    return set("failed", run.status === "cancelled" ? "Cancelled" : "Failed");
  if (run.status === "running") {
    const leaseConfirmed =
      coordinator?.phase === "observed" &&
      coordinator.leaseExpiresAt &&
      coordinator.leaseExpiresAt > now;
    let processConfirmed = false;
    if (run.runtimeMode === "legacy" && run.processPid) {
      try {
        process.kill(run.processPid, 0);
        processConfirmed = true;
      } catch {
        /* No execution confirmation. */
      }
    }
    if (waitingForProvider?.reconnecting) {
      if (waitingForProvider.provider === "claude_duet") {
        if (duetState === "access") return duetAccess();
        if (duetState !== "pickup") return duetUnavailable();
      }
      return set("reconnecting", "Reconnecting");
    }
    if (waitingForProvider && (leaseConfirmed || (waitingForProvider.provider === "muse" && !coordinator))) {
      projection.nextAction = waitingForProvider.provider === "muse"
        ? "Muse has not accepted this assignment yet."
        : "The assignment is offered. Waiting for the external agent to accept it.";
      if (waitingForProvider.offeredAt) projection.lastConfirmedActivityAt = waitingForProvider.offeredAt.toISOString();
      if (waitingForProvider.provider === "claude_duet") {
        if (waitingForProvider.pickupDeadline <= now) {
          projection.cause = "duet_offer_expired";
          projection.nextAction = "The pickup window closed. Wait for this run to end or use Stop.";
          return set("waiting_for_provider", "Claude Duet offer expired");
        }
        if (!waitingForProvider.current) {
          projection.cause = "duet_assignment_unavailable";
          projection.nextAction = "This assignment is no longer current. Wait for the run to end or use Stop.";
          return set("waiting_for_provider", "Claude Duet assignment unavailable");
        }
        if (duetState === "unavailable") return duetUnavailable();
        if (duetState === "access") return duetAccess();
        projection.manualPickup = "claude_duet";
        projection.manualPickupExpiresAt = waitingForProvider.pickupDeadline.toISOString();
        projection.nextAction = "Ask Claude Duet to read and accept the current Paperclip assignment.";
      }
      if (waitingForProvider.provider === "muse") {
        const { state, receiverContactAt } = waitingForProvider;
        if (state !== "waiting" && state !== "stopping") {
          const guidance = museOfferGuidance[state];
          projection.cause = guidance.cause;
          projection.nextAction = guidance.nextAction;
          return set("waiting_for_provider", guidance.label);
        }
        if (!projection.cause && museDetectorCheckOverdue(receiverContactAt, now.getTime())) {
          projection.cause = "muse_receiver_wait";
          projection.nextAction = "Muse has not accepted this assignment. Check the connection in Runtime and the detector in Muse.";
          return set("waiting_for_provider", museSilentLabel);
        }
      }
      return set("waiting_for_provider", `Waiting for ${externalProviderLabels[waitingForProvider.provider]}`);
    }
    return leaseConfirmed || processConfirmed
      ? set("working", "Working")
      : set("reconnecting", "Confirming execution");
  }
  // A stale pending selection holds admission until a person confirms it, so
  // it outranks waits that clear on their own (setup, capacity, settling).
  if (run.status === "queued" && !run.startedAt && pendingWorkspaceSelectionStale) {
    projection.cause = pendingWorkspaceSelectionStale.code;
    projection.pendingWorkspaceSelectionStale = pendingWorkspaceSelectionStale;
    projection.recoveryOwner = "board";
    projection.nextAction = "The pending workspace selection is stale. Confirm it with select_workspace"
      + ` against binding revision ${pendingWorkspaceSelectionStale.expectedBindingRevision}`
      + (pendingWorkspaceSelectionStale.requestKey ? " using the same request key" : "")
      + " before this turn can start.";
    return set("queued", "Workspace selection needs confirmation");
  }
  if (run.status === "queued" && !run.startedAt && setupAgent
    && isAgentAwaitingSetup(setupAgent)) {
    const needsRepair = setupAgent.retryRequired === true;
    projection.cause = needsRepair ? "agent_setup_failed" : "agent_setup_pending";
    projection.nextAction = needsRepair
      ? "Open the agent's Harness / Runtime settings to repair its configuration, then retry verification."
      : duetState ? "Finish setup and verification, then ask Claude Duet to collect this work."
      : "This turn starts automatically after the agent finishes setup and verification.";
    return set("queued", needsRepair ? "Agent setup needs attention" : "Waiting for agent setup");
  }
  if (run.status === "queued" && !run.startedAt && duetState && !predecessorCleanupRequired) {
    if (duetState === "unavailable") return duetUnavailable();
    if (duetState === "access") return duetAccess();
    projection.manualPickup = "claude_duet";
    projection.cause = agentQueue ? "agent_at_capacity" : "manual_pickup";
    if (agentQueue) projection.agentQueue = agentQueue;
    projection.nextAction = agentQueue
      ? `This turn is ${agentQueue.position} of ${agentQueue.queuedCount} in line. When the current work finishes, ask Claude Duet to collect this turn.`
      : "Ask Claude Duet to collect this turn from Paperclip.";
    return set("queued", "Waiting for Claude Duet pickup");
  }
  if (run.status === "queued" && !run.startedAt && readTaskDrain(now)) {
    projection.cause = "task_drain";
    projection.nextAction = "This turn will start automatically when maintenance finishes.";
    return set("queued", "Waiting for maintenance");
  }
  // Process-local, like the drain: while this server starts, recovers, or
  // shuts down, its full queued-run pass has not run (or no longer runs).
  const serverPhase = getStartupRecoveryState().phase;
  if (run.status === "queued" && startupQueuedRunPassOutstanding()) {
    projection.cause = "server_restarting";
    projection.nextAction = serverPhase === "draining"
      ? "The server is restarting for an update. This turn starts automatically on the replacement server."
      : "The server restarted and is finishing recovery. This turn starts automatically when recovery completes.";
    return set("queued", "Waiting for server restart");
  }
  if (run.status === "queued" && predecessorCleanupRequired) {
    projection.cause = "previous_run_cleanup_required";
    projection.recoveryOwner = "board";
    projection.nextAction = "The previous run's cleanup did not finish automatically. Inspect or reconcile the previous run before this turn can start.";
    return set("recovery_needed", "Previous run cleanup needs attention");
  }
  if (run.status === "queued" && waitingForPredecessor) {
    projection.cause = "previous_run_settling";
    projection.nextAction = "The previous run on this task is still releasing its runner. This turn starts automatically when it settles.";
    return set("queued", "Waiting for previous run to stop");
  }
  // Checked before the agent's limit: a free slot would not start this run.
  if (run.status === "queued" && !run.startedAt && routineHolder) {
    projection.cause = "routine_execution_in_progress";
    projection.nextAction = `This routine runs one task at a time and ${routineHolder === ANOTHER_ROUTINE_TASK ? "another of its tasks" : routineHolder} is still open with its run. This task starts automatically when that one finishes.`;
    return set("queued", `Waiting for ${routineHolder} to finish`);
  }
  if (run.status === "queued" && !run.startedAt && !projection.cause && museWait) {
    if (museWait === "worker" || museWait === "effects") {
      projection.cause = "muse_stop_wait";
      projection.nextAction = museWait === "effects"
        ? "Review the previous run's unresolved operations in the Muse connection before starting new work."
        : "Verify that the previous worker stopped, then confirm the exact assignment in the Muse connection.";
      return set("queued", museWait === "effects" ? "Review unresolved Muse effects" : "Confirm earlier Muse worker stopped");
    }
    projection.cause = "muse_receiver_wait";
    if (museWait === "silent") projection.museDetectorOverdue = true;
    projection.nextAction = museWait === "silent"
      ? "Paperclip hasn’t offered this request to Muse. Check the background detector’s last run and errors in Muse."
      : "Check the Muse connection on the agent's Runtime page. Paperclip keeps this run queued.";
    return set("queued", museWait === "silent" ? museSilentLabel : "Waiting for Muse connection");
  }
  if (run.status === "queued" && !run.startedAt && agentQueue) {
    projection.cause = "agent_at_capacity";
    projection.agentQueue = agentQueue;
    projection.nextAction = `${agentQueue.agentName} is running ${agentQueue.runningCount} of ${agentQueue.maxConcurrentRuns} tasks at once. This task is ${agentQueue.position} of ${agentQueue.queuedCount} in line and starts automatically when a slot frees.`;
    return set("queued", `Waiting for ${agentQueue.agentName}`);
  }
  return projection;
}
