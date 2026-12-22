import { createHash } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { textAsUuid } from "../../database-id-filter.js";
import {
  activityLog,
  agentTaskSessions,
  agentWakeupRequests,
  agents,
  approvals,
  companies,
  executionWorkspaces,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  nativeRunFinalizations,
  projects,
  type Db,
} from "@paperclipai/db";
import { ONBOARDING_FIRST_TASK_ORIGIN_KIND, readRemoteWorkspaceAuthority } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { evaluateAgentInvokability } from "../agent-invokability.js";
import { isAgentAwaitingSetup } from "../../modules/agent-lifecycle/index.js";
import { unadmittedChatWakeupCondition } from "../durable-chat-wakeup.js";
import { issueRecoveryActionService } from "../issue-recovery-actions.js";
import { issueService } from "../issues.js";
import { legacyControllerOwnerStamp } from "../legacy-controller-lease.js";
import { currentProcessProbe, proveOwnerGone, type OwnerProof, type LocalOwnerStamp } from "../owner-proof.js";
import { issueTreeControlService } from "../issue-tree-control.js";
import { taskInterruptionPresentations } from "../task-interruption-presentation.js";
import { activeIssueInteractionCondition } from "../issue-question-context.js";
import { CHAT_CONTROL_RECOVERY_STOP_CODE, CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE } from "../chat-control-recovery-stop.js";
import { awaitingFirstUserInputSql } from "./onboarding-first-task-wait.js";
import { workspaceRecoverySourceEligible } from "../workspace-recovery-source.js";
import { AUTOMATIC_FOLLOW_UPS_PER_MINUTE, createAutomaticFollowUpPacing, type AutomaticFollowUpPacing } from "./automatic-follow-up-pacing.js";
import { personInputAwaitsContinuation } from "./person-input-awaiting-continuation.js";
import { PENDING_CONTINUATION_BOUND_MS } from "../recovery-continuation-pacing.js";
import { HELD_RECOVERY_WAKE_KEYS, queuedRecoveryRunsOf } from "../recovery-queue-admission.js";
import { listPersonOriginSourceRunIds } from "../heartbeat/queued-run-line.js";
import { aliasedRun, oldestQueuedRunSql, queuedRunStalledSql } from "./stalled-queued-run-sql.js";
import { QUEUED_RUN_AGING_MS } from "../heartbeat/queued-run-dispatch-order.js";
import { canReadQueuedRunNotice } from "../queued-run-notice-access.js";
import { resolveCompanyDefaultResponsibleUserId } from "../run-identity.js";
import { isUniqueViolation } from "../../db-errors.js";
import { supportsUnscopedHeartbeat } from "../heartbeat-policy.js";
import { attributeBlock, BLOCK_ATTRIBUTION_WINDOW_MS, blockedStatusDetailsSql } from "../interruption-block-release.js";
import { ASSIGNED_WORK_CONTINUED_ACTION, PAUSED_FOR_AUTOMATIC_WORK, taskAutomaticAttempts } from "./task-automatic-attempts.js";
import { automaticRunCreationHeldUntil, readAutomaticWorkStatus, reserveAutomaticRunCreation } from "./automatic-run-brake.js";
import { isReattachPhaseActive, reattachPhaseRecheckAt } from "../heartbeat/run-admission.js";
import { wakeBecameFreshContinuation } from "./wake-became-fresh-continuation.js";
import { FRESH_CONTINUATION_CHECK_KEY, FRESH_CONTINUATION_LIMIT_REACHED_REASON } from "../fresh-continuation-fallback.js";
import { continueSweepTaskFromSavedWork, listContinuableRefusedChatIssueIds } from "./sweep-saved-work-continuation.js";
import { isSetupFailureBeforeProviderWork, setupFailureBeforeProviderWorkSql } from "../continuation-cause.js";
import { STRANDED_CONTINUATION_MAX_AGE_MS, STRANDED_KIND, STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS, strandedHoldContinuesAutomatically,
  type StrandedHoldRun } from "./stranded-hold-continuation.js";
import { readRemoteWorkspaceWriterHold, REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE,
  remoteWorkspaceHoldRefusesStart } from "../remote-workspace-writer-hold.js";
import {
  continuationActivityMessage,
  continuationAllowance,
  CONTINUATION_PENDING_MESSAGE,
  SAVED_WORK_RECOVERY_START_BOUND_MS,
  savedWorkRecoveryDueSince,
  CONTINUATION_REFUSED_MESSAGE,
  CONTINUATION_REFUSED_AGAIN_MESSAGE,
  CONTINUATION_BASE_BACKOFF_MS,
  CONTINUATION_REVIEW_MESSAGE,
  CONTINUATION_CAP_WINDOW_MS,
  evaluateAssignedWork,
  waitingReason,
  STALE_BLOCK_MS,
  NATIVE_STALL_MS,
  type AssignedWorkFacts,
  type AssignedWorkVerdict,
  type RunOwnerVerdict,
  type SavedWorkRecoveryFact,
  type ViolationReason,
} from "./assigned-work-invariant.js";

/** Activity action recorded for every automatic continuation. It is also the
 * durable claim two servers serialize on, and the per-task rate-limit ledger. */
export { ASSIGNED_WORK_CONTINUED_ACTION };
const QUEUED_RUN_NOTICE_REASON = "issue_queued_run_overdue";
const QUEUED_RUN_NOTICE_KEY_PREFIX = "issue_blocker_stalled:queue-age:";
const QUEUED_RUN_NOTICE_RECHECK_MS = 5 * 60_000;
export const ASSIGNED_WORK_CONTINUATION_SOURCE = "issue.assigned_work_invariant";
export const STRANDED_TRANSIENT_CONTINUED_OUTCOME = "stranded_transient_continued";
/** Repairs per process per minute, so a deploy with many violations does not
 * start hundreds of runs at once. The rest are deferred, newest first. */
export const ASSIGNED_WORK_REPAIRS_PER_MINUTE = AUTOMATIC_FOLLOW_UPS_PER_MINUTE;
/** Upper bound on tasks one report reads. */
export const ASSIGNED_WORK_REPORT_LIMIT = 2_000;
export const UNCHANGED_REFUSAL_MAX_WAIT_MS = 6 * 60 * 60_000;
const UNCHANGED_REFUSAL_CHAIN = 9;

const OPEN_STATUSES = ["todo", "in_progress", "blocked"] as const;
const PENDING_WAKE_STATUSES = ["queued", "deferred_issue_execution", "claimed"];
const DEFERRED_WAKE_PENDING_BOUND_MS = 5 * 60_000;
export { PENDING_CONTINUATION_BOUND_MS };
const NON_TERMINAL_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const NATIVE_PENDING_RECOVERY_STATES = ["awaiting_evidence", "awaiting_runner_reattach", "resuming_session", "bootstrap_incomplete"];
const PROVIDER_LIMIT_CAUSES = ["provider_quota", "native_provider_usage_limit"];

type IssueRow = Pick<typeof issues.$inferSelect, "id" | "companyId" | "status" | "assigneeAgentId" | "assigneeUserId" | "hiddenAt"
  | "blockedTransitionAt" | "updatedAt" | "unblockDescriptor" | "monitorNextCheckAt" | "conversationAgentId" | "originKind"
  | "projectId" | "statusVersion" | "executionState" | "identifier" | "createdAt" | "blockedOwnerNotifiedAt">;

/** TS twin of `latestRunFailedBeforeProviderWork` for the loaded facts. */
function chatFailedBeforeProviderWork(latest: RunRow | null, issue: Pick<IssueRow, "assigneeAgentId">, at: Date): boolean {
  if (!latest || latest.status !== "failed" || latest.agentId !== issue.assigneeAgentId || !latest.finishedAt) return false;
  if (at.getTime() - new Date(latest.finishedAt).getTime() > STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS) return false;
  return isSetupFailureBeforeProviderWork({ errorCode: latest.errorCode, resultJson: latest.resultJson });
}

/** TS twin of `latestRunRefusedAtDispatch` for the loaded facts. */
function chatRefusedAtDispatch(latest: RunRow | null, issue: Pick<IssueRow, "assigneeAgentId">, at: Date): boolean {
  if (!latest || latest.status !== "cancelled" || latest.startedAt != null || latest.agentId !== issue.assigneeAgentId
    || latest.errorCode !== "execution_reconciliation_required" || !latest.finishedAt) return false;
  return at.getTime() - new Date(latest.finishedAt).getTime() < STRANDED_CONTINUATION_MAX_AGE_MS;
}

type RunRow = Pick<typeof heartbeatRuns.$inferSelect, "id" | "status" | "agentId" | "runtimeMode" | "errorCode" | "error"
  | "finishedAt" | "scheduledRetryAt" | "controllerBootId" | "controllerLeaseExpiresAt" | "controllerProcess" | "resultJson"> & {
  issueId: string;
  startedAt?: Date | null;
};

export type PrefetchedAssignedWork = { issue: IssueRow; facts: AssignedWorkFacts };

export type AssignedWorkDeps = {
  pacing?: AutomaticFollowUpPacing;
  enqueueWakeup: (agentId: string, opts: {
    source: "automation" | "assignment"; triggerDetail: "system"; reason: string;
    payload: Record<string, unknown>; requestedByActorType: "system"; requestedByActorId: null;
    contextSnapshot: Record<string, unknown>;
    idempotencyKey?: string;
    allowRunCoalescing?: boolean;
  }) => Promise<{ id: string } | null>;
  /** Runs this process executes now. */
  liveRunExecutions?: Readonly<{ has(id: string): boolean }>;
  /** Heartbeat's lost-process settle path for a running run whose owner is gone. */
  settleLostRunProcess?: (scope: { companyId: string; runId: string; onDeferredDeadline?: (at: number) => void }) => Promise<unknown>;
  /** Starts a saved-work recovery the recovery queue has not reached in time. */
  startSavedWorkRecovery?: (source: { companyId: string; issueId: string; runId: string; actionId: string }) =>
    Promise<"started" | "in_flight" | "busy" | "not_eligible">;
  cancelStalledQueuedRun?: (scope: { companyId: string; runId: string; version: string; attachedWakes: number }) => Promise<boolean>;
  /** Shared owner proof, injectable for tests. */
  proveOwner?: (stamp: LocalOwnerStamp) => Promise<OwnerProof>;
  now?: () => Date;
};

export type AssignedWorkCheck = {
  verdict: AssignedWorkVerdict;
  outcome: "ok" | "settling" | "repaired" | "settled_lost_run" | "deferred_rate_limit" | "deferred_cap" | "deferred_reattach_phase" | "stale_reported" | "left_to_hold_owner" | "left_to_native_recovery" | "changed" | "enqueue_refused"
    | "waiting_on_recovery" | "started_saved_work_recovery" | "saved_work_recovery_busy"
    | "replaced_stalled_run" | "left_person_work" | "left_stalled_replacement" | "waiting_unchanged";
  retryAt: Date | null;
};

const rowsOf = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : ((value as { rows?: T[] })?.rows ?? []);

const json = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

/** Per-pass accounting, logged once per burst of checks (no timer while idle). */
function createPassLog() {
  let pass: { startedAt: number; checked: number; ok: Record<string, number>; violations: Record<string, number>;
    repaired: number; deferred: number; stale: number } | null = null;
  let timer: NodeJS.Timeout | null = null;
  const flush = () => {
    timer = null;
    if (!pass) return;
    const summary = pass; pass = null;
    logger.info({ event: "assigned_work_invariant.pass", checked: summary.checked, ok: summary.ok,
      violations: summary.violations, repaired: summary.repaired, deferredByRateLimit: summary.deferred,
      staleBlockedReported: summary.stale, durationMs: Date.now() - summary.startedAt }, "assigned-work invariant pass");
  };
  return {
    record(check: AssignedWorkCheck) {
      pass ??= { startedAt: Date.now(), checked: 0, ok: {}, violations: {}, repaired: 0, deferred: 0, stale: 0 };
      pass.checked += 1;
      const verdict = check.verdict;
      if (verdict.kind === "ok") {
        const key = verdict.clause === "live_run" ? "live_run" : verdict.clause === "pending_intent" ? `pending:${verdict.intent}` : `waiting:${verdict.reason}`;
        pass.ok[key] = (pass.ok[key] ?? 0) + 1;
      } else if (verdict.kind === "violation") {
        pass.violations[verdict.reason] = (pass.violations[verdict.reason] ?? 0) + 1;
      }
      if (check.outcome === "repaired" || check.outcome === "settled_lost_run" || check.outcome === "started_saved_work_recovery"
        || check.outcome === "replaced_stalled_run") pass.repaired += 1;
      if (check.outcome === "deferred_rate_limit" || check.outcome === "deferred_cap") pass.deferred += 1;
      if (check.outcome === "stale_reported") pass.stale += 1;
      if (!timer) { timer = setTimeout(flush, 5_000); timer.unref?.(); }
    },
    flush,
  };
}

function leftToWorkspaceWriterHold(status: string, facts: AssignedWorkFacts, verdict: AssignedWorkVerdict): boolean {
  return status !== "blocked" && facts.workspaceWriterRefused === true && verdict.kind === "violation"
    && (verdict.reason === "retry_offered" || verdict.reason === "no_pending_path");
}

/** Succeeded runs by the current assignee on open tasks are owned by their
 * bounded continuation paths (`reconcileStrandedAssignedIssues` for native
 * `in_progress`, `reconcileLegacyContinuation` for legacy `in_progress`/`todo`)
 * so the invariant sweep never races their backoff, bypasses their attempt
 * limits, or re-wakes agents every 15 minutes indefinitely. */
function leftToSucceededContinuationOwner(
  status: string,
  facts: AssignedWorkFacts,
  verdict: AssignedWorkVerdict,
): boolean {
  if (verdict.kind !== "violation" || verdict.reason !== "no_pending_path") return false;
  const latest = facts.latestRun;
  if (!latest || latest.status !== "succeeded") return false;
  if (latest.agentId && facts.issue.assigneeAgentId && latest.agentId !== facts.issue.assigneeAgentId) return false;
  if (latest.runtimeMode === "native") return status === "in_progress";
  return status === "in_progress" || status === "todo";
}

type SweepAgentRow = Pick<typeof agents.$inferSelect,
  "id" | "companyId" | "name" | "reportsTo" | "status" | "updatedAt" | "adapterType" | "adapterConfig"
  | "runtimeConfig" | "defaultEnvironmentId" | "lifecycleState" | "lifecycleHolds"
  | "lifecycleRequiredPluginIds" | "harnessVerifiedDigest" | "pauseReason" | "budgetMonthlyCents" | "permissions">;

const sweepAgentColumns = {
  id: agents.id,
  companyId: agents.companyId,
  name: agents.name,
  reportsTo: agents.reportsTo,
  status: agents.status,
  updatedAt: agents.updatedAt,
  adapterType: agents.adapterType,
  adapterConfig: agents.adapterConfig,
  runtimeConfig: agents.runtimeConfig,
  defaultEnvironmentId: agents.defaultEnvironmentId,
  lifecycleState: agents.lifecycleState,
  lifecycleHolds: agents.lifecycleHolds,
  lifecycleRequiredPluginIds: agents.lifecycleRequiredPluginIds,
  harnessVerifiedDigest: agents.harnessVerifiedDigest,
  pauseReason: agents.pauseReason,
  budgetMonthlyCents: agents.budgetMonthlyCents,
  permissions: agents.permissions,
};

function agentConfigDigest(agent: SweepAgentRow): string {
  return createHash("sha256").update(JSON.stringify({
    adapterType: agent.adapterType,
    adapterConfig: agent.adapterConfig,
    runtimeConfig: agent.runtimeConfig,
    defaultEnvironmentId: agent.defaultEnvironmentId,
    lifecycleState: agent.lifecycleState,
    lifecycleHolds: agent.lifecycleHolds,
    lifecycleRequiredPluginIds: agent.lifecycleRequiredPluginIds,
    harnessVerifiedDigest: agent.harnessVerifiedDigest,
    pauseReason: agent.pauseReason,
    budgetMonthlyCents: agent.budgetMonthlyCents,
    permissions: agent.permissions,
  })).digest("hex").slice(0, 16);
}

export function assignedWorkSweep(db: Db, deps: AssignedWorkDeps) {
  const now = () => deps.now?.() ?? new Date();
  const proveOwner = deps.proveOwner ?? ((stamp: LocalOwnerStamp) => proveOwnerGone(stamp, { ...currentProcessProbe(), readOnly: true }));
  const passLog = createPassLog();
  const pacing = deps.pacing ?? createAutomaticFollowUpPacing();
  const reportedStalledRuns = new Set<string>();
  const sweepTreeControl = issueTreeControlService(db);

  async function runOwner(run: RunRow, at: Date, proveOwners = true): Promise<RunOwnerVerdict> {
    if (run.status !== "running") return "alive";
    if (deps.liveRunExecutions?.has(run.id)) return "alive";
    // Native runs are owned through the native coordinator's fenced claims,
    // which the native settle watch judges. Never declare them gone here.
    if (run.runtimeMode !== "legacy") return "unprovable";
    // A held lease is a live owner, including another server during a deploy overlap.
    if (run.controllerLeaseExpiresAt && run.controllerLeaseExpiresAt.getTime() > at.getTime()) return "alive";
    const stamp = legacyControllerOwnerStamp(run);
    if (!stamp || !proveOwners) return "unprovable";
    const proof = await proveOwner(stamp);
    return proof.verdict;
  }

  /** `database` is the connection to read through: the claim passes its
   * transaction, so the re-check holds no second pool connection while the
   * task row is locked and sees exactly what the lock protects. Owner proofs
   * that reach other connections are skipped there (`proveOwners: false`):
   * a lapsed-lease run is then treated as live, which only stops the repair. */
  async function loadFacts(companyId: string, issueRows: IssueRow[],
    options: { database?: Db; proveOwners?: boolean } = {}): Promise<Map<string, AssignedWorkFacts>> {
    const database = options.database ?? db;
    const proveOwners = options.proveOwners ?? true;
    const treeControl = database === db ? sweepTreeControl : issueTreeControlService(database);
    const result = new Map<string, AssignedWorkFacts>();
    if (!issueRows.length) return result;
    const at = now();
    const ids = issueRows.map(issue => issue.id);
    const idParam = sql`${sql.param(ids)}::text[]`;
    const runIssue = sql<string>`${heartbeatRuns.contextSnapshot}->>'issueId'`;
    const runColumns = {
      issueId: runIssue, id: heartbeatRuns.id, status: heartbeatRuns.status, agentId: heartbeatRuns.agentId,
      runtimeMode: heartbeatRuns.runtimeMode, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error, finishedAt: heartbeatRuns.finishedAt,
      scheduledRetryAt: heartbeatRuns.scheduledRetryAt, controllerBootId: heartbeatRuns.controllerBootId,
      controllerLeaseExpiresAt: heartbeatRuns.controllerLeaseExpiresAt, controllerProcess: heartbeatRuns.controllerProcess,
      resultJson: sql<Record<string, unknown> | null>`jsonb_build_object('cancelledByActorType', ${heartbeatRuns.resultJson}->'cancelledByActorType')`,
    };
    const agentIds = [...new Set(issueRows.flatMap(issue => issue.assigneeAgentId ? [issue.assigneeAgentId] : []))];
    const blockedRows = issueRows.filter(issue => issue.status === "blocked");
    const hasAwaitingFirstInputCandidate = issueRows.some(
      issue => issue.originKind === ONBOARDING_FIRST_TASK_ORIGIN_KIND || issue.originKind === "chat_channel",
    );
    const pendingContinuationCondition = and(
      sql`${issueRecoveryActions.evidence}->>'continuationDelivery' = 'pending'`,
      // Recent, or waiting its turn behind the agent's queued recovery runs.
      sql`(coalesce(${issueRecoveryActions.evidence}#>>'{freshContinuation,recordedAt}', ${issueRecoveryActions.resolvedAt}::text,
        ${issueRecoveryActions.updatedAt}::text)::timestamptz
        > ${at.toISOString()}::timestamptz - ${`${PENDING_CONTINUATION_BOUND_MS} milliseconds`}::interval
        or exists (${queuedRecoveryRunsOf(sql`${issueRecoveryActions.companyId}`, sql`${issueRecoveryActions.returnOwnerAgentId}`)}))`,
    )!;
    const heldWakeCondition = and(
      or(...HELD_RECOVERY_WAKE_KEYS.map(key => sql`${issueRecoveryActions.evidence} #>> array[${key}::text, 'wake'] = 'pending'`)),
      sql`exists (${queuedRecoveryRunsOf(sql`${issues.companyId}`, sql`${issues.assigneeAgentId}`)})`,
    )!;
    const [activeRuns, latestRuns, wakes, issueFlags, nativePending, goals, interactions, approvalRows,
      blockerSummaryRows, childRows, actionMap, agentRows, companyRows, blockActivity, interruptions,
      savedWorkRows, resolvedRecoveryWakes] = await Promise.all([
      database.select({ ...runColumns, createdAt: heartbeatRuns.createdAt, stalledQueued: queuedRunStalledSql(aliasedRun("heartbeat_runs"), at),
        oldestQueued: oldestQueuedRunSql(aliasedRun("heartbeat_runs")),
        replacesStalledRunId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'replacesStalledRunId'`,
        explicitUserContinuation: sql<boolean>`jsonb_typeof(${heartbeatRuns.contextSnapshot}->'explicitUserContinuation') = 'object'` })
        .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId),
          inArray(heartbeatRuns.status, NON_TERMINAL_RUN_STATUSES), sql`${runIssue} = any(${idParam})`)),
      // The newest run per task, read through the (company, issueId, created) index.
      database.execute<RunRow & { issue_id: string }>(sql`select requested.id as "issueId", latest.*
        from unnest(${idParam}) as requested(id)
        cross join lateral (
          select r.id, r.status, r.agent_id as "agentId", r.runtime_mode as "runtimeMode", r.error_code as "errorCode",
            r.error, r.started_at as "startedAt", r.finished_at as "finishedAt", r.scheduled_retry_at as "scheduledRetryAt",
            r.controller_boot_id as "controllerBootId", r.controller_lease_expires_at as "controllerLeaseExpiresAt",
            r.controller_process as "controllerProcess",
            jsonb_build_object('cancelledByActorType', r.result_json->'cancelledByActorType',
              'executionRecovery', r.result_json->'executionRecovery',
              'providerFailure', r.result_json->'providerFailure',
              'workspaceProviderFailure', r.result_json->'workspaceProviderFailure',
              'connectionFailure', r.result_json->'connectionFailure') as "resultJson"
          from heartbeat_runs r
          where r.company_id = ${companyId} and (r.context_snapshot->>'issueId') = requested.id
          order by r.created_at desc, r.id desc limit 1
        ) latest`),
      database.select({ issueId: sql<string>`${agentWakeupRequests.payload}->>'issueId'`, count: sql<number>`count(*)::int` })
        .from(agentWakeupRequests).where(and(eq(agentWakeupRequests.companyId, companyId),
          inArray(agentWakeupRequests.status, PENDING_WAKE_STATUSES),
          sql`(${agentWakeupRequests.status} = 'queued'
            or (${agentWakeupRequests.status} = 'deferred_issue_execution'
              and ${agentWakeupRequests.createdAt} > ${at.toISOString()}::timestamptz - ${`${DEFERRED_WAKE_PENDING_BOUND_MS} milliseconds`}::interval)
            -- A claimed wake becomes a run within seconds; one claimed long ago with no run never will.
            or (${agentWakeupRequests.status} = 'claimed' and (${agentWakeupRequests.runId} is not null
              or coalesce(${agentWakeupRequests.claimedAt}, ${agentWakeupRequests.createdAt})
                > ${at.toISOString()}::timestamptz - ${`${DEFERRED_WAKE_PENDING_BOUND_MS} milliseconds`}::interval)))`,
          sql`not exists (select 1 from heartbeat_runs wake_run where wake_run.id = ${agentWakeupRequests.runId}
            and ${queuedRunStalledSql(aliasedRun("wake_run"), at)})`,
          sql`${agentWakeupRequests.payload}->>'issueId' = any(${idParam})`))
        .groupBy(sql`${agentWakeupRequests.payload}->>'issueId'`),
      database.select({
        id: issues.id,
        hasChatWake: sql<boolean>`(${unadmittedChatWakeupCondition(issues.id, issues.companyId)})`,
        awaitingFirstInput: hasAwaitingFirstInputCandidate
          ? sql<boolean>`(${awaitingFirstUserInputSql(issues.companyId, issues.id, issues.originKind)})`
          : sql<boolean>`false`,
      }).from(issues).where(and(
        eq(issues.companyId, companyId),
        inArray(issues.id, ids),
        hasAwaitingFirstInputCandidate
          ? or(
              unadmittedChatWakeupCondition(issues.id, issues.companyId),
              awaitingFirstUserInputSql(issues.companyId, issues.id, issues.originKind),
            )
          : unadmittedChatWakeupCondition(issues.id, issues.companyId),
      )),
      database.select({ issueId: nativeRunFinalizations.issueId, runId: nativeRunFinalizations.runId,
        recoveryState: nativeRunFinalizations.recoveryState, leaseExpiresAt: nativeRunFinalizations.leaseExpiresAt,
        updatedAt: nativeRunFinalizations.updatedAt }).from(nativeRunFinalizations).where(and(
        eq(nativeRunFinalizations.companyId, companyId), inArray(nativeRunFinalizations.issueId, ids),
        isNull(nativeRunFinalizations.resultId),
        // Same native paths as the stranded sweep's active-path check: a
        // restart recovery the coordinator owns, or a retryable failure it
        // will finalize — unless a continuation already replaced the run.
        or(inArray(nativeRunFinalizations.recoveryState, NATIVE_PENDING_RECOVERY_STATES),
          eq(nativeRunFinalizations.phase, "retryable_failure")),
        sql`coalesce(${nativeRunFinalizations.failureDetail}->>'replacementDenied', '') = ''`)),
      database.select({ taskKey: agentTaskSessions.taskKey, agentId: agentTaskSessions.agentId, goalStatus: agentTaskSessions.goalStatus,
        goalDesiredState: agentTaskSessions.goalDesiredState })
        .from(agentTaskSessions).where(and(eq(agentTaskSessions.companyId, companyId), inArray(agentTaskSessions.taskKey, ids),
          sql`${agentTaskSessions.goalStatus} is not null`, sql`${agentTaskSessions.goalStatus} <> 'complete'`)),
      database.select({ issueId: issueThreadInteractions.issueId, count: sql<number>`count(*)::int` }).from(issueThreadInteractions)
        .where(and(eq(issueThreadInteractions.companyId, companyId), inArray(issueThreadInteractions.issueId, ids),
          eq(issueThreadInteractions.status, "pending"), activeIssueInteractionCondition()))
        .groupBy(issueThreadInteractions.issueId),
      database.select({ issueId: issueApprovals.issueId, count: sql<number>`count(*)::int` }).from(issueApprovals)
        .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId))
        .where(and(eq(issueApprovals.companyId, companyId), inArray(issueApprovals.issueId, ids), eq(approvals.status, "pending")))
        .groupBy(issueApprovals.issueId),
      database.select({
        issueId: issueRelations.relatedIssueId,
        openCount: sql<number>`count(*) filter (where ${issues.status} not in ('done', 'cancelled'))::int`,
        resolvedAt: sql<string | null>`max(coalesce(${issues.completedAt}, ${issues.cancelledAt})) filter (where ${issues.status} in ('done', 'cancelled'))`,
      }).from(issueRelations)
        .innerJoin(issues, and(eq(issues.id, issueRelations.issueId), eq(issues.companyId, issueRelations.companyId)))
        .where(and(eq(issueRelations.companyId, companyId), inArray(issueRelations.relatedIssueId, ids),
          eq(issueRelations.type, "blocks")))
        .groupBy(issueRelations.relatedIssueId),
      database.select({ parentId: issues.parentId, count: sql<number>`count(*)::int` }).from(issues)
        .where(and(eq(issues.companyId, companyId), inArray(issues.parentId, ids), sql`${issues.status} not in ('done', 'cancelled')`,
          isNull(issues.hiddenAt))).groupBy(issues.parentId),
      issueRecoveryActionService(database).listActiveForIssues(companyId, ids),
      agentIds.length ? database.select(sweepAgentColumns).from(agents).where(and(eq(agents.companyId, companyId), inArray(agents.id, agentIds))) : [],
      database.select({ status: companies.status, pauseReason: companies.pauseReason }).from(companies).where(eq(companies.id, companyId)),
      blockedRows.length ? database.execute<{ issueId: string; actorType: string; actorId: string; agentId: string | null; details: unknown }>(sql`
        select requested.id as "issueId", latest.actor_type as "actorType", latest.actor_id as "actorId",
          latest.agent_id as "agentId", latest.details
        from jsonb_to_recordset(${JSON.stringify(blockedRows.map(issue => ({ id: issue.id,
          blocked_at: (issue.blockedTransitionAt ?? issue.updatedAt).toISOString() })))}::jsonb) as requested(id text, blocked_at timestamptz)
        cross join lateral (
          select a.actor_type, a.actor_id, a.agent_id, a.details from activity_log a
          where a.company_id = ${companyId} and a.entity_type = 'issue' and a.entity_id = requested.id
            and a.created_at between requested.blocked_at - make_interval(secs => ${BLOCK_ATTRIBUTION_WINDOW_MS / 1000})
              and requested.blocked_at + make_interval(secs => ${BLOCK_ATTRIBUTION_WINDOW_MS / 1000})
            and ${blockedStatusDetailsSql(sql`a.details`)}
          order by a.created_at desc limit 1
        ) latest`) : [],
      taskInterruptionPresentations(database, companyId, issueRows.map(issue => ({ id: issue.id, companyId: issue.companyId,
        status: issue.status, assigneeAgentId: issue.assigneeAgentId, projectId: issue.projectId }))),
      // Saved-work recoveries the recovery queue still owes: exactly what its
      // worker selects, so "pending" means the worker will start it.
      database.select({ issueId: issueRecoveryActions.sourceIssueId, actionId: issueRecoveryActions.id, runId: heartbeatRuns.id,
        finishedAt: heartbeatRuns.finishedAt,
        state: sql<string>`${issueRecoveryActions.evidence}#>>'{systemRecovery,state}'`,
        nextAttemptAt: sql<unknown>`${issueRecoveryActions.evidence}#>'{systemRecovery,nextAttemptAt}'`,
        activeAt: sql<unknown>`${issueRecoveryActions.evidence}->'systemRecoveryActiveAt'` })
        .from(issueRecoveryActions).innerJoin(heartbeatRuns, and(eq(heartbeatRuns.companyId, issueRecoveryActions.companyId),
          sql`${heartbeatRuns.id}::text = ${issueRecoveryActions.evidence}->>'runId'`))
        .where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.sourceIssueId, ids),
          inArray(heartbeatRuns.status, ["failed", "interrupted", "timed_out", "cancelled", "succeeded"]),
          workspaceRecoverySourceEligible(),
          sql`${issueRecoveryActions.evidence}#>>'{systemRecovery,state}' in ('scheduled', 'running', 'awaiting_evidence')`))
        .orderBy(desc(issueRecoveryActions.createdAt)),
      // Combined resolved-action pending continuations and held recovery wakes
      // (see HELD_RECOVERY_WAKE_KEYS) in one scan instead of two sequential queries.
      database.select({
        issueId: issueRecoveryActions.sourceIssueId,
        returnOwnerAgentId: issueRecoveryActions.returnOwnerAgentId,
        assigneeAgentId: issues.assigneeAgentId,
        isPendingContinuation: sql<boolean>`(${pendingContinuationCondition})`,
        isHeldWake: sql<boolean>`(${heldWakeCondition})`,
      }).from(issueRecoveryActions)
        .innerJoin(issues, and(eq(issues.companyId, issueRecoveryActions.companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
        .where(and(
          eq(issueRecoveryActions.companyId, companyId),
          inArray(issueRecoveryActions.sourceIssueId, ids),
          eq(issueRecoveryActions.status, "resolved"),
          or(pendingContinuationCondition, heldWakeCondition),
        )),
    ]);

    const strandedRunIds = [...actionMap.values()].filter(action => action.kind === STRANDED_KIND && action.ownerType === "board")
      .map(action => action.evidence?.latestRunId).filter((id): id is string => typeof id === "string" && /^[0-9a-f-]{36}$/i.test(id));
    const strandedRuns = new Map<string, StrandedHoldRun>((strandedRunIds.length ? await database.select({ id: heartbeatRuns.id,
      agentId: heartbeatRuns.agentId, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error,
      finishedAt: heartbeatRuns.finishedAt, retryOfRunId: heartbeatRuns.retryOfRunId, scheduledRetryReason: heartbeatRuns.scheduledRetryReason,
      contextSnapshot: heartbeatRuns.contextSnapshot, runnerProfileJson: heartbeatRuns.runnerProfileJson,
      executionRecovery: sql<StrandedHoldRun["executionRecovery"]>`${heartbeatRuns.resultJson}->'executionRecovery'`,
      providerFailure: sql<unknown>`${heartbeatRuns.resultJson}->'providerFailure'`,
      configurationIncomplete: sql<unknown>`${heartbeatRuns.resultJson}->'configurationIncomplete'`,
      workspaceProviderFailure: sql<unknown>`${heartbeatRuns.resultJson}->'workspaceProviderFailure'`,
      connectionFailure: sql<unknown>`${heartbeatRuns.resultJson}->'connectionFailure'` })
      .from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, strandedRunIds))) : [])
      .map(({ id, ...run }) => [id, run]));
    const writerPending = (run: { errorCode: string | null; error: string | null } | null | undefined) =>
      run?.errorCode === "setup_failed" && run.error === REMOTE_WORKSPACE_WRITER_PENDING_MESSAGE;
    const writerHeldIssueIds = [...new Set([
      ...[...actionMap.entries()].filter(([, action]) => writerPending(strandedRuns.get(String(action.evidence?.latestRunId ?? ""))))
        .map(([issueId]) => issueId),
      ...rowsOf<RunRow>(latestRuns).filter(run => writerPending(run)).map(run => run.issueId),
    ])];
    const writerRefusedIssueIds = new Set<string>();
    if (writerHeldIssueIds.length) {
      const bound = await database.select({ issueId: issues.id, metadata: executionWorkspaces.metadata }).from(issues)
        .innerJoin(executionWorkspaces, and(eq(executionWorkspaces.companyId, issues.companyId),
          eq(executionWorkspaces.id, issues.executionWorkspaceId)))
        .where(and(eq(issues.companyId, companyId), inArray(issues.id, writerHeldIssueIds)));
      for (const row of bound) {
        const authority = readRemoteWorkspaceAuthority(row.metadata);
        if (authority && remoteWorkspaceHoldRefusesStart(
          await readRemoteWorkspaceWriterHold(database, { companyId, authority }), at.getTime())) writerRefusedIssueIds.add(row.issueId);
      }
    }
    const agentsById = new Map<string, SweepAgentRow & { invokable: boolean }>();
    const fetchedAgents = agentRows as SweepAgentRow[];
    const fetchedAgentIds = new Set(fetchedAgents.map(agent => agent.id));
    const needsCompanyOrgChain = fetchedAgents.some(agent => agent.reportsTo !== null && !fetchedAgentIds.has(agent.reportsTo));
    const companyAgents = needsCompanyOrgChain
      ? await database.select({ id: agents.id, companyId: agents.companyId, name: agents.name,
          reportsTo: agents.reportsTo, status: agents.status }).from(agents).where(eq(agents.companyId, companyId))
      : fetchedAgents.map(agent => ({ id: agent.id, companyId: agent.companyId, name: agent.name,
          reportsTo: agent.reportsTo, status: agent.status }));
    for (const agent of fetchedAgents) {
      // An agent still being set up, or held by a lifecycle hold, takes no work
      // yet; its setup or release is the next move, not a continuation.
      const ready = !isAgentAwaitingSetup(agent) && (agent.lifecycleHolds ?? []).length === 0;
      agentsById.set(agent.id, { ...agent, invokable: ready && evaluateAgentInvokability(agent, companyAgents).invokable });
    }
    const company = companyRows[0];
    const companyBudget = company?.pauseReason === "budget" || company?.pauseReason === "budget_exceeded";
    const counts = (rows: Array<{ issueId: string | null; count: number }>) =>
      new Map(rows.filter(row => row.issueId).map(row => [row.issueId!, Number(row.count)]));
    const issueById = new Map(issueRows.map(row => [row.id, row]));
    const wakeCounts = counts(wakes);
    for (const row of resolvedRecoveryWakes) {
      const issue = issueById.get(row.issueId);
      if (!issue) continue;
      if (row.isPendingContinuation && row.returnOwnerAgentId && issue.assigneeAgentId === row.returnOwnerAgentId) {
        wakeCounts.set(row.issueId, (wakeCounts.get(row.issueId) ?? 0) + 1);
      }
      if (row.isHeldWake && row.assigneeAgentId && issue.assigneeAgentId === row.assigneeAgentId) {
        wakeCounts.set(row.issueId, (wakeCounts.get(row.issueId) ?? 0) + 1);
      }
    }
    const chatWakeIds = new Set(issueFlags.filter(row => row.hasChatWake).map(row => row.id));
    // A native restart-recovery claim that nobody renewed for NATIVE_STALL_MS
    // is not a pending path, and its still-running run is not live.
    const stalledRunIds = new Set(nativePending.filter(row => row.recoveryState
      && !deps.liveRunExecutions?.has(row.runId)
      && (!row.leaseExpiresAt || row.leaseExpiresAt.getTime() < at.getTime() - NATIVE_STALL_MS)
      && row.updatedAt.getTime() < at.getTime() - NATIVE_STALL_MS).map(row => row.runId));
    const nativeIds = new Set(nativePending.filter(row => !stalledRunIds.has(row.runId)).map(row => row.issueId));
    const epochMs = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
    const savedWorkByIssue = new Map<string, SavedWorkRecoveryFact>();
    for (const row of savedWorkRows) {
      if (savedWorkByIssue.has(row.issueId)) continue;
      savedWorkByIssue.set(row.issueId, { actionId: row.actionId, runId: row.runId,
        state: row.state as SavedWorkRecoveryFact["state"], nextAttemptAt: epochMs(row.nextAttemptAt), activeAt: epochMs(row.activeAt),
        sourceFinishedAt: row.finishedAt ? new Date(row.finishedAt) : null });
    }
    const interactionCounts = counts(interactions);
    const approvalCounts = counts(approvalRows);
    const blockerCounts = new Map(blockerSummaryRows.filter(row => row.issueId && Number(row.openCount) > 0)
      .map(row => [row.issueId!, Number(row.openCount)]));
    const resolvedBlockerAt = new Map(blockerSummaryRows.filter(row => row.issueId && row.resolvedAt)
      .map(row => [row.issueId!, new Date(row.resolvedAt!)]));
    const childCounts = counts(childRows.map(row => ({ issueId: row.parentId, count: row.count })));
    const onboardingIds = new Set(issueFlags.filter(row => row.awaitingFirstInput).map(row => row.id));
    const latestByIssue = new Map(rowsOf<RunRow>(latestRuns).map(row => [row.issueId, row]));
    const blockActivityByIssue = new Map(rowsOf<{ issueId: string; actorType: string; actorId: string; agentId: string | null; details: unknown }>(blockActivity)
      .map(row => [row.issueId, row]));

    const stalledQueuedIds = activeRuns.filter(row => row.stalledQueued).map(row => row.id);
    const personQueuedIds = new Set(stalledQueuedIds.length ? await listPersonOriginSourceRunIds(database, companyId, stalledQueuedIds) : []);
    const ownedRunsByIssue = new Map<string, AssignedWorkFacts["activeRuns"]>();
    for (const issue of issueRows) {
      const ownedRuns: AssignedWorkFacts["activeRuns"] = [];
      for (const run of activeRuns.filter(row => row.issueId === issue.id)) {
        ownedRuns.push({ id: run.id, status: run.status, scheduledRetryAt: run.scheduledRetryAt,
          owner: stalledRunIds.has(run.id) && run.status === "running" ? "stalled" : await runOwner(run as RunRow, at, proveOwners),
          ...(run.oldestQueued && run.agentId === issue.assigneeAgentId ? { oldestQueuedSince: new Date(run.createdAt) } : {}),
          queuedStall: run.stalledQueued ? { personWork: personQueuedIds.has(run.id) || Boolean(run.explicitUserContinuation),
            replacement: Boolean(run.replacesStalledRunId), queuedSince: new Date(run.createdAt) } : null });
      }
      ownedRunsByIssue.set(issue.id, ownedRuns);
    }
    const pauseCheckIds = issueRows.filter(issue => !ownedRunsByIssue.get(issue.id)!.some(run => run.owner !== "gone")
      && !(wakeCounts.get(issue.id) ?? 0)).map(issue => issue.id);
    const pauseHeldIds = await treeControl.listActivePauseHeldIssueIds(companyId, pauseCheckIds);
    const refusedChatCandidates = issueRows.filter(issue =>
      !issue.conversationAgentId
      && issue.originKind === "chat_channel"
      && (issue.status === "in_progress" || issue.status === "blocked")
      && chatRefusedAtDispatch(latestByIssue.get(issue.id) ?? null, issue, at));
    const continuableRefusedChatIds = await listContinuableRefusedChatIssueIds(
      database,
      companyId,
      refusedChatCandidates.map(issue => ({ issueId: issue.id, assigneeAgentId: issue.assigneeAgentId })),
    );

    for (const issue of issueRows) {
      const agent = issue.assigneeAgentId ? agentsById.get(issue.assigneeAgentId) ?? null : null;
      const ownedRuns = ownedRunsByIssue.get(issue.id)!;
      const latest = latestByIssue.get(issue.id) ?? null;
      const latestFinishedAt = latest?.finishedAt ? new Date(latest.finishedAt) : null;
      const leaseUntil = latest?.controllerLeaseExpiresAt ? new Date(latest.controllerLeaseExpiresAt) : null;
      const goal = goals.find(row => row.taskKey === issue.id && row.agentId === issue.assigneeAgentId);
      const action = actionMap.get(issue.id) ?? null;
      const interruption = interruptions.get(issue.id) ?? null;
      const executionState = json(issue.executionState);
      const blockedEntry = blockActivityByIssue.get(issue.id);
      const pauseHold = pauseHeldIds.has(issue.id);
      result.set(issue.id, {
        issue: {
          status: issue.status, assigneeAgentId: issue.assigneeAgentId, assigneeUserId: issue.assigneeUserId,
          hidden: Boolean(issue.hiddenAt), blockedTransitionAt: issue.blockedTransitionAt, updatedAt: issue.updatedAt,
          createdAt: issue.createdAt,
          unblockOwner: (issue.unblockDescriptor?.owner ?? null) as AssignedWorkFacts["issue"]["unblockOwner"],
          monitorNextCheckAt: issue.monitorNextCheckAt,
          isConversation: Boolean(issue.conversationAgentId)
            || (issue.originKind === "chat_channel"
              && !(issue.status === "blocked" && chatFailedBeforeProviderWork(latest, issue, at))
              && !continuableRefusedChatIds.has(issue.id)),
          awaitingFirstMessage: onboardingIds.has(issue.id),
        },
        activeRuns: ownedRuns,
        latestRun: latest ? {
          id: latest.id, agentId: latest.agentId, status: latest.status, runtimeMode: latest.runtimeMode, errorCode: latest.errorCode, finishedAt: latestFinishedAt,
          settlingUntil: latest.runtimeMode === "legacy" && latest.controllerBootId && leaseUntil
            && !NON_TERMINAL_RUN_STATUSES.includes(latest.status) ? leaseUntil : null,
          operatorStopped: latest.agentId === issue.assigneeAgentId && (
            [CHAT_CONTROL_RECOVERY_STOP_CODE, CHAT_CONTROL_RECOVERY_UNRESOLVED_CODE, "operator_interrupted"].includes(latest.errorCode ?? "")
            || (latest.status === "cancelled" && ["user", "board"].includes(String(json(latest.resultJson).cancelledByActorType)))),
        } : null,
        pendingWakes: (wakeCounts.get(issue.id) ?? 0) + (chatWakeIds.has(issue.id) ? 1 : 0),
        nativeRecoveryPending: nativeIds.has(issue.id),
        // Only a goal that is running and still wanted running starts turns by
        // itself; a paused, blocked or stopped goal waits for its person.
        sessionGoal: goal ? (goal.goalStatus === "active" && goal.goalDesiredState !== "paused" ? "active" : "paused") : null,
        interruption: interruption ? { responsibility: interruption.responsibility, state: interruption.state,
          userAction: interruption.userAction, nextRetryAt: interruption.nextRetryAt, canRetry: interruption.canRetry } : null,
        pendingInteractions: interactionCounts.get(issue.id) ?? 0,
        pendingApprovals: approvalCounts.get(issue.id) ?? 0,
        openBlockers: blockerCounts.get(issue.id) ?? 0,
        lastBlockerResolvedAt: resolvedBlockerAt.get(issue.id) ?? null,
        openChildren: childCounts.get(issue.id) ?? 0,
        reviewPending: executionState.status === "pending" || Boolean(executionState.reviewRequest),
        activeRecoveryAction: action ? { id: action.id, cause: action.cause, ownerType: action.ownerType,
          resumeAt: PROVIDER_LIMIT_CAUSES.includes(action.cause) && interruption?.nextRetryAt ? new Date(interruption.nextRetryAt) : null,
          continuedBySweep: !writerRefusedIssueIds.has(issue.id) && strandedHoldContinuesAutomatically(action,
            strandedRuns.get(String(action.evidence?.latestRunId ?? "")) ?? null, issue.assigneeAgentId, at) } : null,
        agent: agent ? { status: agent.status, invokable: agent.invokable, updatedAt: agent.updatedAt, configDigest: agentConfigDigest(agent) } : null,
        companyPaused: company?.status === "paused",
        pauseHold,
        budgetStop: companyBudget || agent?.pauseReason === "budget" || agent?.pauseReason === "budget_exceeded",
        blockedBy: issue.status !== "blocked" ? null : attributeBlock(blockedEntry, issue.assigneeAgentId),
        savedWorkRecovery: savedWorkByIssue.get(issue.id) ?? null,
        workspaceWriterRefused: writerRefusedIssueIds.has(issue.id),
      });
    }
    return result;
  }

  const issueColumns = {
    id: issues.id, companyId: issues.companyId, status: issues.status, assigneeAgentId: issues.assigneeAgentId,
    assigneeUserId: issues.assigneeUserId, hiddenAt: issues.hiddenAt, blockedTransitionAt: issues.blockedTransitionAt,
    updatedAt: issues.updatedAt, unblockDescriptor: issues.unblockDescriptor, monitorNextCheckAt: issues.monitorNextCheckAt,
    conversationAgentId: issues.conversationAgentId, originKind: issues.originKind, projectId: issues.projectId,
    statusVersion: issues.statusVersion, executionState: issues.executionState, identifier: issues.identifier,
    createdAt: issues.createdAt, blockedOwnerNotifiedAt: issues.blockedOwnerNotifiedAt,
  };

  async function loadIssues(companyId: string, issueId?: string, limit = ASSIGNED_WORK_REPORT_LIMIT,
    readCondition?: SQL): Promise<IssueRow[]> {
    return db.select(issueColumns).from(issues).where(and(
      eq(issues.companyId, companyId),
      readCondition,
      issueId ? eq(issues.id, issueId) : undefined,
      inArray(issues.status, [...OPEN_STATUSES]),
      sql`${issues.assigneeAgentId} is not null`,
      isNull(issues.assigneeUserId),
      isNull(issues.hiddenAt),
    )).orderBy(desc(issues.updatedAt)).limit(limit);
  }

  /** A chat task whose latest run, its assignee's, failed in setup before any
   * provider work: the agent never received the message, so the task waits on
   * the system, not on the person's next message. SQL twin of
   * `chatFailedBeforeProviderWork`; the chat-review test covers both. */
  function latestRunFailedBeforeProviderWork(at: Date) {
    return sql`coalesce((select lr.status = 'failed' and lr.agent_id = ${issues.assigneeAgentId}
        and lr.finished_at > ${new Date(at.getTime() - STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS).toISOString()}::timestamptz
        and ${setupFailureBeforeProviderWorkSql("lr")}
      from heartbeat_runs lr where lr.company_id = ${issues.companyId} and (lr.context_snapshot->>'issueId') = ${issues.id}::text
      order by lr.created_at desc, lr.id desc limit 1), false)`;
  }

  function latestRunRefusedAtDispatch(at: Date) {
    return sql`coalesce((select lr.status = 'cancelled' and lr.started_at is null and lr.agent_id = ${issues.assigneeAgentId}
        and lr.error_code = 'execution_reconciliation_required'
        and lr.finished_at > ${new Date(at.getTime() - STRANDED_CONTINUATION_MAX_AGE_MS).toISOString()}::timestamptz
      from heartbeat_runs lr where lr.company_id = ${issues.companyId} and (lr.context_snapshot->>'issueId') = ${issues.id}::text
      order by lr.created_at desc, lr.id desc limit 1), false)`;
  }

  /**
   * The cheap, indexed pre-filter the sweep reconstructs from: open assigned
   * tasks with no run that is plainly live, no pending wake and no pending
   * question. Everything it lets through is judged by the full predicate.
   * Chat conversations (except a blocked chat task whose run failed before
   * provider work) and blocks older than the stale window are left out:
   * the first wait on a person's message, the second is only reported.
   */
  async function listSuspects(scope: { companyId?: string; issueId?: string; issueIds?: string[]; createdAfter?: Date | null;
    changed?: SQL },
    cursor: string | null, limit: number) {
    const at = now();
    const liveRun = sql`exists (select 1 from heartbeat_runs r where r.company_id = ${issues.companyId}
        and (r.context_snapshot->>'issueId') = ${issues.id}::text
        and r.status in ('queued', 'running', 'scheduled_retry')
        and not (r.status = 'running' and r.runtime_mode = 'legacy' and r.controller_lease_expires_at is not null
          and r.controller_lease_expires_at < ${at.toISOString()}::timestamptz))`;
    const liveUnstalledRun = sql`exists (select 1 from heartbeat_runs r where r.company_id = ${issues.companyId}
        and (r.context_snapshot->>'issueId') = ${issues.id}::text
        and r.status in ('queued', 'running', 'scheduled_retry')
        and not (r.status = 'running' and r.runtime_mode = 'legacy' and r.controller_lease_expires_at is not null
          and r.controller_lease_expires_at < ${at.toISOString()}::timestamptz)
        and not ${queuedRunStalledSql(aliasedRun("r"), at)})`;
    return db.select({ id: issues.id, companyId: issues.companyId, updatedAt: issues.updatedAt }).from(issues).where(and(
      scope.companyId ? eq(issues.companyId, scope.companyId) : undefined,
      scope.issueId ? eq(issues.id, scope.issueId) : undefined,
      scope.issueIds ? inArray(issues.id, scope.issueIds) : undefined,
      cursor ? sql`${issues.id} > ${cursor}` : undefined,
      scope.createdAfter ? gte(issues.createdAt, scope.createdAfter) : undefined,
      scope.changed,
      inArray(issues.status, [...OPEN_STATUSES]),
      sql`${issues.assigneeAgentId} is not null`,
      isNull(issues.assigneeUserId),
      isNull(issues.hiddenAt),
      isNull(issues.conversationAgentId),
      sql`(coalesce(${issues.originKind}, '') <> 'chat_channel'
        or (${issues.status} = 'blocked' and ${latestRunFailedBeforeProviderWork(at)})
        or (${issues.status} in ('in_progress', 'blocked') and ${latestRunRefusedAtDispatch(at)}))`,
      sql`(${issues.status} <> 'blocked' or coalesce(${issues.blockedTransitionAt}, ${issues.updatedAt}) > ${new Date(at.getTime() - STALE_BLOCK_MS).toISOString()}::timestamptz)`,
      sql`(${issues.monitorNextCheckAt} is null or ${issues.monitorNextCheckAt} <= ${at.toISOString()}::timestamptz)`,
      or(sql`exists (select 1 from heartbeat_runs head
        where head.company_id = ${issues.companyId} and head.agent_id = ${issues.assigneeAgentId}
          and head.context_snapshot->>'issueId' = ${issues.id}::text
          and ${oldestQueuedRunSql(aliasedRun("head"))}
          and not exists (select 1 from agent_wakeup_requests notice where notice.company_id = head.company_id
            and notice.idempotency_key = ${QUEUED_RUN_NOTICE_KEY_PREFIX} || head.id::text
            and notice.status in ('queued', 'claimed', 'coalesced', 'completed', 'deferred_issue_execution')))`,
        and(sql`(${issues.status} = 'blocked' or not ${liveUnstalledRun})`,
      sql`((${issues.status} = 'blocked' and ${liveRun}) or not exists (select 1 from agent_wakeup_requests w where w.company_id = ${issues.companyId}
        and w.status in ('queued', 'deferred_issue_execution', 'claimed')
        and (w.payload->>'issueId') = ${issues.id}::text
        and (w.status = 'queued'
          or (w.status = 'deferred_issue_execution' and w.created_at > ${new Date(at.getTime() - DEFERRED_WAKE_PENDING_BOUND_MS).toISOString()}::timestamptz)
          or (w.status = 'claimed' and (w.run_id is not null
            or coalesce(w.claimed_at, w.created_at) > ${new Date(at.getTime() - DEFERRED_WAKE_PENDING_BOUND_MS).toISOString()}::timestamptz)))
        and not exists (select 1 from heartbeat_runs wake_run where wake_run.id = w.run_id
          and ${queuedRunStalledSql(aliasedRun("wake_run"), at)})))`)),
      sql`not exists (select 1 from ${issueThreadInteractions} where ${issueThreadInteractions.companyId} = ${issues.companyId}
        and ${issueThreadInteractions.issueId} = ${issues.id} and ${issueThreadInteractions.status} = 'pending'
        and ${activeIssueInteractionCondition()})`,
      // Plain waits on someone else, decided without the full read. The
      // predicate re-checks every task this lets through.
      sql`not exists (select 1 from issue_relations rel inner join issues blocker
        on blocker.id = rel.issue_id and blocker.company_id = rel.company_id
        where rel.company_id = ${issues.companyId} and rel.related_issue_id = ${issues.id}
          and rel.type = 'blocks' and blocker.status not in ('done', 'cancelled'))`,
      sql`not exists (select 1 from issue_approvals ia inner join approvals ap on ap.id = ia.approval_id
        where ia.company_id = ${issues.companyId} and ia.issue_id = ${issues.id} and ap.status = 'pending')`,
      // A credential or board-confirmation hold waits on a person; any active
      // hold on a blocked task is re-continued by the hold's owner.
      sql`not exists (select 1 from issue_recovery_actions ra where ra.company_id = ${issues.companyId}
        and ra.source_issue_id = ${issues.id} and ra.status in ('active', 'escalated')
        and (ra.cause in ('configuration_incomplete', 'dot_remote_workspace_access_unavailable', 'ownership_owner_unprovable') or ${issues.status} = 'blocked')
        -- except a saved-work recovery the queue still owes: the predicate
        -- counts it pending for its bound and starts it once it is overdue
        and not (${issues.status} = 'blocked' and ra.cause not in ('configuration_incomplete', 'dot_remote_workspace_access_unavailable', 'ownership_owner_unprovable')
          and coalesce(ra.evidence#>>'{systemRecovery,state}', '') in ('scheduled', 'running', 'awaiting_evidence'))
        -- except a recent board escalation, which the predicate judges by its failed run's cause
        and not (ra.kind = ${STRANDED_KIND} and ra.owner_type = 'board' and exists (select 1 from heartbeat_runs sr
          where sr.company_id = ra.company_id and sr.id::text = ra.evidence->>'latestRunId'
            and (sr.finished_at > ${new Date(at.getTime() - STRANDED_CONTINUATION_MAX_AGE_MS).toISOString()}::timestamptz
              or (sr.finished_at > ${new Date(at.getTime() - STRANDED_PRE_PROVIDER_SETUP_MAX_AGE_MS).toISOString()}::timestamptz
                and ${setupFailureBeforeProviderWorkSql("sr")}))))
        and not (${issues.status} = 'blocked' and ra.cause not in ('configuration_incomplete', 'dot_remote_workspace_access_unavailable', 'ownership_owner_unprovable')
          and ${latestRunRefusedAtDispatch(at)}))`,
      // An assignee that cannot take work (paused, being set up, held) is
      // its own wait; the predicate names it when anything else asks.
      sql`exists (select 1 from agents a where a.id = ${issues.assigneeAgentId} and a.company_id = ${issues.companyId}
        and a.status not in ('paused', 'terminated', 'pending_approval')
        and a.lifecycle_state not in ('preparing', 'verifying', 'resuming')
        and jsonb_array_length(a.lifecycle_holds) = 0)`,
      sql`(${issues.status} <> 'blocked' or ${issues.unblockDescriptor} is null
        or (${issues.unblockDescriptor}->'owner'->>'agentId') = ${issues.assigneeAgentId}::text)`,
    )).orderBy(issues.id).limit(limit);
  }

  /** Preload issues and facts for a batch of suspects in one `loadFacts` pass,
   * so `registerAssignedWork` evaluates a 25-issue batch with 1 fan-out instead
   * of 25. Repairs still re-lock and re-read facts inside `claimContinuation`. */
  async function prefetchBatch(companyId: string, issueIds: readonly string[]): Promise<Map<string, PrefetchedAssignedWork>> {
    const uniqueIds = [...new Set(issueIds)];
    const prefetched = new Map<string, PrefetchedAssignedWork>();
    if (uniqueIds.length === 0) return prefetched;
    const batchIssues = await loadIssues(companyId, undefined, uniqueIds.length, inArray(issues.id, uniqueIds));
    if (batchIssues.length === 0) return prefetched;
    const factsMap = await loadFacts(companyId, batchIssues);
    for (const issue of batchIssues) {
      const facts = factsMap.get(issue.id);
      if (facts) prefetched.set(issue.id, { issue, facts });
    }
    return prefetched;
  }

  /** Evaluate one task, and repair it when it violates the invariant. */
  async function checkIssue(scope: { companyId: string; issueId: string;
    preloaded?: PrefetchedAssignedWork | null;
    onDeferredDeadline?: (at: number, detail?: { unchanged: boolean }) => void }): Promise<AssignedWorkCheck | null> {
    let issue: IssueRow | undefined;
    let facts: AssignedWorkFacts;
    if (scope.preloaded !== undefined) {
      if (!scope.preloaded) return null;
      issue = scope.preloaded.issue;
      facts = scope.preloaded.facts;
    } else {
      const [loaded] = await loadIssues(scope.companyId, scope.issueId, 1);
      if (!loaded) return null;
      issue = loaded;
      facts = (await loadFacts(scope.companyId, [loaded])).get(loaded.id)!;
    }
    const at = now();
    const verdict = evaluateAssignedWork(facts, at);
    const check = await act(issue, facts, verdict, at);
    const oldest = facts.activeRuns.find(run => run.oldestQueuedSince);
    if (oldest?.oldestQueuedSince && !waitingReason(facts, at) && !isReattachPhaseActive()
        && check.outcome !== "replaced_stalled_run") {
      const dueAt = oldest.oldestQueuedSince.getTime() + QUEUED_RUN_AGING_MS;
      const next = dueAt > at.getTime() ? dueAt
        : await notifyManagerOfAgedQueue(issue, oldest.id)
          ? null : at.getTime() + QUEUED_RUN_NOTICE_RECHECK_MS;
      if (next !== null && (!check.retryAt || next < check.retryAt.getTime())) check.retryAt = new Date(next);
    }
    if (check.retryAt) scope.onDeferredDeadline?.(check.retryAt.getTime(), {
      unchanged: check.outcome === "waiting_unchanged" || check.outcome === "enqueue_refused",
    });
    passLog.record(check);
    return check;
  }

  async function notifyManagerOfAgedQueue(issue: IssueRow, runId: string) {
    const key = QUEUED_RUN_NOTICE_KEY_PREFIX + runId;
    const [existing] = await db.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, issue.companyId), eq(agentWakeupRequests.idempotencyKey, key),
      inArray(agentWakeupRequests.status, ["queued", "claimed", "coalesced", "completed", "deferred_issue_execution"]),
    )).limit(1);
    if (existing) return true;
    const [run] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, issue.companyId), eq(heartbeatRuns.id, runId),
      eq(heartbeatRuns.agentId, issue.assigneeAgentId!), oldestQueuedRunSql(aliasedRun("heartbeat_runs")),
    )).limit(1);
    if (!run) return true;
    const [assignee] = await db.select({ managerId: agents.reportsTo }).from(agents)
      .where(and(eq(agents.companyId, issue.companyId), eq(agents.id, issue.assigneeAgentId!)));
    const [project] = issue.projectId ? await db.select({ leadId: projects.leadAgentId }).from(projects)
      .where(and(eq(projects.companyId, issue.companyId), eq(projects.id, issue.projectId))) : [];
    const targetId = project?.leadId ?? assignee?.managerId;
    const targets = await db.select().from(agents).where(and(eq(agents.companyId, issue.companyId),
      targetId ? eq(agents.id, targetId) : and(eq(agents.role, "ceo"), isNull(agents.reportsTo)),
    )).limit(2);
    if (targets.length !== 1) return false;
    const [manager] = targets;
    let conversation: { id: string; userId: string | null } | null = null;
    if (!supportsUnscopedHeartbeat(manager)) {
      const conversations = await db.select({ id: issues.id, userId: issues.conversationUserId }).from(issues).where(and(
        eq(issues.companyId, issue.companyId), eq(issues.conversationAgentId, manager.id),
        eq(issues.assigneeAgentId, manager.id), inArray(issues.status, ["todo", "in_progress"]), isNull(issues.hiddenAt),
      )).limit(2);
      if (conversations.length !== 1 || !conversations[0]!.userId) return false;
      conversation = conversations[0]!;
    }
    const responsibleUserId = conversation?.userId ?? await resolveCompanyDefaultResponsibleUserId(db, issue.companyId);
    if (!responsibleUserId || !await canReadQueuedRunNotice(db, issue, manager.id, responsibleUserId)) return false;
    const taskScope = conversation ? { issueId: conversation.id } : {};
    const queuedRunNotice = { issueId: issue.id, runId };
    try {
      const wake = await deps.enqueueWakeup(manager.id, {
        source: "automation", triggerDetail: "system", reason: QUEUED_RUN_NOTICE_REASON,
        idempotencyKey: key, allowRunCoalescing: false,
        payload: { ...taskScope, queuedRunNotice },
        contextSnapshot: { ...taskScope, responsibleUserId, wakeReason: QUEUED_RUN_NOTICE_REASON, queuedRunNotice },
        requestedByActorType: "system", requestedByActorId: null,
      });
      return Boolean(wake);
    } catch (err) {
      if (isUniqueViolation(err, "agent_wakeup_requests_issue_blocker_stalled_uq")) return true;
      logger.warn({ err, companyId: issue.companyId, issueId: issue.id, runId }, "could not deliver overdue queue notice");
      return false;
    }
  }

  const personInputWaits = async (issue: IssueRow) => Boolean(issue.assigneeAgentId)
    && personInputAwaitsContinuation(db, { companyId: issue.companyId, issueId: issue.id, agentId: issue.assigneeAgentId! });

  async function act(issue: IssueRow, facts: AssignedWorkFacts, verdict: AssignedWorkVerdict, at: Date): Promise<AssignedWorkCheck> {
    // A queued saved-work recovery is pending only for its bound: look again
    // when the bound ends, so an overdue recovery is started even if nothing
    // else wakes this task.
    if (verdict.kind === "ok" && verdict.clause === "pending_intent" && verdict.intent === "saved_work_recovery" && facts.savedWorkRecovery)
      return { verdict, outcome: "ok", retryAt: new Date(savedWorkRecoveryDueSince(facts.savedWorkRecovery) + SAVED_WORK_RECOVERY_START_BOUND_MS + 1_000) };
    if (verdict.kind === "not_applicable" || verdict.kind === "ok") return { verdict, outcome: "ok", retryAt: null };
    if (verdict.kind === "settling") return { verdict, outcome: "settling", retryAt: verdict.recheckAt };
    if (verdict.stale) return { verdict, outcome: "stale_reported", retryAt: null };
    if (verdict.reason === "saved_work_recovery_overdue") return startSavedWorkRecovery(issue, facts, verdict, at);
    if (isReattachPhaseActive()) return { verdict, outcome: "deferred_reattach_phase", retryAt: reattachPhaseRecheckAt(at.getTime()) };
    if (verdict.reason === "blocked_with_live_run") {
      return { verdict, outcome: await liftBlockBehindLiveRun(issue, at) ? "repaired" : "changed", retryAt: null };
    }
    // A task blocked under an active recovery hold is re-continued by the
    // hold's owner (the fresh-continuation fallback, same per-task cap). The
    // sweep reports it and repairs only blocks that have no hold at all, so
    if (issue.status === "blocked" && facts.activeRecoveryAction && !facts.activeRecoveryAction.continuedBySweep) {
      const behindRefusedRun = facts.latestRun?.status === "cancelled" && facts.latestRun.errorCode === "execution_reconciliation_required";
      const pace = behindRefusedRun && !await personInputWaits(issue) ? pacing.reserve(at) : null;
      if (pace?.heldUntil) return { verdict, outcome: "deferred_rate_limit", retryAt: pace.heldUntil };
      let refused: Awaited<ReturnType<typeof continueFromSavedWork>> = null;
      try {
        if (behindRefusedRun) refused = await continueFromSavedWork(issue, facts, at);
      } finally {
        if (refused?.kind !== "continued") pace?.release();
      }
      if (refused?.kind === "continued" || refused?.kind === "already_continued") return { verdict, outcome: "repaired", retryAt: null };
      if (refused?.kind === "backoff" || refused?.kind === "exact_recovery_pending")
        return { verdict, outcome: refused.kind === "backoff" ? "deferred_cap" : "waiting_on_recovery", retryAt: refused.retryAt };
      return { verdict, outcome: "left_to_hold_owner", retryAt: null };
    }
    // A stalled native run is ended by native recovery, not here: the sweep
    // builds no second ender. It stays a counted violation in the report.
    if (leftToWorkspaceWriterHold(issue.status, facts, verdict)) return { verdict, outcome: "left_to_hold_owner", retryAt: null };
    if (leftToSucceededContinuationOwner(issue.status, facts, verdict)) {
      return { verdict, outcome: "left_to_hold_owner", retryAt: null };
    }
    if (verdict.reason === "native_run_stalled") return { verdict, outcome: "left_to_native_recovery", retryAt: null };
    if (verdict.reason === "run_owner_gone") {
      // Hand the run to heartbeat's lost-process settle path; its own failure
      // policy schedules the continuation. Re-check after the grace.
      await deps.settleLostRunProcess?.({ companyId: issue.companyId, runId: verdict.runId! });
      return { verdict, outcome: "settled_lost_run", retryAt: new Date(at.getTime() + 90_000) };
    }
    if (verdict.reason === "queued_run_stalled") {
      const stall = facts.activeRuns.find(run => run.id === verdict.runId)?.queuedStall ?? null;
      if (!stall || stall.personWork || stall.replacement || !deps.cancelStalledQueuedRun) {
        reportStalledRun(issue, verdict.runId!, stall, at);
        return { verdict, outcome: stall?.personWork ? "left_person_work" : "left_stalled_replacement",
          retryAt: new Date(at.getTime() + CONTINUATION_CAP_WINDOW_MS) };
      }
    }
    const key = stateKey(facts, verdict);
    const refusals = await refusalsInState(issue, key, at);
    if (refusals.count && refusals.lastAt !== null) {
      const waitUntil = refusals.lastAt + Math.min(UNCHANGED_REFUSAL_MAX_WAIT_MS, CONTINUATION_BASE_BACKOFF_MS * 2 ** (refusals.count - 1));
      if (waitUntil > at.getTime()) return { verdict, outcome: "waiting_unchanged", retryAt: new Date(waitUntil) };
    }
    const refusal = { stateKey: key, refusedAt: at.toISOString(),
      ...(refusals.count ? { message: CONTINUATION_REFUSED_AGAIN_MESSAGE } : {}) };
    // A small process-wide budget keeps a post-deploy backlog from starting
    // hundreds of runs at once. Deferred tasks come back on their deadline.
    const pace = await personInputWaits(issue) ? null : pacing.reserve(at);
    if (pace?.heldUntil) return { verdict, outcome: "deferred_rate_limit", retryAt: pace.heldUntil };
    let claimed: Awaited<ReturnType<typeof claimContinuation>> | null = null;
    try {
      const heldUntil = facts.latestRun
        ? await automaticRunCreationHeldUntil(db, issue.companyId, { issueId: issue.id, sourceRunId: facts.latestRun.id }) : null;
      if (heldUntil) return { verdict, outcome: "deferred_rate_limit", retryAt: heldUntil };
      claimed = await claimContinuation(issue, at);
    } finally {
      if (claimed?.kind !== "claimed") pace?.release();
    }
    if (claimed.kind !== "claimed") return { verdict, outcome: claimed.kind === "capped" ? "deferred_cap" : claimed.kind === "changed" ? "changed" : "deferred_rate_limit",
      retryAt: claimed.kind === "changed" ? null : claimed.retryAt };
    if (claimed.reason === "queued_run_stalled") return replaceStalledRun(issue, claimed, claimed.verdict.runId!, refusal, refusals.count, at);
    // A block that interrupted a review goes back to review; the review's own
    // recovery wakes its participant. No agent work starts from here.
    if (claimed.restoredTo === "in_review") {
      await settleContinuationActivity(claimed, claimed.reason, "restored_to_review");
      return { verdict: claimed.verdict, outcome: "repaired", retryAt: null };
    }
    const fresh = await continueFromSavedWork(issue, facts, at, claimed);
    if (fresh?.kind === "continued") {
      await settleContinuationActivity(claimed, claimed.reason, "queued", { continuedFromSavedWork: "true" });
      return { verdict: claimed.verdict, outcome: "repaired", retryAt: claimed.nextCheckAt };
    }
    if (fresh?.kind === "backoff" || fresh?.kind === "exact_recovery_pending") {
      if (claimed.restoredTo && fresh.kind === "exact_recovery_pending") await revertRestoredBlock(issue, claimed);
      await settleContinuationActivity(claimed, claimed.reason, "not_started", { waitingUntil: fresh.retryAt.toISOString() });
      return { verdict: claimed.verdict, outcome: fresh.kind === "backoff" ? "deferred_cap" : "waiting_on_recovery", retryAt: fresh.retryAt };
    }
    if (fresh?.kind === "person_owned" && fresh.reason === FRESH_CONTINUATION_LIMIT_REACHED_REASON) {
      pace?.release();
      if (claimed.restoredTo) {
        await revertRestoredBlock(issue, claimed);
      }
      const settled = await db.transaction(async tx => {
        const [current] = await tx.select(issueColumns).from(issues)
          .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id))).for("update");
        if (
          !current
          || current.assigneeAgentId !== issue.assigneeAgentId
          || current.assigneeUserId
          || current.hiddenAt
          || (claimed.restoredTo
            ? current.status !== "blocked"
            : current.status !== issue.status || current.statusVersion !== issue.statusVersion)
        ) {
          return false;
        }
        const [newerOrLiveRun] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
          eq(heartbeatRuns.companyId, issue.companyId),
          or(
            eq(heartbeatRuns.nativeIssueId, issue.id),
            eq(heartbeatRuns.issueId, issue.id),
            sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`,
          ),
          facts.latestRun ? sql`${heartbeatRuns.id} <> ${facts.latestRun.id}` : undefined,
          or(
            inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
            facts.latestRun?.finishedAt
              ? sql`${heartbeatRuns.createdAt} > ${facts.latestRun.finishedAt.toISOString()}::timestamptz`
              : undefined,
          ),
        )).limit(1);
        if (newerOrLiveRun) return false;
        if (!claimed.restoredTo) {
          await tx.update(issues).set({
            status: "blocked",
            executionRunId: null,
            checkoutRunId: null,
            blockedTransitionAt: at,
            updatedAt: at,
          }).where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)));
        }
        const fingerprint = `fresh-continuation-limit:${issue.id}:${facts.latestRun?.id ?? "none"}`;
        const [existingLimitHold] = await tx.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions).where(and(
          eq(issueRecoveryActions.companyId, issue.companyId),
          eq(issueRecoveryActions.sourceIssueId, issue.id),
          eq(issueRecoveryActions.cause, FRESH_CONTINUATION_LIMIT_REACHED_REASON),
          inArray(issueRecoveryActions.status, ["active", "escalated"]),
        )).limit(1);
        if (!existingLimitHold) {
          await tx.insert(issueRecoveryActions).values({
            companyId: issue.companyId,
            sourceIssueId: issue.id,
            kind: "stranded_assigned_issue",
            status: "active",
            ownerType: "board",
            returnOwnerAgentId: issue.assigneeAgentId,
            cause: FRESH_CONTINUATION_LIMIT_REACHED_REASON,
            fingerprint,
            nextAction: "Automatic recovery stopped after repeated failures without progress. Review the failure and retry when ready.",
            attemptCount: 1,
            evidence: {
              runId: facts.latestRun?.id ?? null,
              [FRESH_CONTINUATION_CHECK_KEY]: {
                kind: "person_owned",
                reason: FRESH_CONTINUATION_LIMIT_REACHED_REASON,
                checks: 1,
                checkedAt: at.getTime(),
                nextCheckAt: null,
              },
            },
          });
        }
        return true;
      });
      if (!settled) {
        await settleContinuationActivity(claimed, claimed.reason, "not_started", { waitingFor: "task_changed" });
        return { verdict: claimed.verdict, outcome: "changed", retryAt: null };
      }
      await settleContinuationActivity(claimed, claimed.reason, "not_started", { waitingFor: fresh.reason });
      return { verdict: claimed.verdict, outcome: "left_to_hold_owner", retryAt: null };
    }
    if (fresh?.kind === "person_owned" && issue.originKind === "chat_channel" && fresh.reason !== "operator_decision_recorded") {
      pace?.release();
      if (claimed.restoredTo) await revertRestoredBlock(issue, claimed);
      await settleContinuationActivity(claimed, claimed.reason, "not_started", { waitingFor: fresh.reason, ...refusal });
      const nextRefusalRetryAt = at.getTime() + Math.min(UNCHANGED_REFUSAL_MAX_WAIT_MS, CONTINUATION_BASE_BACKOFF_MS * 2 ** refusals.count);
      return { verdict: claimed.verdict, outcome: "enqueue_refused",
        retryAt: new Date(Math.max(claimed.nextCheckAt.getTime(), nextRefusalRetryAt)) };
    }
    const slot = facts.latestRun
      ? await reserveAutomaticRunCreation(db, issue.companyId, { issueId: issue.id, sourceRunId: facts.latestRun.id }) : null;
    if (slot?.heldUntil) {
      if (claimed.restoredTo) await revertRestoredBlock(issue, claimed);
      await settleContinuationActivity(claimed, claimed.reason, "not_started",
        { waitingUntil: slot.heldUntil.toISOString(), [PAUSED_FOR_AUTOMATIC_WORK]: "true" });
      return { verdict: claimed.verdict, outcome: "deferred_rate_limit", retryAt: slot.heldUntil };
    }
    const release = async () => { if (slot && !slot.heldUntil) await slot.release(); };
    const continuedBefore = await wakeBecameFreshContinuation(db, issue.companyId, issue.id);
    const run = await deps.enqueueWakeup(issue.assigneeAgentId!, {
      source: facts.latestRun ? "automation" : "assignment", triggerDetail: "system",
      reason: facts.latestRun ? "issue_continuation_needed" : "issue_assigned",
      payload: { issueId: issue.id, mutation: "assigned_work_invariant" },
      requestedByActorType: "system", requestedByActorId: null,
      contextSnapshot: { issueId: issue.id, taskId: issue.id, wakeReason: facts.latestRun ? "issue_continuation_needed" : "issue_assigned",
        source: ASSIGNED_WORK_CONTINUATION_SOURCE, assignedWorkViolation: claimed.reason,
        ...(facts.latestRun ? { previousRunId: facts.latestRun.id } : {}) },
    }).catch(error => {
      logger.warn({ err: error, companyId: issue.companyId, issueId: issue.id }, "assigned-work continuation was not admitted");
      return null;
    });
    // Admission may coalesce this wake into a new fresh continuation from saved work (not a refusal). An older
    // stuck one, or a refused wake, stays a violation spaced by the claim; a block lifted for it is put back.
    const continued = !run && !continuedBefore && await wakeBecameFreshContinuation(db, issue.companyId, issue.id);
    if (!run) await release();
    if (!run && !continued && claimed.restoredTo) await revertRestoredBlock(issue, claimed);
    await settleContinuationActivity(claimed, claimed.reason, run || continued ? "queued" : "not_started", continued
      ? { continuedFromSavedWork: "true" }
      : { ...(fresh?.kind === "person_owned" ? { waitingFor: fresh.reason } : {}), ...(run ? {} : refusal) });
    const nextRefusalRetryAt = at.getTime() + Math.min(UNCHANGED_REFUSAL_MAX_WAIT_MS, CONTINUATION_BASE_BACKOFF_MS * 2 ** refusals.count);
    const retryAt = run || continued ? claimed.nextCheckAt
      : new Date(Math.max(claimed.nextCheckAt.getTime(), nextRefusalRetryAt));
    return { verdict: claimed.verdict, outcome: run || continued ? "repaired" : "enqueue_refused", retryAt };
  }

  function stateKey(facts: AssignedWorkFacts, verdict: Extract<AssignedWorkVerdict, { kind: "violation" }>) {
    const { updatedAt: _updatedAt, blockedTransitionAt: _blockedTransitionAt, ...issue } = facts.issue;
    const blockedAt = facts.issue.status === "blocked" ? (facts.issue.blockedTransitionAt ?? facts.issue.updatedAt).toISOString() : null;
    const agent = facts.agent ? {
      invokable: facts.agent.invokable,
      status: facts.agent.status === "idle" || facts.agent.status === "running" ? "active" : facts.agent.status,
      configDigest: facts.agent.configDigest ?? null,
    } : null;
    return createHash("sha256").update(JSON.stringify({ reason: verdict.reason, ...facts, issue: { ...issue, blockedAt }, agent })).digest("hex").slice(0, 32);
  }

  async function refusalsInState(issue: IssueRow, key: string, at: Date) {
    const rows = await db.select({ details: activityLog.details }).from(activityLog).where(and(
      eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
      gte(activityLog.createdAt, new Date(at.getTime() - UNCHANGED_REFUSAL_CHAIN * UNCHANGED_REFUSAL_MAX_WAIT_MS)),
      eq(activityLog.action, ASSIGNED_WORK_CONTINUED_ACTION))).orderBy(desc(activityLog.createdAt)).limit(UNCHANGED_REFUSAL_CHAIN);
    let count = 0, lastAt: number | null = null;
    for (const row of rows) {
      const details = json(row.details);
      if (details.outcome !== "not_started" || details.stateKey !== key) break;
      count += 1;
      const refusedAt = Date.parse(String(details.refusedAt));
      if (lastAt === null && Number.isFinite(refusedAt)) lastAt = refusedAt;
    }
    return { count, lastAt };
  }

  function reportStalledRun(issue: IssueRow, runId: string, stall: NonNullable<AssignedWorkFacts["activeRuns"][number]["queuedStall"]> | null, at: Date) {
    if (reportedStalledRuns.has(runId)) return;
    if (reportedStalledRuns.size >= 1_000) reportedStalledRuns.clear();
    reportedStalledRuns.add(runId);
    logger.warn({ event: "assigned_work_invariant.queued_run_stalled", companyId: issue.companyId, issueId: issue.id, runId,
      agentId: issue.assigneeAgentId, queuedForMs: stall ? at.getTime() - stall.queuedSince.getTime() : null,
      personWork: stall?.personWork ?? null, replacement: stall?.replacement ?? null },
    "queued run its agent keeps passing over was left in place");
  }

  async function replaceStalledRun(issue: IssueRow, claimed: Claimed, runId: string, refusal: Record<string, string>,
    priorRefusalCount: number, at: Date): Promise<AssignedWorkCheck> {
    const slot = await reserveAutomaticRunCreation(db, issue.companyId, { issueId: issue.id, sourceRunId: runId });
    if (slot.heldUntil) {
      await settleContinuationActivity(claimed, claimed.reason, "not_started",
        { waitingUntil: slot.heldUntil.toISOString(), [PAUSED_FOR_AUTOMATIC_WORK]: "true" });
      return { verdict: claimed.verdict, outcome: "deferred_rate_limit", retryAt: slot.heldUntil };
    }
    const cancelled = !claimed.stalledFence ? false : await deps.cancelStalledQueuedRun!({ companyId: issue.companyId, runId,
      ...claimed.stalledFence }).catch(error => {
      logger.warn({ err: error, companyId: issue.companyId, issueId: issue.id, runId }, "assigned-work sweep could not cancel a stalled queued run");
      return false;
    });
    if (!cancelled) {
      await slot.release();
      await db.delete(activityLog).where(eq(activityLog.id, claimed.activityId));
      return { verdict: claimed.verdict, outcome: "changed", retryAt: null };
    }
    const run = await deps.enqueueWakeup(issue.assigneeAgentId!, {
      source: "automation", triggerDetail: "system", reason: "issue_continuation_needed",
      payload: { issueId: issue.id, mutation: "assigned_work_invariant" },
      requestedByActorType: "system", requestedByActorId: null,
      contextSnapshot: { issueId: issue.id, taskId: issue.id, wakeReason: "issue_continuation_needed",
        source: ASSIGNED_WORK_CONTINUATION_SOURCE, assignedWorkViolation: claimed.reason, previousRunId: runId, replacesStalledRunId: runId },
    }).catch(error => {
      logger.warn({ err: error, companyId: issue.companyId, issueId: issue.id }, "assigned-work replacement for a stalled run was not admitted");
      return null;
    });
    if (!run) await slot.release();
    await settleContinuationActivity(claimed, claimed.reason, run ? "queued" : "not_started", run ? {} : refusal);
    const nextRefusalRetryAt = at.getTime() + Math.min(UNCHANGED_REFUSAL_MAX_WAIT_MS, CONTINUATION_BASE_BACKOFF_MS * 2 ** priorRefusalCount);
    const retryAt = run ? claimed.nextCheckAt : new Date(Math.max(claimed.nextCheckAt.getTime(), nextRefusalRetryAt));
    return { verdict: claimed.verdict, outcome: run ? "replaced_stalled_run" : "enqueue_refused", retryAt };
  }

  function continueFromSavedWork(issue: IssueRow, facts: AssignedWorkFacts, at: Date, claim?: { activityId: string; reason: ViolationReason }) {
    return continueSweepTaskFromSavedWork(db, { companyId: issue.companyId, issueId: issue.id, latestRun: facts.latestRun }, at, claim);
  }

  async function startSavedWorkRecovery(issue: IssueRow, facts: AssignedWorkFacts,
    verdict: Extract<AssignedWorkVerdict, { kind: "violation" }>, at: Date): Promise<AssignedWorkCheck> {
    const recovery = facts.savedWorkRecovery!;
    const recheckAt = new Date(at.getTime() + SAVED_WORK_RECOVERY_START_BOUND_MS);
    if (!deps.startSavedWorkRecovery) return { verdict, outcome: "saved_work_recovery_busy", retryAt: recheckAt };
    const started = await deps.startSavedWorkRecovery({ companyId: issue.companyId, issueId: issue.id,
      runId: recovery.runId, actionId: recovery.actionId }).catch(error => {
      logger.warn({ err: error, companyId: issue.companyId, issueId: issue.id, runId: recovery.runId },
        "assigned-work sweep could not start the overdue saved-work recovery");
      return "busy" as const;
    });
    logger.info({ event: "assigned_work_invariant.saved_work_recovery", companyId: issue.companyId, issueId: issue.id,
      runId: recovery.runId, recoveryActionId: recovery.actionId, result: started,
      waitedMs: at.getTime() - savedWorkRecoveryDueSince(recovery) }, "assigned-work sweep found an overdue saved-work recovery");
    // A busy limit or another server's attempt is looked at again soon; a
    // started attempt gets the whole bound to report progress.
    const retryAt = started === "started" || started === "in_flight" ? recheckAt : new Date(at.getTime() + 60_000);
    return { verdict, outcome: started === "started" ? "started_saved_work_recovery" : "saved_work_recovery_busy", retryAt };
  }

  type ResolvedHoldSnapshot = Pick<typeof issueRecoveryActions.$inferSelect,
    "id" | "status" | "outcome" | "resolvedAt" | "updatedAt" | "ownerType" | "ownerAgentId" | "ownerUserId"
    | "returnOwnerAgentId" | "resolutionNote" | "nextAction" | "wakePolicy" | "monitorPolicy">;

  type Claimed = { kind: "claimed"; nextCheckAt: Date; activityId: string; publications: ActivityPublication[];
    verdict: Extract<AssignedWorkVerdict, { kind: "violation" }>; reason: ViolationReason;
    restoredTo: "todo" | "in_progress" | "in_review" | null; restoredStatusVersion: number | null;
    blockedTransitionAt: Date | null; originalUpdatedAt: Date; unblockDescriptor: IssueRow["unblockDescriptor"];
    blockedOwnerNotifiedAt: Date | null; resolvedHold: ResolvedHoldSnapshot | null;
    stalledFence: { version: string; attachedWakes: number } | null };

  /**
   * The durable, serialized claim. Under the task's row lock it loads the
   * task's facts again and re-runs the same predicate, so a question, approval,
   * blocker, monitor, wake or run that appeared since the first read stops the
   * repair. It then applies the per-task cap and spacing, lifts a block that has
   * no hold, and records the activity entry. A second server sweeping at the
   * same time waits on the lock and then sees the claim, so one violation
   * produces one continuation.
   */
  async function claimContinuation(issue: IssueRow, at: Date):
    Promise<Claimed | { kind: "capped" | "spaced"; retryAt: Date } | { kind: "changed" }> {
    const publications: ActivityPublication[] = [];
    return db.transaction(async tx => {
      const [current] = await tx.select(issueColumns).from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id))).for("update");
      if (!current || current.status !== issue.status || current.statusVersion !== issue.statusVersion
        || current.assigneeAgentId !== issue.assigneeAgentId || current.assigneeUserId || current.hiddenAt) return { kind: "changed" as const };
      const fences = rowsOf<{ id: string; version: string; attachedWakes: number }>(await tx.execute(sql`
        select r.id, r.xmin::text as version, (select count(*)::int from agent_wakeup_requests w
          where w.company_id = r.company_id and (w.run_id = r.id or w.id = r.wakeup_request_id)) as "attachedWakes"
        from heartbeat_runs r where r.company_id = ${issue.companyId} and r.status = 'queued'
          and (r.context_snapshot->>'issueId') = ${issue.id}`));
      const fresh = (await loadFacts(issue.companyId, [current], { database: tx as unknown as Db, proveOwners: false })).get(current.id)!;
      const verdict = evaluateAssignedWork(fresh, at);
      let stalledFence: Claimed["stalledFence"] = null;
      if (verdict.kind !== "violation" || verdict.stale || verdict.reason === "run_owner_gone" || verdict.reason === "native_run_stalled"
        || (current.status === "blocked" && fresh.activeRecoveryAction && !fresh.activeRecoveryAction.continuedBySweep)
        || leftToWorkspaceWriterHold(current.status, fresh, verdict)
        || leftToSucceededContinuationOwner(current.status, fresh, verdict)) return { kind: "changed" as const };
      if (verdict.reason === "queued_run_stalled") {
        const stall = fresh.activeRuns.find(run => run.id === verdict.runId)?.queuedStall;
        const fence = fences.find(row => row.id === verdict.runId);
        if (!stall || stall.personWork || stall.replacement || !deps.cancelStalledQueuedRun || !fence) return { kind: "changed" as const };
        stalledFence = { version: fence.version, attachedWakes: Number(fence.attachedWakes) };
      }
      const attempts = await taskAutomaticAttempts(tx as unknown as Db, issue.companyId, issue.id, at);
      const recent = attempts.continuations;
      const allowance = continuationAllowance(attempts.started, at, attempts.all);
      if (!allowance.allowed) return { kind: allowance.capped ? "capped" as const : "spaced" as const, retryAt: allowance.retryAt };
      let restoredTo: Claimed["restoredTo"] = null;
      let restoredStatusVersion: number | null = null;
      let resolvedHold: ResolvedHoldSnapshot | null = null;
      if (current.status === "blocked") {
        // A recovery outcome with no hold left: nothing names a person's
        // move. Put the task back where the block found it.
        const [blocking] = await tx.select({ details: activityLog.details }).from(activityLog).where(and(
          eq(activityLog.companyId, issue.companyId), eq(activityLog.entityType, "issue"), eq(activityLog.entityId, issue.id),
          sql`(${activityLog.details}->>'status' = 'blocked' or ${activityLog.details}->>'toStatus' = 'blocked')`,
        )).orderBy(desc(activityLog.createdAt)).limit(1);
        restoredTo = recordedPreviousStatus(blocking?.details);
        const hold = fresh.activeRecoveryAction;
        if (hold?.continuedBySweep && hold.id) {
          const [holdSnapshot] = await tx.select({
            id: issueRecoveryActions.id, status: issueRecoveryActions.status, outcome: issueRecoveryActions.outcome,
            resolvedAt: issueRecoveryActions.resolvedAt, updatedAt: issueRecoveryActions.updatedAt,
            ownerType: issueRecoveryActions.ownerType, ownerAgentId: issueRecoveryActions.ownerAgentId,
            ownerUserId: issueRecoveryActions.ownerUserId, returnOwnerAgentId: issueRecoveryActions.returnOwnerAgentId,
            resolutionNote: issueRecoveryActions.resolutionNote, nextAction: issueRecoveryActions.nextAction,
            wakePolicy: issueRecoveryActions.wakePolicy, monitorPolicy: issueRecoveryActions.monitorPolicy,
          }).from(issueRecoveryActions).where(and(
            eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.id, hold.id),
            inArray(issueRecoveryActions.status, ["active", "escalated"]),
          )).for("update");
          if (holdSnapshot) {
            const updatedHold = await tx.update(issueRecoveryActions).set({ status: "resolved", outcome: "restored", resolvedAt: at, updatedAt: at,
              ownerType: "system", ownerAgentId: null, ownerUserId: null, returnOwnerAgentId: issue.assigneeAgentId,
              resolutionNote: STRANDED_TRANSIENT_CONTINUED_OUTCOME, nextAction: CONTINUATION_PENDING_MESSAGE, wakePolicy: null, monitorPolicy: null })
              .where(and(eq(issueRecoveryActions.companyId, issue.companyId), eq(issueRecoveryActions.id, hold.id),
                inArray(issueRecoveryActions.status, ["active", "escalated"])))
              .returning({ id: issueRecoveryActions.id });
            if (updatedHold.length > 0) resolvedHold = holdSnapshot;
          }
        }
        await issueService(tx as unknown as Db).update(issue.id, { status: restoredTo }, tx);
        const [restored] = await tx.select({ statusVersion: issues.statusVersion }).from(issues).where(eq(issues.id, issue.id));
        restoredStatusVersion = restored?.statusVersion ?? null;
      }
      const activity = await logActivity(tx as unknown as Db, {
        companyId: issue.companyId, actorType: "system", actorId: "system", agentId: issue.assigneeAgentId, runId: null,
        action: ASSIGNED_WORK_CONTINUED_ACTION, entityType: "issue", entityId: issue.id,
        details: { identifier: issue.identifier, message: CONTINUATION_PENDING_MESSAGE, outcome: "pending", violation: verdict.reason,
          ...(restoredTo ? { status: restoredTo, previousStatus: "blocked" } : {}),
          attempt: recent.length + 1 },
      }, publications);
      const next = continuationAllowance([at, ...attempts.started], at, [at, ...attempts.all]);
      return { kind: "claimed" as const, activityId: activity.id, publications, verdict, reason: verdict.reason, stalledFence,
        restoredTo, restoredStatusVersion, blockedTransitionAt: current.blockedTransitionAt, originalUpdatedAt: current.updatedAt,
        unblockDescriptor: current.unblockDescriptor, blockedOwnerNotifiedAt: current.blockedOwnerNotifiedAt, resolvedHold,
        nextCheckAt: next.allowed ? new Date(at.getTime() + 90_000) : next.retryAt };
    });
  }

  async function liftBlockBehindLiveRun(issue: IssueRow, at: Date): Promise<boolean> {
    const publications: ActivityPublication[] = [];
    const lifted = await db.transaction(async tx => {
      const [current] = await tx.select(issueColumns).from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id))).for("update");
      if (!current || current.status !== "blocked" || current.statusVersion !== issue.statusVersion) return false;
      const fresh = (await loadFacts(issue.companyId, [current], { database: tx as unknown as Db, proveOwners: false })).get(current.id)!;
      const verdict = evaluateAssignedWork(fresh, at);
      if (verdict.kind !== "violation" || verdict.reason !== "blocked_with_live_run") return false;
      const running = fresh.activeRuns.some(run => run.id === verdict.runId && run.status === "running");
      const status = running ? "in_progress" : "todo";
      await issueService(tx as unknown as Db).update(issue.id, { status }, tx);
      await logActivity(tx as unknown as Db, {
        companyId: issue.companyId, actorType: "system", actorId: "system", agentId: issue.assigneeAgentId, runId: null,
        action: "issue.updated", entityType: "issue", entityId: issue.id,
        details: { identifier: issue.identifier, status, previousStatus: "blocked", source: ASSIGNED_WORK_CONTINUATION_SOURCE,
          violation: verdict.reason, message: continuationActivityMessage(verdict.reason) },
      }, publications);
      return true;
    });
    if (lifted) for (const publication of publications) publishActivity(publication);
    return lifted;
  }

  /** Put back a block lifted for a continuation that admission refused, when
   * nothing changed the task since: same status version, nothing pending. */
  async function revertRestoredBlock(issue: IssueRow, claimed: Claimed) {
    await db.transaction(async tx => {
      const [current] = await tx.select(issueColumns).from(issues)
        .where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id))).for("update");
      if (!current || current.status !== claimed.restoredTo || current.statusVersion !== claimed.restoredStatusVersion) return;
      const [pendingWake] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, issue.companyId), inArray(agentWakeupRequests.status, PENDING_WAKE_STATUSES),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${issue.id}`)).limit(1);
      const [activeRun] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, issue.companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}`)).limit(1);
      if (pendingWake || activeRun) return;
      await issueService(tx as unknown as Db).update(issue.id, { status: "blocked" }, tx);
      // Keep the original block record: its time (pinning originalUpdatedAt when
      // blockedTransitionAt was null so the 7-day stale window never resets), its
      // updatedAt, its declared unblock action, that its owner was told, and any
      // continuedBySweep recovery hold resolved for the refused claim.
      await tx.update(issues).set({
        blockedTransitionAt: claimed.blockedTransitionAt ?? claimed.originalUpdatedAt,
        updatedAt: claimed.originalUpdatedAt,
        unblockDescriptor: claimed.unblockDescriptor,
        blockedOwnerNotifiedAt: claimed.blockedOwnerNotifiedAt,
      }).where(and(eq(issues.companyId, issue.companyId), eq(issues.id, issue.id)));
      if (claimed.resolvedHold) {
        const hold = claimed.resolvedHold;
        await tx.update(issueRecoveryActions).set({
          status: hold.status,
          outcome: hold.outcome,
          resolvedAt: hold.resolvedAt,
          updatedAt: hold.updatedAt,
          ownerType: hold.ownerType,
          ownerAgentId: hold.ownerAgentId,
          ownerUserId: hold.ownerUserId,
          returnOwnerAgentId: hold.returnOwnerAgentId,
          resolutionNote: hold.resolutionNote,
          nextAction: hold.nextAction,
          wakePolicy: hold.wakePolicy,
          monitorPolicy: hold.monitorPolicy,
        }).where(and(
          eq(issueRecoveryActions.companyId, issue.companyId),
          eq(issueRecoveryActions.id, hold.id),
          eq(issueRecoveryActions.status, "resolved"),
          eq(issueRecoveryActions.resolutionNote, STRANDED_TRANSIENT_CONTINUED_OUTCOME),
        ));
      }
    });
  }

  /** The claim's activity entry says what happened only once the wake was
   * admitted or refused; it is published then, never before. A refused
   * continuation stays a violation and is tried again under the same cap. */
  async function settleContinuationActivity(claimed: { activityId: string; publications: ActivityPublication[] },
    reason: ViolationReason, outcome: "queued" | "not_started" | "restored_to_review", extra: Record<string, string> = {}) {
    const update = outcome === "queued" ? { outcome, message: continuationActivityMessage(reason), ...extra }
      : outcome === "restored_to_review" ? { outcome, message: CONTINUATION_REVIEW_MESSAGE }
        : { outcome, message: CONTINUATION_REFUSED_MESSAGE, ...extra };
    await db.update(activityLog).set({ details: sql`coalesce(${activityLog.details}, '{}'::jsonb) || ${JSON.stringify(update)}::jsonb` })
      .where(eq(activityLog.id, claimed.activityId));
    for (const publication of claimed.publications) {
      const details = json(publication.payload.details);
      publishActivity({ ...publication, payload: { ...publication.payload, details: { ...details, ...update } } });
    }
  }

  /** Read-only: classify the open assigned tasks of a company that the caller
   * may read (`readCondition`, the caller's issue-privacy predicate). Private
   * tasks the caller cannot read are left out of every count and sample. The
   * sweep itself evaluates all tasks. */
  async function report(companyId: string, options: { readCondition?: SQL<boolean> } = {}) {
    const rows = await loadIssues(companyId, undefined, ASSIGNED_WORK_REPORT_LIMIT + 1, options.readCondition);
    const truncated = rows.length > ASSIGNED_WORK_REPORT_LIMIT;
    if (truncated) rows.length = ASSIGNED_WORK_REPORT_LIMIT;
    // When the read was capped, say how many open tasks exist, and that the
    // violation count is a lower bound: it covers only the newest tasks read.
    const [total] = truncated ? await db.select({ count: sql<number>`count(*)::int` }).from(issues).where(and(
      eq(issues.companyId, companyId), options.readCondition, inArray(issues.status, [...OPEN_STATUSES]),
      sql`${issues.assigneeAgentId} is not null`, isNull(issues.assigneeUserId), isNull(issues.hiddenAt))) : [{ count: rows.length }];
    const at = now();
    const summary = { checked: rows.length, openTasks: Number(total?.count ?? rows.length), truncated,
      violationCountIsLowerBound: truncated, ok: {} as Record<string, number>,
      violations: {} as Record<string, number>, violationCount: 0, heldByRecoveryOwner: 0, staleBlocked: 0, settling: 0,
      sample: [] as Array<{ identifier: string | null; status: string; reason: string }> };
    for (let index = 0; index < rows.length; index += 200) {
      const batch = rows.slice(index, index + 200);
      const facts = await loadFacts(companyId, batch);
      for (const issue of batch) {
        const verdict = evaluateAssignedWork(facts.get(issue.id)!, at);
        if (verdict.kind === "ok") {
          const key = verdict.clause === "live_run" ? "live_run" : verdict.clause === "pending_intent" ? `pending:${verdict.intent}` : `waiting:${verdict.reason}`;
          summary.ok[key] = (summary.ok[key] ?? 0) + 1;
        } else if (verdict.kind === "settling") summary.settling += 1;
        else if (verdict.kind === "violation") {
          if (verdict.stale) { summary.staleBlocked += 1; continue; }
          summary.violationCount += 1;
          const hold = facts.get(issue.id)!.activeRecoveryAction;
          if (issue.status === "blocked" && hold && !hold.continuedBySweep) summary.heldByRecoveryOwner += 1;
          summary.violations[verdict.reason] = (summary.violations[verdict.reason] ?? 0) + 1;
          if (summary.sample.length < 20) summary.sample.push({ identifier: issue.identifier, status: issue.status, reason: verdict.reason });
        }
      }
    }
    // Agents whose slots are held by native runs no live owner renews: their
    // queued work never dispatches, the same failure seen from the agent.
    // Every count passes through the caller's issue-read filter: runs are
    // joined to their task, so a private task's runs are never counted.
    const stallCutoff = new Date(at.getTime() - NATIVE_STALL_MS);
    const stalledRows = await db.select({ agentId: agents.id, agentName: agents.name,
      stalledRuns: sql<number>`count(distinct ${heartbeatRuns.id})::int` }).from(heartbeatRuns)
      .innerJoin(nativeRunFinalizations, eq(nativeRunFinalizations.runId, heartbeatRuns.id))
      .innerJoin(agents, eq(agents.id, heartbeatRuns.agentId))
      .innerJoin(issues, and(eq(issues.id, nativeRunFinalizations.issueId), eq(issues.companyId, heartbeatRuns.companyId)))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "running"), eq(heartbeatRuns.runtimeMode, "native"),
        isNull(nativeRunFinalizations.resultId), sql`${nativeRunFinalizations.recoveryState} is not null`,
        or(isNull(nativeRunFinalizations.leaseExpiresAt), sql`${nativeRunFinalizations.leaseExpiresAt} < ${stallCutoff.toISOString()}::timestamptz`),
        sql`${nativeRunFinalizations.updatedAt} < ${stallCutoff.toISOString()}::timestamptz`, options.readCondition))
      .groupBy(agents.id, agents.name).orderBy(desc(sql`count(distinct ${heartbeatRuns.id})`)).limit(20);
    const queuedRows = stalledRows.length ? await db.select({ agentId: heartbeatRuns.agentId, queuedRuns: sql<number>`count(*)::int` })
      .from(heartbeatRuns).innerJoin(issues, and(eq(issues.companyId, heartbeatRuns.companyId),
        eq(issues.id, textAsUuid(sql`${heartbeatRuns.contextSnapshot}->>'issueId'`))))
      .where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "queued"),
        inArray(heartbeatRuns.agentId, stalledRows.map(row => row.agentId)), options.readCondition))
      .groupBy(heartbeatRuns.agentId) : [];
    const queuedByAgent = new Map(queuedRows.map(row => [row.agentId, Number(row.queuedRuns)]));
    const slotRows = stalledRows.map(row => ({ agentName: row.agentName, stalledRuns: Number(row.stalledRuns),
      queuedRuns: queuedByAgent.get(row.agentId) ?? 0 }));
    return { ...summary, agentsWithStalledSlots: slotRows, automaticWork: await readAutomaticWorkStatus(db, companyId) };
  }

  return { checkIssue, prefetchBatch, listSuspects, report, loadFacts, flushPassLog: passLog.flush };
}

/** The status a block replaced, from the activity entry that blocked the task:
 * the normal update route records it as `_previous.status`, recovery as
 * `previousStatus`, the native status committer as `fromStatus`. */
export function recordedPreviousStatus(details: unknown): "todo" | "in_progress" | "in_review" {
  const record = json(details);
  const candidates = [json(record._previous).status, record.previousStatus, record.fromStatus];
  const recorded = candidates.find(value => value === "todo" || value === "in_progress" || value === "in_review");
  return (recorded as "todo" | "in_progress" | "in_review" | undefined) ?? "todo";
}
