import { and, eq, sql } from "drizzle-orm";
import { activityLog, agentWakeupRequests, costEvents, heartbeatRuns, issueComments, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import { ISSUE_BLOCKER_STALLED_WAKE_REASON, ISSUE_DISPOSITION_REPAIR_RETRY_REASON } from "@paperclipai/shared";
import { logger } from "../../middleware/logger.js";
import { logActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { recoveryRunSql } from "../continuation-cause.js";
import { UNATTENDED_WORK_LIMIT_REACHED_REASON, endedBeforeStartingWorkSql } from "../fresh-continuation-eligibility.js";
import { NATIVE_PRE_DISPATCH_FAILURE_KEY } from "../heartbeat/run-failure-cause.js";
import { EXTERNAL_CHAT_MESSAGE_WAKE_REASON } from "../queued-comment-delivery.js";
import { executeIssuePostCommitActions, issueService, type IssuePostCommitAction } from "../issues.js";
import { systemNoticePresentation } from "./notice-format.js";
import { RECOVERY_REASON_KINDS } from "./origins.js";
import { ISSUE_REVIEW_PATH_LOST_WAKE_REASON } from "./review-path-recovery.js";
import { FINISH_SUCCESSFUL_RUN_HANDOFF_REASON } from "./successful-run-handoff.js";

/**
 * The last line of defense against a task that spends tokens all night.
 *
 * Each recovery path has its own cap, and most start again after a succeeded
 * run or when another path takes over. This limit has no such reset: it counts
 * every run of one task that reached its provider since a person last acted on
 * the task, whatever started the run and however it ended. It is checked where
 * every queued run is claimed, so a new or changed recovery path cannot
 * bypass it.
 *
 * Retrying is good, so the limits sit above every path's own cap. Runs that
 * stopped before reaching the provider cost nothing and are not counted.
 * Only a person starts the count again, by a message, Retry or other change to
 * the task. Until then a stopped task stays stopped, also when the window has
 * moved past its runs.
 */
export const UNATTENDED_WORK_LIMITS = {
  shortWindowMs: 6 * 60 * 60_000,
  longWindowMs: 24 * 60 * 60_000,
  /** Runs Paperclip itself started to retry, continue or repair the task. */
  restarts: { short: 12, long: 24 },
  /** Every run without a person, including monitors, other agents and child tasks. */
  runs: { short: 40, long: 100 },
  /** Tokens of Paperclip's own restarts in the short window, once there are enough restarts to call it a pattern. */
  restartTokens: { short: 10_000_000, minRestarts: 4 },
  /** Cached input costs about a tenth of fresh input. */
  cachedTokenWeight: 0.1,
} as const;

/** Restarts that `recoveryRunSql` does not recognize by their retry fields. */
const SYSTEM_RESTART_WAKE_REASONS = [ISSUE_DISPOSITION_REPAIR_RETRY_REASON, FINISH_SUCCESSFUL_RUN_HANDOFF_REASON,
  RECOVERY_REASON_KINDS.runLivenessContinuation, ISSUE_BLOCKER_STALLED_WAKE_REASON, ISSUE_REVIEW_PATH_LOST_WAKE_REASON, "missing_issue_comment"];

/** Changes a person makes to a task that show they looked at it. Reading or archiving it does not. */
const PERSON_ACTIONS = ["issue.updated", "issue.recovery_action_resolved"];

const LIMIT_REACHED_ACTION = "issue.unattended_work_limit_reached";

export type UnattendedWork = {
  /** Whether the run about to start is one of Paperclip's own restarts. */
  isRestart: boolean;
  restartsShort: number;
  restartsLong: number;
  runsShort: number;
  runsLong: number;
  restartTokensShort: number;
  /** The limit that already stopped this task, when no person has acted since. */
  stoppedBy: UnattendedWorkLimitReached | null;
};

export type UnattendedWorkLimitReached = { limit: "restarts" | "runs" | "restart_tokens"; windowHours: number; runs: number; tokens: number };

export function decideUnattendedWorkLimit(work: UnattendedWork): UnattendedWorkLimitReached | null {
  if (work.stoppedBy) return work.stoppedBy;
  const limits = UNATTENDED_WORK_LIMITS;
  const short = limits.shortWindowMs / 3_600_000, long = limits.longWindowMs / 3_600_000;
  const tokens = work.restartTokensShort;
  if (work.isRestart) {
    if (work.restartsShort >= limits.restarts.short) return { limit: "restarts", windowHours: short, runs: work.restartsShort, tokens };
    if (work.restartsLong >= limits.restarts.long) return { limit: "restarts", windowHours: long, runs: work.restartsLong, tokens };
    if (work.restartsShort >= limits.restartTokens.minRestarts && tokens >= limits.restartTokens.short)
      return { limit: "restart_tokens", windowHours: short, runs: work.restartsShort, tokens };
  }
  if (work.runsShort >= limits.runs.short) return { limit: "runs", windowHours: short, runs: work.runsShort, tokens };
  if (work.runsLong >= limits.runs.long) return { limit: "runs", windowHours: long, runs: work.runsLong, tokens };
  return null;
}

/**
 * What the task has done since a person last acted on it, before `runId` starts.
 *
 * Paperclip also makes Retry requests in a person's name, after a restart or
 * when a provider limit resets. Those name their initiator and are not a person.
 * Dispatch repeats every Retry under a second wake without that name, so only
 * the request itself is read.
 * A chat message from someone without a Paperclip account has no user on its
 * wake, so its run is the evidence.
 */
export async function readUnattendedWork(db: Db, input: { companyId: string; issueId: string; runId: string; now?: Date }): Promise<UnattendedWork> {
  const { companyId, issueId, runId } = input;
  const now = (input.now ?? new Date()).getTime();
  const at = (windowMs: number) => sql`${new Date(now - windowMs).toISOString()}::timestamptz`;
  const longStart = at(UNATTENDED_WORK_LIMITS.longWindowMs), shortStart = at(UNATTENDED_WORK_LIMITS.shortWindowMs);
  const list = (values: Iterable<string>) => sql.join([...values].map(value => sql`${value}`), sql`, `);
  const restart = sql`(${recoveryRunSql("r")} or coalesce(r.context_snapshot->>'wakeReason', '') in (${list(SYSTEM_RESTART_WAKE_REASONS)}))`;
  const [row] = [...await db.execute<Record<string, unknown>>(sql`
    with stop as (
      select a.created_at as at, a.details from ${activityLog} a where a.company_id = ${companyId} and a.entity_type = 'issue'
        and a.entity_id = ${issueId} and a.action = ${LIMIT_REACHED_ACTION} order by a.created_at desc limit 1
    ), act as (
      select greatest(
        (select max(c.created_at) from ${issueComments} c where c.company_id = ${companyId} and c.issue_id = ${issueId}
          and c.author_type = 'user' and c.created_by_run_id is null),
        (select max(w.requested_at) from ${agentWakeupRequests} w where w.company_id = ${companyId}
          and w.payload->>'issueId' = ${issueId} and w.requested_by_actor_type = 'user' and w.status <> 'cancelled'
          and not coalesce(w.payload->'taskRetry' ? 'initiatedBy', false)
          and coalesce(w.idempotency_key, '') not like 'task-retry-dispatch:%'),
        (select max(u.created_at) from ${activityLog} u where u.company_id = ${companyId} and u.entity_type = 'issue'
          and u.entity_id = ${issueId} and u.actor_type = 'user' and u.run_id is null and u.action in (${list(PERSON_ACTIONS)})),
        (select max(p.created_at) from ${heartbeatRuns} p where p.company_id = ${companyId} and p.context_snapshot->>'issueId' = ${issueId}
          and p.created_at > least(${longStart}, (select at from stop))
          and p.context_snapshot->>'wakeReason' = ${EXTERNAL_CHAT_MESSAGE_WAKE_REASON})) as at
    ), person as (
      select greatest(${longStart}, act.at) as since,
        (select stop.details from stop where stop.at > coalesce(act.at, '-infinity')) as stopped_by
      from act
    ), work as (
      select r.id, r.created_at > ${shortStart} as recent, ${restart} as restart
      from ${heartbeatRuns} r, person
      where r.company_id = ${companyId} and r.context_snapshot->>'issueId' = ${issueId} and r.created_at > person.since
        and r.id <> ${runId} and r.started_at is not null and not ${endedBeforeStartingWorkSql("r" as never)}
        and coalesce(r.result_json #>> '{executionRecovery,providerWorkStarted}', '') <> 'false'
        and coalesce(r.result_json #>> ${`{${NATIVE_PRE_DISPATCH_FAILURE_KEY},providerWorkStarted}`}::text[], '') <> 'false'
    )
    select
      (select stopped_by from person) as stopped_by,
      (select ${restart} from ${heartbeatRuns} r where r.company_id = ${companyId} and r.id = ${runId}) as is_restart,
      count(*) filter (where work.restart and work.recent)::int as restarts_short,
      count(*) filter (where work.restart)::int as restarts_long,
      count(*) filter (where work.recent)::int as runs_short,
      count(*)::int as runs_long,
      (select coalesce(sum(e.input_tokens + e.output_tokens + e.cached_input_tokens * ${UNATTENDED_WORK_LIMITS.cachedTokenWeight}::numeric), 0)
        from ${costEvents} e where e.company_id = ${companyId}
          and e.heartbeat_run_id in (select id from work where restart and recent)) as restart_tokens_short
    from work`)];
  return { isRestart: row?.is_restart === true, restartsShort: Number(row?.restarts_short ?? 0), restartsLong: Number(row?.restarts_long ?? 0),
    runsShort: Number(row?.runs_short ?? 0), runsLong: Number(row?.runs_long ?? 0), restartTokensShort: Number(row?.restart_tokens_short ?? 0),
    stoppedBy: (row?.stopped_by as UnattendedWorkLimitReached | null) ?? null };
}

export function unattendedWorkLimitText(reached: UnattendedWorkLimitReached): string {
  const runs = reached.limit === "runs"
    ? `This task ran ${reached.runs} times in the last ${reached.windowHours} hours without a person`
    : `Paperclip restarted this task ${reached.runs} times in the last ${reached.windowHours} hours and it is still not finished`;
  const tokens = reached.limit === "restart_tokens" ? `, using about ${Math.round(reached.tokens / 1_000_000)} million tokens` : "";
  return `${runs}${tokens}. Paperclip stopped it so it does not keep spending tokens. `
    + "Check the latest runs, then send a message or press Retry to continue.";
}

/**
 * Stops the task until a person acts, and says why on the task. Safe to repeat.
 * Decides again under the task's lock, because a person can act after the claim
 * read the limit. Returns false when that happened and the task may continue.
 */
export async function holdTaskAtUnattendedWorkLimit(db: Db, input: { companyId: string; issueId: string; agentId: string; runId: string }): Promise<boolean> {
  const { companyId, issueId } = input;
  const publications: ActivityPublication[] = [];
  const postCommitActions: IssuePostCommitAction[] = [];
  const { stopped, reported } = await db.transaction(async tx => {
    const [issue] = await tx.select({ status: issues.status, assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId))).for("update");
    if (!issue || ["done", "cancelled"].includes(issue.status)) return { stopped: true, reported: null };
    const work = await readUnattendedWork(tx as unknown as Db, input);
    const reached = decideUnattendedWorkLimit(work);
    if (!reached) return { stopped: false, reported: null };
    const text = unattendedWorkLimitText(reached);
    const service = issueService(tx as unknown as Db);
    // A review keeps its status: its reviewer and stage stay valid, only the runs stop.
    if (["todo", "in_progress"].includes(issue.status))
      await service.update(issueId, { status: "blocked", companyGuard: companyId }, tx, publications, postCommitActions);
    // A task has one open recovery action. One that is already there may protect
    // unsaved work, so it stays; the claim check stops the runs either way.
    await tx.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issueId, kind: "stranded_assigned_issue", status: "escalated", ownerType: "board",
      returnOwnerAgentId: issue.assigneeAgentId, cause: UNATTENDED_WORK_LIMIT_REACHED_REASON,
      fingerprint: `unattended-work-limit:${issueId}:${input.runId}`, nextAction: text, attemptCount: 1,
      evidence: { runId: input.runId, unattendedWorkLimit: reached },
    }).onConflictDoNothing();
    if (work.stoppedBy) return { stopped: true, reported: null };
    await service.addComment(issueId, text, {}, { authorType: "system",
      presentation: systemNoticePresentation({ tone: "danger", title: "Stopped to avoid wasting tokens" }) }, tx);
    await logActivity(tx as unknown as Db, { companyId, actorType: "system", actorId: "unattended-work-limit", runId: input.runId,
      agentId: input.agentId, action: LIMIT_REACHED_ACTION, entityType: "issue", entityId: issueId,
      details: { ...reached, previousStatus: issue.status } }, publications);
    return { stopped: true, reported: reached };
  });
  for (const publication of publications) publishActivity(publication);
  await executeIssuePostCommitActions(db, postCommitActions);
  if (reported) logger.warn({ event: "unattended_work_limit.reached", companyId, issueId, agentId: input.agentId, runId: input.runId, ...reported },
    "Task stopped: it reached its limit of work without a person");
  return stopped;
}
