import { and, desc, eq, inArray, not, sql } from "drizzle-orm";
import { agents as agentsTable, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { agentAvatarUrl, resolveAgentAppearance } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import { retryIdempotentDatabaseOperation } from "../database-retry.js";
import {
  parsePreloadedRunOutputSilenceState,
  singlePassRunOutputSilenceSql,
  type PreloadedRunOutputSilenceState,
} from "../modules/active-run-watchdog/index.js";
import { runsHiddenFromSupportSession } from "./cloud-support-session.js";
import { issuePrivacyMode, issueReadSqlCondition, type AuthorizationActor } from "./authorization.js";
import { selectDashboardRunIds } from "./dashboard-run-selection.js";
import type { executionProjectionsForRuns } from "./execution-projection.js";
import { getHeartbeatRunReadDecisions, redactHeartbeatRunListRow } from "./heartbeat-run-privacy.js";
import type { heartbeatService } from "./heartbeat.js";
import {
  buildPreloadedExecutionProjectionRun,
  executionProjectionExtraScalarColumns,
  singlePassLiveRunContextSnapshotSql,
  singlePassLiveRunResultJsonSql,
  singlePassLiveRunUsageJsonSql,
  stripLiveRunProjectionInternals,
} from "./live-run-projection-columns.js";
import type { LiveRunsReadTiming } from "./live-runs-timing.js";
import type { createRunSecretRedactionRegistry, PreloadedRunRedactionRow } from "./run-secret-redaction.js";

type CompanyLiveRunsAccess = Parameters<typeof getHeartbeatRunReadDecisions>[1];
type CompanyLiveRunsHeartbeat = Pick<
  ReturnType<typeof heartbeatService>,
  "buildRunOutputSilences" | "decorateActiveRunStatus"
>;
type CompanyLiveRunsRedactions = Pick<
  ReturnType<typeof createRunSecretRedactionRegistry>,
  "redactForRuns"
>;

export interface CompanyLiveRunsDependencies {
  db: Db;
  access: CompanyLiveRunsAccess;
  heartbeat: CompanyLiveRunsHeartbeat;
  runRedactions: CompanyLiveRunsRedactions;
  executionProjectionsForRuns: typeof executionProjectionsForRuns;
}

export interface CompanyLiveRunsRequest {
  companyId: string;
  actor: AuthorizationActor;
  viewerUserId: string | null;
  limit: number;
  targetRunCount: number;
  distinctTasks: boolean;
  timing: LiveRunsReadTiming;
}

type CoalescedLiveRunsResult = {
  body: unknown[];
  attributes: {
    "live_runs.row_count": number;
    "live_runs.readable_count": number;
    "live_runs.running_count": number;
    "live_runs.queued_count": number;
  };
};

const inFlightReadsByDb = new WeakMap<object, Map<string, Promise<CoalescedLiveRunsResult>>>();

function sqlPositiveIntLiteral(value: number) {
  const normalized = Math.max(1, Math.floor(value));
  if (!Number.isSafeInteger(normalized)) {
    throw new RangeError(`Invalid SQL integer limit: ${value}`);
  }
  return sql.raw(String(normalized));
}

function cloneLiveRunsBody(body: unknown[]): unknown[] {
  return body.map((item) => (item && typeof item === "object" ? { ...(item as Record<string, unknown>) } : item));
}

function buildLiveRunsCoalesceKey(input: CompanyLiveRunsRequest): string {
  const { actor } = input;
  return JSON.stringify([
    input.companyId,
    input.viewerUserId,
    input.limit,
    input.targetRunCount,
    input.distinctTasks,
    issuePrivacyMode(),
    actor.type,
    actor.source ?? null,
    actor.userId ?? null,
    actor.sessionId ?? null,
    actor.agentId ?? null,
    actor.companyId ?? null,
    actor.keyId ?? null,
    actor.keyScope ?? null,
    actor.runId ?? null,
    actor.onBehalfOfUserId ?? null,
    actor.authorizingUserId ?? null,
    Boolean(actor.isInstanceAdmin),
    Boolean(actor.ignoreInstanceAdmin),
    Boolean(actor.supportSession),
    actor.companyIds ? [...actor.companyIds].sort() : null,
    actor.memberships ?? null,
    actor.onBehalfOfMemberships ?? null,
  ]);
}

async function executeCompanyLiveRuns(
  deps: CompanyLiveRunsDependencies,
  input: CompanyLiveRunsRequest,
): Promise<CoalescedLiveRunsResult> {
  const { db, access, heartbeat, runRedactions } = deps;
  const { companyId, actor, viewerUserId, limit, targetRunCount, distinctTasks, timing } = input;
  const isRealPostgresDb = typeof (db as { execute?: unknown }).execute === "function";
  const now = new Date();
  const canInlineBoardReadDecision = Boolean(
    isRealPostgresDb
    && access.decideReads
    && actor.type === "board"
    && actor.source !== "mcp_oauth"
    && !actor.ignoreInstanceAdmin
    && !actor.authorizingUserId
    && issuePrivacyMode() !== "shadow",
  );
  const boardReadCondition = canInlineBoardReadDecision
    ? await retryIdempotentDatabaseOperation(() => issueReadSqlCondition(db, actor))
    : null;

  const columns = {
    id: heartbeatRuns.id,
    runtimeMode: heartbeatRuns.runtimeMode,
    companyId: heartbeatRuns.companyId,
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
    scopeKind: heartbeatRuns.scopeKind,
    issueId: heartbeatRuns.issueId,
    ...executionProjectionExtraScalarColumns,
    _ctx: singlePassLiveRunContextSnapshotSql({ includeSecretRedactions: true }).as("_ctx"),
    _usage: singlePassLiveRunUsageJsonSql().as("_usage"),
    _result: singlePassLiveRunResultJsonSql().as("_result"),
    _wdSilence: singlePassRunOutputSilenceSql(now).as("_wdSilence"),
    ...(boardReadCondition
      ? {
          _canRead: sql<boolean>`(
            ${heartbeatRuns.scopeKind} = 'company'
            or (
              ${heartbeatRuns.issueId} is not null
              and exists (
                select 1
                from ${issues}
                where ${issues.companyId} = ${heartbeatRuns.companyId}
                  and ${issues.id} = ${heartbeatRuns.issueId}
                  and ${boardReadCondition}
              )
            )
          )`.as("_canRead"),
        }
      : {}),
  };

  const boundedLimit = Math.max(1, Math.floor(limit));
  let liveRuns: Array<Record<string, unknown> & { id: string }> = [];
  if (!distinctTasks) {
    if (isRealPostgresDb) {
      const limitLiteral = sqlPositiveIntLiteral(boundedLimit);
      const selectedActiveSubquery = sql`(
        select hr.id as selected_id,
          row_number() over (
            order by case when hr.status = 'running' then 0 else 1 end,
              hr.created_at desc,
              hr.id desc
          ) as ord
        from ${heartbeatRuns} hr
        where hr.company_id = ${companyId}
          and hr.status in ('queued', 'running')
        order by case when hr.status = 'running' then 0 else 1 end,
          hr.created_at desc,
          hr.id desc
        limit ${limitLiteral}
      ) as selected_active`;
      liveRuns = await timing.time("query", () =>
        db
          .select(columns)
          .from(heartbeatRuns)
          .innerJoin(selectedActiveSubquery, sql`${heartbeatRuns.id} = selected_active.selected_id`)
          .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
          .where(eq(heartbeatRuns.companyId, companyId))
          .orderBy(sql`selected_active.ord asc`),
      );
    } else {
      liveRuns = await timing.time("query", () =>
        db
          .select(columns)
          .from(heartbeatRuns)
          .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
          .where(
            and(
              eq(heartbeatRuns.companyId, companyId),
              inArray(heartbeatRuns.status, ["queued", "running"]),
            ),
          )
          .orderBy(sql`case when ${heartbeatRuns.status} = 'running' then 0 else 1 end`, desc(heartbeatRuns.createdAt))
          .limit(limit),
      );
    }
  }

  let rawRows = liveRuns as Awaited<ReturnType<typeof selectColumnsSample>>;
  function selectColumnsSample() {
    return db.select(columns).from(heartbeatRuns).innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id));
  }

  if (distinctTasks) {
    // Return enough representatives for the dashboard to count cards beyond
    // its visible four, rather than stopping at the minimum display count.
    const selectedIds = await timing.time("distinct_tasks", () => selectDashboardRunIds(db, companyId, limit));
    const selectedRows = selectedIds.length === 0 ? [] : await timing.time("query", () => db
      .select(columns)
      .from(heartbeatRuns)
      .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
      .where(and(eq(heartbeatRuns.companyId, companyId), inUuidArray(heartbeatRuns.id, selectedIds))));
    const byId = new Map(selectedRows.map((run) => [run.id, run]));
    rawRows = selectedIds.flatMap((id) => {
      const run = byId.get(id);
      return run ? [run] : [];
    });
  } else if (targetRunCount > 0 && rawRows.length < targetRunCount) {
    const activeIds = rawRows.map((r) => r.id);
    const padCount = targetRunCount - rawRows.length;
    const recentRuns = isRealPostgresDb
      ? await timing.time("recent_pad", () => {
          const padLimitLiteral = sqlPositiveIntLiteral(padCount);
          const selectedRecentSubquery = sql`(
            select hr.id as selected_id,
              row_number() over (order by hr.created_at desc, hr.id desc) as ord
            from ${heartbeatRuns} hr
            where hr.company_id = ${companyId}
              and hr.status not in ('queued', 'running')
              ${activeIds.length > 0 ? sql`and not (hr.id = any(${sql.param(activeIds)}::uuid[]))` : sql``}
            order by hr.created_at desc, hr.id desc
            limit ${padLimitLiteral}
          ) as selected_recent`;
          return db
            .select(columns)
            .from(heartbeatRuns)
            .innerJoin(selectedRecentSubquery, sql`${heartbeatRuns.id} = selected_recent.selected_id`)
            .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
            .where(eq(heartbeatRuns.companyId, companyId))
            .orderBy(sql`selected_recent.ord asc`);
        })
      : await timing.time("recent_pad", () =>
          db
            .select(columns)
            .from(heartbeatRuns)
            .innerJoin(agentsTable, eq(heartbeatRuns.agentId, agentsTable.id))
            .where(
              and(
                eq(heartbeatRuns.companyId, companyId),
                not(inArray(heartbeatRuns.status, ["queued", "running"])),
                ...(activeIds.length > 0 ? [not(inArray(heartbeatRuns.id, activeIds))] : []),
              ),
            )
            .orderBy(desc(heartbeatRuns.createdAt))
            .limit(padCount),
        );

    rawRows = [...rawRows, ...recentRuns];
  }

  if (rawRows.length === 0) {
    const emptyAttributes = {
      "live_runs.row_count": 0,
      "live_runs.readable_count": 0,
      "live_runs.running_count": 0,
      "live_runs.queued_count": 0,
    };
    timing.setAttributes(emptyAttributes);
    return { body: [], attributes: emptyAttributes };
  }

  // Real PostgreSQL queries return all single-pass projection columns; route
  // unit tests with synthetic DB stubs may return pre-shaped public rows only.
  const hasPreloaded = rawRows.every((row) =>
    "_ctx" in row && "_usage" in row && "_result" in row && "_companyId" in row);
  const preloadedSilenceEntries = new Map<string, PreloadedRunOutputSilenceState>();
  let hasPreloadedSilence = rawRows.length > 0;
  for (const row of rawRows) {
    const parsed = parsePreloadedRunOutputSilenceState((row as Record<string, unknown>)._wdSilence);
    if (!parsed) {
      hasPreloadedSilence = false;
      break;
    }
    preloadedSilenceEntries.set(row.id, parsed);
  }
  const preloadedReadDecisions = boardReadCondition
    && rawRows.every((row) => typeof (row as Record<string, unknown>)._canRead === "boolean")
    ? rawRows.map((row) => Boolean((row as Record<string, unknown>)._canRead))
    : null;
  const rows = rawRows.map((row) => {
    const { _wdSilence: _ignoredSilence, _canRead: _ignoredCanRead, ...withoutExtraInternals } =
      row as typeof row & { _wdSilence?: unknown; _canRead?: unknown };
    const publicFields = stripLiveRunProjectionInternals(withoutExtraInternals);
    if (!hasPreloaded) return publicFields;
    const ctx = row._ctx ?? {};
    const usage = row._usage ?? {};
    const result = row._result ?? {};
    return {
      ...publicFields,
      contextCommentId: typeof ctx.commentId === "string" ? ctx.commentId : null,
      contextWakeCommentId: typeof ctx.wakeCommentId === "string" ? ctx.wakeCommentId : null,
      inputTokens: (usage.inputTokens ?? null) as string | number | null,
      cachedInputTokens: (usage.cachedInputTokens ?? null) as string | number | null,
      outputTokens: (usage.outputTokens ?? null) as string | number | null,
      totalTokens: (usage.totalTokens ?? null) as string | number | null,
      costUsd: (result.costUsd ?? null) as string | number | null,
    };
  });
  const preloadedRuns = hasPreloaded ? rawRows.map(buildPreloadedExecutionProjectionRun) : undefined;
  const preloadedRegistries: ReadonlyMap<string, PreloadedRunRedactionRow> | undefined = hasPreloaded
    ? new Map(rawRows.map((row) => [
        row.id,
        {
          contextSnapshot: { paperclipSecretRedactions: row._ctx?.paperclipSecretRedactions ?? null },
          credentialConnectionName: null,
        },
      ]))
    : undefined;

  const [projections, readDecisions, silences] = await Promise.all([
    timing.time("projections", () => deps.executionProjectionsForRuns(
      db,
      companyId,
      rows.map((run) => run.id),
      now,
      {
        ...(preloadedRuns ? { preloadedRuns } : {}),
        timePhase: (phase, work) => timing.time(`projections_${phase}`, work),
      },
    )),
    preloadedReadDecisions
      ? Promise.resolve(preloadedReadDecisions)
      : timing.time("read_decisions", () => getHeartbeatRunReadDecisions(
          db,
          access,
          actor,
          rows,
          { verifiedCompanyScopeReadId: companyId },
        )),
    timing.time("output_silence", () => (
      hasPreloadedSilence
        ? heartbeat.buildRunOutputSilences(rows, now, { preloadedState: preloadedSilenceEntries })
        : heartbeat.buildRunOutputSilences(rows, now)
    )),
  ]);
  const readableCount = readDecisions.filter(Boolean).length;
  const hiddenRuns = await runsHiddenFromSupportSession(db, actor, companyId, rows.map((run) => run.id));

  const payload = rows.map((run, index) => !readDecisions[index] || hiddenRuns.has(run.id) ? redactHeartbeatRunListRow(run) : ({
    ...heartbeat.decorateActiveRunStatus(run),
    agentAppearance: resolveAgentAppearance(run.agentAppearance, run.agentId),
    avatarUrl: agentAvatarUrl(resolveAgentAppearance(run.agentAppearance, run.agentId), 512),
    execution: projections.get(run.id) ?? null,
    outputSilence: silences[index]!,
  }));
  const body = await timing.time("redaction", () => (
    preloadedRegistries
      ? runRedactions.redactForRuns(companyId, payload, viewerUserId, { preloadedRegistries })
      : runRedactions.redactForRuns(companyId, payload, viewerUserId)
  ));
  const attributes = {
    "live_runs.row_count": rows.length,
    "live_runs.readable_count": readableCount,
    "live_runs.running_count": rows.filter((run) => run.status === "running").length,
    "live_runs.queued_count": rows.filter((run) => run.status === "queued").length,
  };
  timing.setAttributes(attributes);
  return { body, attributes };
}

/**
 * Fetches, enriches, privacy-filters, and secret-redacts company live runs in
 * bounded parallel DB waves while detoasting each JSONB column at most once.
 * Concurrent identical reads against the same real Db instance coalesce in flight.
 */
export async function listCompanyLiveRuns(
  deps: CompanyLiveRunsDependencies,
  input: CompanyLiveRunsRequest,
): Promise<unknown[]> {
  const isRealPostgresDb = typeof (deps.db as { execute?: unknown }).execute === "function";
  if (!isRealPostgresDb) {
    return (await executeCompanyLiveRuns(deps, input)).body;
  }

  const dbKey = deps.db as unknown as object;
  let inFlight = inFlightReadsByDb.get(dbKey);
  if (!inFlight) {
    inFlight = new Map();
    inFlightReadsByDb.set(dbKey, inFlight);
  }
  const key = buildLiveRunsCoalesceKey(input);
  const existing = inFlight.get(key);
  if (existing) {
    const shared = await input.timing.time("query", () => existing);
    input.timing.setAttributes(shared.attributes);
    return cloneLiveRunsBody(shared.body);
  }

  const promise = executeCompanyLiveRuns(deps, input).finally(() => {
    if (inFlight.get(key) === promise) {
      inFlight.delete(key);
    }
  });
  inFlight.set(key, promise);
  return (await promise).body;
}
