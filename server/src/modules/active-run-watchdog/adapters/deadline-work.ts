import { and, asc, eq, gt, sql } from "drizzle-orm";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import type { createDeliveryWorkCoordinator } from "../../../services/delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../../../services/delivery-work-notifications.js";
import type { LiveRunRecoveryScope } from "../../../services/live-run-recovery-notifications.js";
import { registerScopedDeadlineWork } from "../../../services/scoped-deadline-work.js";
import { preparedStatements } from "../../../services/prepared-statements.js";
import type { ScanSilentActiveRunsOptions } from "../application/use-cases.js";
import type { WatchdogRunReader } from "../application/ports.js";

type Entry = { id: string; companyId: string; issueId: string | null; dueAt: number };
type ActiveRunSilenceShape = `${0 | 1}:${0 | 1}:${0 | 1}:${0 | 1}`;

function supportsPreparedStatements(db: Pick<Db, "select">): db is Db {
  return typeof (db as { transaction?: unknown }).transaction === "function" && "_" in db;
}

const activeRunSilenceIssueIdSql = sql<string | null>`coalesce(${heartbeatRuns.contextSnapshot}->>'issueId', ${heartbeatRuns.contextSnapshot}->>'taskId')`;
const activeRunSilenceLastActivitySql = sql<Date>`coalesce(${heartbeatRuns.lastOutputAt}, ${heartbeatRuns.processStartedAt},
  ${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt})`.mapWith(heartbeatRuns.createdAt);

// Keep `status = 'running'` as a SQL literal so PostgreSQL proves the partial
// index predicate (`heartbeat_runs_company_active_status_created_idx` /
// `heartbeat_runs_agent_active_status_idx`) even under `force_generic_plan`
// and unscoped ticks instead of sequentially scanning `heartbeat_runs`.
const activeRunSilenceStatements = preparedStatements((db: Db, shape: ActiveRunSilenceShape) => {
  const [hasCompany, hasRun, hasIssue, hasAfter] = shape.split(":").map((flag) => flag === "1");
  return db
    .select({
      issueId: activeRunSilenceIssueIdSql,
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      lastActivity: activeRunSilenceLastActivitySql,
    })
    .from(heartbeatRuns)
    .where(
      and(
        sql`${heartbeatRuns.status} = 'running'`,
        hasCompany ? eq(heartbeatRuns.companyId, sql.placeholder("companyId")) : undefined,
        hasRun ? eq(heartbeatRuns.id, sql.placeholder("runId")) : undefined,
        hasIssue ? eq(activeRunSilenceIssueIdSql, sql.placeholder("issueId")) : undefined,
        hasAfter ? gt(heartbeatRuns.id, sql.placeholder("after")) : undefined,
      ),
    )
    .orderBy(asc(heartbeatRuns.id))
    .limit(100)
    .prepare(`active_run_silence_candidates_${shape.replaceAll(":", "_")}`);
});

function readActiveRunSilenceCandidates(
  db: Pick<Db, "select">,
  scope: LiveRunRecoveryScope | undefined,
  cursor: string | undefined,
) {
  if (supportsPreparedStatements(db)) {
    const shape: ActiveRunSilenceShape = `${scope ? 1 : 0}:${scope?.runId ? 1 : 0}:${scope?.issueId ? 1 : 0}:${cursor ? 1 : 0}`;
    const params: Record<string, string> = {};
    if (scope) {
      params.companyId = scope.companyId;
      if (scope.runId) params.runId = scope.runId;
      if (scope.issueId) params.issueId = scope.issueId;
    }
    if (cursor) params.after = cursor;
    return activeRunSilenceStatements(db, shape).execute(params);
  }
  return db
    .select({
      issueId: activeRunSilenceIssueIdSql,
      id: heartbeatRuns.id,
      companyId: heartbeatRuns.companyId,
      lastActivity: activeRunSilenceLastActivitySql,
    })
    .from(heartbeatRuns)
    .where(
      and(
        sql`${heartbeatRuns.status} = 'running'`,
        scope ? eq(heartbeatRuns.companyId, scope.companyId) : undefined,
        scope?.runId ? eq(heartbeatRuns.id, scope.runId) : undefined,
        scope?.issueId ? eq(activeRunSilenceIssueIdSql, scope.issueId) : undefined,
        cursor ? gt(heartbeatRuns.id, cursor) : undefined,
      ),
    )
    .orderBy(asc(heartbeatRuns.id))
    .limit(100);
}

export function registerActiveRunSilenceWork(db: Db,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  owner: { reader: WatchdogRunReader; scan(input: ScanSilentActiveRunsOptions): Promise<unknown>;
    suspicionThresholdMs: number; enabled(): Promise<boolean> },
  canRun: () => boolean,
) {
  const cursors = new Map<string, string>();
  let enabled = false;
  return registerScopedDeadlineWork<Entry, LiveRunRecoveryScope>(coordinator, {
    queue: DELIVERY_QUEUES.activeRunSilence,
    reconstructionIntervalMs: 30_000,
    beforePass: async () => { enabled = await owner.enabled(); },
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint),
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId && (!scope.runId || entry.id === scope.runId) && (!scope.issueId || entry.issueId === scope.issueId),
    load: async scope => {
      const key = scope ? JSON.stringify({ companyId: scope.companyId, runId: scope.runId, issueId: scope.issueId }) : "*";
      if (!enabled) { cursors.delete(key); return []; }
      const cursor = cursors.get(key);
      const rows = await readActiveRunSilenceCandidates(db, scope, cursor);
      const complete = rows.length < 100;
      if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
      return { complete, rows: rows.map(row => ({ id: row.id, companyId: row.companyId, issueId: row.issueId,
        dueAt: row.lastActivity.getTime() + owner.suspicionThresholdMs })) };
    },
    check: async entry => {
      if (!enabled) return null;
      const run = await owner.reader.findRunForCompany(entry.companyId, entry.id);
      if (!run || run.status !== "running") return null;
      const started = run.lastOutputAt ?? run.processStartedAt ?? run.startedAt ?? run.createdAt;
      if (!started) return null;
      const due = started.getTime() + owner.suspicionThresholdMs;
      if (due > Date.now()) return { ...entry, dueAt: due };
      const decision = await owner.reader.findLatestDecision(entry.companyId, entry.id, new Date());
      if (decision.quietUntilDecision) return { ...entry, dueAt: decision.quietUntilDecision.snoozedUntil.getTime() };
      let next: number | null = null;
      await owner.scan({ companyId: entry.companyId, runId: entry.id, onDeferredDeadline: at => {
        next = next === null ? at : Math.min(next, at);
      } });
      return next === null ? null : { ...entry, dueAt: next };
    },
  }, canRun);
}
