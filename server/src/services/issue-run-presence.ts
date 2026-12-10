import { and, desc, eq, inArray } from "drizzle-orm";
import { agents as agentsTable, heartbeatRuns, type Db } from "@paperclipai/db";
import { agentAvatarUrl, resolveAgentAppearance } from "@paperclipai/shared";
import { executionProjectionsForRuns, executionProjectionForRun } from "./execution-projection.js";
import {
  buildPreloadedExecutionProjectionRun,
  executionProjectionExtraScalarColumns,
  singlePassLiveRunContextSnapshotSql,
  singlePassLiveRunResultJsonSql,
  stripLiveRunProjectionInternals,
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

  async function liveRunsWithProjections(issue: IssueRunPresenceIssue, timing?: IssueLiveRunsReadTiming) {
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

    if (rawRows.length === 0) {
      return {
        runs: [] as Array<ReturnType<typeof heartbeat.decorateActiveRunStatus> & {
          agentAppearance: ReturnType<typeof resolveAgentAppearance>;
          avatarUrl: string;
          execution: Awaited<ReturnType<typeof executionProjectionsForRuns>> extends Map<string, infer V> ? V | null : never;
          outputSilence: Awaited<ReturnType<typeof heartbeat.buildRunOutputSilence>>;
        }>,
        projections: new Map<string, Awaited<ReturnType<typeof executionProjectionsForRuns>> extends Map<string, infer V> ? V : never>(),
      };
    }

    const rows = rawRows.map((row) => {
      const publicFields = stripLiveRunProjectionInternals(row);
      const ctx = row._ctx ?? {};
      return {
        ...publicFields,
        queuedCommentSourceWakeIds: (ctx.queuedCommentSourceWakeIds as string[] | null | undefined) ?? null,
        contextCommentId: typeof ctx.commentId === "string" ? ctx.commentId : null,
        contextWakeCommentId: typeof ctx.wakeCommentId === "string" ? ctx.wakeCommentId : null,
      };
    });
    const preloadedRuns = rawRows.map(buildPreloadedExecutionProjectionRun);
    const silenceInputs = rows.map((run) => ({ ...run, companyId: issue.companyId }));
    const [projections, silences] = await Promise.all([
      time("projections", () => executionProjectionsForRuns(
        db,
        issue.companyId,
        rows.map((run) => run.id),
        new Date(),
        { preloadedRuns },
      )),
      time("output_silence", () => heartbeat.buildRunOutputSilences
        ? heartbeat.buildRunOutputSilences(silenceInputs)
        : Promise.all(silenceInputs.map((run) => heartbeat.buildRunOutputSilence(run)))),
    ]);
    return {
      runs: rows.map((run, index) => {
        const appearance = resolveAgentAppearance(run.agentAppearance, run.agentId);
        return {
          ...heartbeat.decorateActiveRunStatus(run, { companyId: issue.companyId, issueId: issue.id }),
          agentAppearance: appearance,
          avatarUrl: agentAvatarUrl(appearance, 512),
          execution: projections.get(run.id) ?? null,
          outputSilence: silences[index]!,
        };
      }),
      projections,
    };
  }

  async function liveRuns(issue: IssueRunPresenceIssue, timing?: IssueLiveRunsReadTiming) {
    return (await liveRunsWithProjections(issue, timing)).runs;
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

    // Fetch only the agent identity fields needed for the active-run badge,
    // avoiding `agentsSvc.getById`'s monthly `cost_events` spend aggregation
    // when a real Drizzle DB is available. Fall back to `deps.getAgentById`
    // in unit tests that pass a minimal stub DB.
    const loadAgent = async (agentId: string) => {
      if (typeof (db as { select?: unknown })?.select === "function") {
        const rows = await db
          .select({
            id: agentsTable.id,
            name: agentsTable.name,
            appearance: agentsTable.appearance,
            adapterType: agentsTable.adapterType,
          })
          .from(agentsTable)
          .where(eq(agentsTable.id, agentId))
          .limit(1);
        const row = rows[0] ?? null;
        if (!row) return null;
        const appearance = resolveAgentAppearance(row.appearance, row.id);
        return {
          id: row.id,
          name: row.name,
          appearance,
          avatarUrl: agentAvatarUrl(appearance, 512),
          adapterType: row.adapterType,
        };
      }
      const fallback = await deps.getAgentById(agentId);
      if (!fallback) return null;
      return {
        id: fallback.id,
        name: fallback.name,
        appearance: fallback.appearance,
        avatarUrl: fallback.avatarUrl,
        adapterType: fallback.adapterType,
      };
    };

    const [agent, execution, outputSilence] = await Promise.all([
      loadAgent(run.agentId),
      executionProjectionForRun(db, issue.companyId, run.id),
      heartbeat.buildRunOutputSilence({ ...run, companyId: issue.companyId }),
    ]);
    if (!agent) return null;

    const decoratedRun = heartbeat.decorateActiveRunStatus(run, { companyId: issue.companyId, issueId: issue.id });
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

  /**
   * Read both liveRuns and activeRun for one issue in a single pass, reusing
   * the live-run query, execution projection, agent identity, and output
   * silence when the active run is already among the issue's live runs.
   */
  async function presenceForIssue(issue: IssueRunPresenceIssue) {
    const { runs, projections } = await liveRunsWithProjections(issue);
    const fromLive = (matched: (typeof runs)[number]) => ({
      ...matched,
      issueId: issue.id,
    });
    if (issue.executionRunId) {
      const matched = runs.find((run) => run.id === issue.executionRunId);
      if (matched) {
        return { liveRuns: runs, activeRun: fromLive(matched), executionProjections: projections };
      }
    }
    if (!issue.executionRunId && issue.assigneeAgentId && issue.status === "in_progress") {
      const runningForAssignee = runs.find(
        (run) => run.agentId === issue.assigneeAgentId && run.status === "running",
      );
      if (runningForAssignee) {
        return { liveRuns: runs, activeRun: fromLive(runningForAssignee), executionProjections: projections };
      }
    }
    // `liveRuns` already read every queued/running run in this company with
    // `heartbeat_runs.issue_id = issue.id`. Only fall back when the issue has
    // an executionRunId or is in_progress with an assignee (legacy runs where
    // `issue_id` may differ or be unset).
    if (!issue.executionRunId && !(issue.assigneeAgentId && issue.status === "in_progress")) {
      return { liveRuns: runs, activeRun: null, executionProjections: projections };
    }
    return {
      liveRuns: runs,
      activeRun: await activeRun(issue),
      executionProjections: projections,
    };
  }

  return { liveRuns, activeRun, presenceForIssue };
}
