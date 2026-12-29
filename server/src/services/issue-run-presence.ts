import { and, desc, eq, inArray, sql } from "drizzle-orm";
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
import { preparedStatement } from "./prepared-statements.js";

function supportsPreparedStatements(db: Pick<Db, "select">): boolean {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const liveRunsSingleIssueColumns = {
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
};

const liveRunsBatchIssuesColumns = {
  ...liveRunsSingleIssueColumns,
  issueId: heartbeatRuns.issueId,
};

// Keep status IN ('queued', 'running') as SQL literals so prepared statements
// under force_generic_plan match the tiny partial index
// `heartbeat_runs_company_active_status_created_idx` instead of scanning
// historical terminal runs via `heartbeat_runs_company_issue_created_idx`.
const liveRunsForIssueStatement = preparedStatement((db: Db) =>
  db
    .select(liveRunsSingleIssueColumns)
    .from(heartbeatRuns)
    .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        sql`${heartbeatRuns.status} in ('queued', 'running')`,
        eq(heartbeatRuns.issueId, sql.placeholder("issueId")),
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .prepare("issue_run_presence_live_runs_for_issue"),
);

const liveRunsForIssuesStatement = preparedStatement((db: Db) =>
  db
    .select(liveRunsBatchIssuesColumns)
    .from(heartbeatRuns)
    .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
    .where(
      and(
        eq(heartbeatRuns.companyId, sql.placeholder("companyId")),
        sql`${heartbeatRuns.status} in ('queued', 'running')`,
        sql`${heartbeatRuns.issueId} = any(${sql.placeholder("issueIds")}::uuid[])`,
      ),
    )
    .orderBy(desc(heartbeatRuns.createdAt))
    .prepare("issue_run_presence_live_runs_for_issues"),
);

type HeartbeatReads = Pick<
  ReturnType<typeof heartbeatService>,
  "decorateActiveRunStatus" | "buildRunOutputSilence" | "getRunIssueSummary" | "getActiveRunIssueSummaryForAgent"
> & Partial<Pick<ReturnType<typeof heartbeatService>, "buildRunOutputSilences">>;

type ExecutionProjection =
  Awaited<ReturnType<typeof executionProjectionsForRuns>> extends Map<string, infer V> ? V : never;

export interface IssueRunPresenceAgentIdentity {
  id: string;
  name: string;
  appearance: ReturnType<typeof resolveAgentAppearance>;
  avatarUrl: string;
  adapterType: string;
}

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

function isActiveRunStatus(status: string): boolean {
  return status === "queued" || status === "running";
}

function shouldFallbackToAssigneeActiveRun(issue: IssueRunPresenceIssue): boolean {
  return Boolean(issue.assigneeAgentId && issue.status === "in_progress");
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
    getAgentIdentityById: (id: string) => Promise<IssueRunPresenceAgentIdentity | null>;
  },
) {
  const { heartbeat, getAgentIdentityById } = deps;

  async function liveRunsWithProjections(issue: IssueRunPresenceIssue, timing?: IssueLiveRunsReadTiming) {
    const time = <T>(phase: Parameters<IssueLiveRunsReadTiming["time"]>[0], work: () => Promise<T>) =>
      timing ? timing.time(phase, work) : work();

    const rawRows = await time("query", () =>
      supportsPreparedStatements(db)
        ? liveRunsForIssueStatement(db).execute({
            companyId: issue.companyId,
            issueId: issue.id,
          })
        : db
            .select(liveRunsSingleIssueColumns)
            .from(heartbeatRuns)
            .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
            .where(
              and(
                eq(heartbeatRuns.companyId, issue.companyId),
                sql`${heartbeatRuns.status} in ('queued', 'running')`,
                eq(heartbeatRuns.issueId, issue.id),
              ),
            )
            .orderBy(desc(heartbeatRuns.createdAt)),
    );

    if (rawRows.length === 0) {
      return {
        runs: [] as Array<ReturnType<typeof heartbeat.decorateActiveRunStatus> & {
          agentAppearance: ReturnType<typeof resolveAgentAppearance>;
          avatarUrl: string;
          execution: ExecutionProjection | null;
          outputSilence: Awaited<ReturnType<typeof heartbeat.buildRunOutputSilence>>;
        }>,
        projections: new Map<string, ExecutionProjection>(),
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
    if (run && (!isActiveRunStatus(run.status) || run.issueId !== issue.id)) {
      run = null;
    }

    if (!run && shouldFallbackToAssigneeActiveRun(issue) && issue.assigneeAgentId) {
      const candidateRun = await heartbeat.getActiveRunIssueSummaryForAgent(issue.assigneeAgentId);
      const candidateIssueId = asNonEmptyString(candidateRun?.issueId);
      if (candidateRun && candidateIssueId === issue.id) {
        run = candidateRun;
      }
    }
    if (!run) return null;

    const [agent, execution, outputSilence] = await Promise.all([
      getAgentIdentityById(run.agentId),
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
    if (!issue.executionRunId && shouldFallbackToAssigneeActiveRun(issue)) {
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
    if (!issue.executionRunId && !shouldFallbackToAssigneeActiveRun(issue)) {
      return { liveRuns: runs, activeRun: null, executionProjections: projections };
    }
    return {
      liveRuns: runs,
      activeRun: await activeRun(issue),
      executionProjections: projections,
    };
  }

  /**
   * Read both liveRuns and activeRun for many issues in a single company using
   * one batched live-runs query, one batched execution-projection query, and
   * one batched output-silence query. Only issues that still require the legacy
   * fallback fall back to `activeRun(issue)`.
   */
  async function presenceForIssues(companyId: string, issuesList: ReadonlyArray<IssueRunPresenceIssue>) {
    const uniqueIssues = [...new Map(issuesList.map((issue) => [issue.id, issue])).values()];
    type IssuePresence = Awaited<ReturnType<typeof presenceForIssue>>;
    type LiveRunItem = IssuePresence["liveRuns"][number];
    const byIssue = new Map<string, IssuePresence>();
    if (uniqueIssues.length === 0) return byIssue;

    const issueIds = uniqueIssues.map((issue) => issue.id);
    const rawRows = supportsPreparedStatements(db)
      ? await liveRunsForIssuesStatement(db).execute({
          companyId,
          issueIds,
        })
      : await db
          .select(liveRunsBatchIssuesColumns)
          .from(heartbeatRuns)
          .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              sql`${heartbeatRuns.status} in ('queued', 'running')`,
              inArray(heartbeatRuns.issueId, issueIds),
            ),
          )
          .orderBy(desc(heartbeatRuns.createdAt));

    const runsByIssue = new Map<string, LiveRunItem[]>(issueIds.map((id) => [id, []]));
    const projectionsByIssue = new Map<string, Map<string, ExecutionProjection>>(
      issueIds.map((id) => [id, new Map()]),
    );

    if (rawRows.length > 0) {
      const rows = rawRows.map((row) => {
        const { issueId: rowIssueId, ...rest } = row;
        const publicFields = stripLiveRunProjectionInternals(rest);
        const ctx = row._ctx ?? {};
        return {
          rowIssueId,
          run: {
            ...publicFields,
            queuedCommentSourceWakeIds: (ctx.queuedCommentSourceWakeIds as string[] | null | undefined) ?? null,
            contextCommentId: typeof ctx.commentId === "string" ? ctx.commentId : null,
            contextWakeCommentId: typeof ctx.wakeCommentId === "string" ? ctx.wakeCommentId : null,
          },
        };
      });
      const preloadedRuns = rawRows.map(buildPreloadedExecutionProjectionRun);
      const silenceInputs = rows.map(({ run }) => ({ ...run, companyId }));
      const [projections, silences] = await Promise.all([
        executionProjectionsForRuns(
          db,
          companyId,
          rows.map(({ run }) => run.id),
          new Date(),
          { preloadedRuns },
        ),
        heartbeat.buildRunOutputSilences
          ? heartbeat.buildRunOutputSilences(silenceInputs)
          : Promise.all(silenceInputs.map((run) => heartbeat.buildRunOutputSilence(run))),
      ]);
      rows.forEach(({ rowIssueId, run }, index) => {
        if (!rowIssueId) return;
        const appearance = resolveAgentAppearance(run.agentAppearance, run.agentId);
        const projection = projections.get(run.id) ?? null;
        if (projection) {
          projectionsByIssue.get(rowIssueId)?.set(run.id, projection);
        }
        runsByIssue.get(rowIssueId)?.push({
          ...heartbeat.decorateActiveRunStatus(run, { companyId, issueId: rowIssueId }),
          agentAppearance: appearance,
          avatarUrl: agentAvatarUrl(appearance, 512),
          execution: projection,
          outputSilence: silences[index]!,
        });
      });
    }

    await Promise.all(
      uniqueIssues.map(async (issue) => {
        const runs = runsByIssue.get(issue.id) ?? [];
        const projections = projectionsByIssue.get(issue.id) ?? new Map<string, ExecutionProjection>();
        const fromLive = (matched: LiveRunItem) => ({
          ...matched,
          issueId: issue.id,
        });
        if (issue.executionRunId) {
          const matched = runs.find((run) => run.id === issue.executionRunId);
          if (matched) {
            byIssue.set(issue.id, { liveRuns: runs, activeRun: fromLive(matched), executionProjections: projections });
            return;
          }
        }
        if (!issue.executionRunId && shouldFallbackToAssigneeActiveRun(issue)) {
          const runningForAssignee = runs.find(
            (run) => run.agentId === issue.assigneeAgentId && run.status === "running",
          );
          if (runningForAssignee) {
            byIssue.set(issue.id, { liveRuns: runs, activeRun: fromLive(runningForAssignee), executionProjections: projections });
            return;
          }
        }
        if (!issue.executionRunId && !shouldFallbackToAssigneeActiveRun(issue)) {
          byIssue.set(issue.id, { liveRuns: runs, activeRun: null, executionProjections: projections });
          return;
        }
        byIssue.set(issue.id, {
          liveRuns: runs,
          activeRun: await activeRun(issue),
          executionProjections: projections,
        });
      }),
    );

    return byIssue;
  }

  return { liveRuns, activeRun, presenceForIssue, presenceForIssues };
}
