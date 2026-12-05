import { and, desc, eq, inArray } from "drizzle-orm";
import { agents as agentsTable, heartbeatRuns, type Db } from "@paperclipai/db";
import { agentAvatarUrl, resolveAgentAppearance } from "@paperclipai/shared";
import { executionProjectionsForRuns, executionProjectionForRun } from "./execution-projection.js";
import {
  buildPreloadedExecutionProjectionRun,
  executionProjectionExtraScalarColumns,
  singlePassLiveRunContextSnapshotSql,
  singlePassLiveRunResultJsonSql,
} from "./live-run-projection-columns.js";
import type { IssueLiveRunsReadTiming } from "./live-runs-timing.js";
import type { heartbeatService } from "./heartbeat.js";
import type { agentService } from "./agents.js";

type HeartbeatReads = Pick<
  ReturnType<typeof heartbeatService>,
  "decorateActiveRunStatus" | "buildRunOutputSilence" | "getRunIssueSummary" | "getActiveRunIssueSummaryForAgent"
> & Partial<Pick<ReturnType<typeof heartbeatService>, "buildRunOutputSilences">>;

export interface IssueRunPresenceIssue {
  id: string;
  companyId: string;
  status: string;
  assigneeAgentId: string | null;
  executionRunId?: string | null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The run presence a task shows in its chat: queued/running runs and the active
 * run. Callers own resolving the task and authorizing the read; these builders
 * only read. Used by `/issues/:id/live-runs`, `/issues/:id/active-run` and the
 * task chat bootstrap so every path serves the same payload.
 */
export function issueRunPresenceService(
  db: Db,
  deps: {
    heartbeat: HeartbeatReads;
    getAgentById: ReturnType<typeof agentService>["getById"];
  },
) {
  const { heartbeat } = deps;

  async function liveRuns(issue: IssueRunPresenceIssue, timing?: IssueLiveRunsReadTiming) {
    const time = <T>(phase: Parameters<IssueLiveRunsReadTiming["time"]>[0], work: () => Promise<T>) =>
      timing ? timing.time(phase, work) : work();

    const rawRows = await time("query", () => db
      .select({
        id: heartbeatRuns.id,
        runtimeMode: heartbeatRuns.runtimeMode,
        wakeupRequestId: heartbeatRuns.wakeupRequestId,
        status: heartbeatRuns.status,
        invocationSource: heartbeatRuns.invocationSource,
        triggerDetail: heartbeatRuns.triggerDetail,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        createdAt: heartbeatRuns.createdAt,
        agentId: heartbeatRuns.agentId,
        agentName: agentsTable.name,
        agentAppearance: agentsTable.appearance,
        adapterType: agentsTable.adapterType,
        logBytes: heartbeatRuns.logBytes,
        livenessState: heartbeatRuns.livenessState,
        livenessReason: heartbeatRuns.livenessReason,
        continuationAttempt: heartbeatRuns.continuationAttempt,
        lastUsefulActionAt: heartbeatRuns.lastUsefulActionAt,
        nextAction: heartbeatRuns.nextAction,
        lastOutputAt: heartbeatRuns.lastOutputAt,
        lastOutputSeq: heartbeatRuns.lastOutputSeq,
        lastOutputStream: heartbeatRuns.lastOutputStream,
        lastOutputBytes: heartbeatRuns.lastOutputBytes,
        processStartedAt: heartbeatRuns.processStartedAt,
        ...executionProjectionExtraScalarColumns,
        _ctx: singlePassLiveRunContextSnapshotSql({ includeQueuedCommentSourceWakeIds: true }).as("_ctx"),
        _result: singlePassLiveRunResultJsonSql().as("_result"),
      })
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
      .where(
        and(
          eq(heartbeatRuns.companyId, issue.companyId),
          inArray(heartbeatRuns.status, ["queued", "running"]),
          eq(heartbeatRuns.issueId, issue.id),
        ),
      )
      .orderBy(desc(heartbeatRuns.createdAt)));

    if (rawRows.length === 0) return [];

    const hasPreloaded = rawRows.every((row) => "_ctx" in row && "_result" in row && "_driverKind" in row);
    const rows = rawRows.map((row) => {
      if (!hasPreloaded) return row;
      const {
        _driverKind: _dk,
        _errorCode: _ec,
        _executionControlDeadlineAt: _ecd,
        _nativeIssueId: _nid,
        _processPid: _ppid,
        _retryOfRunId: _rr,
        _scheduledRetryAt: _sra,
        _scheduledRetryAttempt: _srat,
        _scheduledRetryReason: _srr,
        _ctx,
        _result,
        ...publicFields
      } = row;
      const ctx = _ctx ?? {};
      return {
        ...publicFields,
        queuedCommentSourceWakeIds: (ctx.queuedCommentSourceWakeIds as string[] | null | undefined) ?? null,
        contextCommentId: typeof ctx.commentId === "string" ? ctx.commentId : null,
        contextWakeCommentId: typeof ctx.wakeCommentId === "string" ? ctx.wakeCommentId : null,
      };
    });
    const preloadedRuns = hasPreloaded ? rawRows.map(buildPreloadedExecutionProjectionRun) : undefined;
    const silenceInputs = rows.map((run) => ({ ...run, companyId: issue.companyId }));
    const [projections, silences] = await Promise.all([
      time("projections", () => executionProjectionsForRuns(
        db,
        issue.companyId,
        rows.map((run) => run.id),
        new Date(),
        preloadedRuns ? { preloadedRuns } : {},
      )),
      time("output_silence", () => heartbeat.buildRunOutputSilences
        ? heartbeat.buildRunOutputSilences(silenceInputs)
        : Promise.all(silenceInputs.map((run) => heartbeat.buildRunOutputSilence(run)))),
    ]);
    return rows.map((run, index) => ({
      ...heartbeat.decorateActiveRunStatus(run, { companyId: issue.companyId, issueId: issue.id }),
      agentAppearance: resolveAgentAppearance(run.agentAppearance, run.agentId),
      avatarUrl: agentAvatarUrl(resolveAgentAppearance(run.agentAppearance, run.agentId), 512),
      execution: projections.get(run.id) ?? null,
      outputSilence: silences[index]!,
    }));
  }

  async function activeRun(issue: IssueRunPresenceIssue) {
    let run = issue.executionRunId ? await heartbeat.getRunIssueSummary(issue.executionRunId) : null;
    if (
      run &&
      (
        (run.status !== "queued" && run.status !== "running") ||
        run.issueId !== issue.id
      )
    ) {
      run = null;
    }

    if (!run && issue.assigneeAgentId && issue.status === "in_progress") {
      const candidateRun = await heartbeat.getActiveRunIssueSummaryForAgent(issue.assigneeAgentId);
      const candidateIssueId = asNonEmptyString(candidateRun?.issueId);
      if (candidateRun && candidateIssueId === issue.id) {
        run = candidateRun;
      }
    }
    if (!run) return null;

    const agent = await deps.getAgentById(run.agentId);
    if (!agent) return null;

    const decoratedRun = heartbeat.decorateActiveRunStatus(run, { companyId: issue.companyId, issueId: issue.id });
    const [execution, outputSilence] = await Promise.all([
      executionProjectionForRun(db, issue.companyId, run.id),
      heartbeat.buildRunOutputSilence({ ...run, companyId: issue.companyId }),
    ]);
    return {
      ...decoratedRun,
      execution,
      agentId: agent.id,
      agentName: agent.name,
      agentAppearance: agent.appearance,
      avatarUrl: agent.avatarUrl,
      adapterType: agent.adapterType,
      outputSilence,
    };
  }

  return { liveRuns, activeRun };
}
