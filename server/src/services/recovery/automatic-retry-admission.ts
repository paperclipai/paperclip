import { randomUUID } from "node:crypto";
import { notifyQueuedRunDispatch } from "../run-dispatch-notifications.js";
import { sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { automaticRunBrake, isAutomaticRun, type AutomaticRunFacts } from "./automatic-run-brake.js";
import { createCallSiteReservations, type RunRef } from "./agent-outage/call-site-admission.js";
import { matchingOutage, type OutageSignal } from "./agent-outage/matching-outage.js";
import type { Scope } from "./agent-outage/scoped-admission.js";
import type { WakeRow, ScopedStore } from "./agent-outage/serving-admission.js";

const LEASE_MS = 60_000;
const WINDOW_MS = 15 * 60_000;
const time = (value: string | Date) => new Date(value).getTime();
const transaction = <R>(db: unknown, work: (tx: Db) => Promise<R>): Promise<R> =>
  (db as Db).transaction(tx => work(tx as unknown as Db));

export const UNREACHABLE_CODES = ["workspace_discovery_unreachable", "model_service_unreachable"] as const;

async function refreshScope(tx: Db, scope: Scope) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope.companyId}, 4908))`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope.companyId + ":" + scope.agentId}, 4909))`);
  const rows = [...await tx.execute<{
    id: string; finished_at: Date | string; status: string; error_code: string | null;
    retry_of_run_id: string | null; scheduled_retry_reason: string | null;
    context: Record<string, unknown>; db_now: string | Date;
  }>(sql`select id, finished_at, status, error_code, retry_of_run_id, scheduled_retry_reason,
      jsonb_build_object('wakeReason', context_snapshot->'wakeReason',
        'taskRetryRequestId', context_snapshot->'taskRetryRequestId',
        'explicitUserContinuation', context_snapshot->'explicitUserContinuation') as context,
      clock_timestamp() as db_now
    from heartbeat_runs where company_id=${scope.companyId}::uuid and agent_id=${scope.agentId}::uuid
      and finished_at >= clock_timestamp() - ${WINDOW_MS} * interval '1 millisecond'
    order by finished_at desc, id limit 128`)];
  const signals: OutageSignal[] = rows.map(row => ({
    id: row.id, companyId: scope.companyId, agentId: scope.agentId, finishedAt: time(row.finished_at),
    automatic: isAutomaticRun({ id: row.id, companyId: scope.companyId, retryOfRunId: row.retry_of_run_id,
      scheduledRetryReason: row.scheduled_retry_reason, contextSnapshot: row.context }),
    outcome: row.status === "succeeded" ? "success"
      : ["failed", "timed_out"].includes(row.status) && UNREACHABLE_CODES.includes(row.error_code as typeof UNREACHABLE_CODES[number])
        ? "unreachable" : "other",
    failureKey: row.error_code,
  }));
  if (!rows.length) return;
  if (matchingOutage(signals, scope.companyId, scope.agentId, time(rows[0].db_now), WINDOW_MS)) {
    await tx.execute(sql`select open_scoped_outage(${scope.companyId}, ${scope.agentId})`);
  } else {
    // The scoped locks above and this row lock preserve probe ownership through close.
    // Other successes may interrupt failure matching, but cannot settle an active probe.
    const [completedProbe] = [...await tx.execute(sql`select b.company_id from scoped_outage_brakes b
      join heartbeat_runs r on r.id=b.bound_run_id::uuid
        and r.company_id=${scope.companyId}::uuid and r.agent_id=${scope.agentId}::uuid
      where b.company_id=${scope.companyId} and b.agent_id=${scope.agentId} and b.opened
        and r.status='succeeded' and r.finished_at >= b.next_probe_at for update of b`)];
    if (completedProbe) {
      await notifyQueuedRunDispatch(tx, scope);
      await tx.execute(sql`select close_scoped_outage(${scope.companyId}, ${scope.agentId})`);
    }
  }
}

const store: ScopedStore<Db> = {
  async reserve(tx, scope, runId, token, leaseMs, phase) {
    await refreshScope(tx, scope);
    const [active] = [...await tx.execute<{ retry_at: Date | string }>(sql`
      select clock_timestamp() + interval '30 seconds' as retry_at from scoped_outage_brakes b
      join heartbeat_runs r on r.id=b.bound_run_id::uuid and r.company_id=b.company_id::uuid
        and r.agent_id=b.agent_id::uuid
      where b.company_id=${scope.companyId} and b.agent_id=${scope.agentId}
        and b.opened and r.status='running' for update of b`)];
    if (active) return { admitted: false, retryAt: time(active.retry_at), token: null };
    const [row] = [...await tx.execute<{ admitted: boolean; retry_at: Date | string | null; token: string | null }>(sql`
      select * from reserve_scoped_probe(${scope.companyId}, ${scope.agentId}, ${runId}, ${token}, ${leaseMs}, ${phase ?? "start"})`)];
    if (!row) throw new Error("Missing scoped reservation decision");
    return { admitted: row.admitted, retryAt: row.retry_at === null ? null : time(row.retry_at), token: row.token };
  },
  async bindProbe(tx, scope, reservation, token, runId) {
    const [row] = [...await tx.execute<{ bound: boolean }>(sql`select bind_scoped_probe(
      ${scope.companyId}, ${scope.agentId}, ${reservation}, ${token}, ${runId}) as bound`)];
    return row?.bound === true;
  },
  async releaseProbe(tx, scope, token) {
    const [row] = [...await tx.execute<{ released: boolean }>(sql`select release_scoped_probe(
      ${scope.companyId}, ${scope.agentId}, ${token}) as released`)];
    return row?.released === true;
  },
  async hold(tx, scope, deadline) {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope.companyId}, 4908))`);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${scope.companyId + ":" + scope.agentId}, 4909))`);
    const [pending] = [...await tx.execute(sql`select company_id from scoped_outage_brakes
      where company_id=${scope.companyId} and agent_id=${scope.agentId}
        and wake_at > clock_timestamp() and wake_at <= ${new Date(deadline).toISOString()}::timestamptz
      for update`)];
    if (pending) return;
    await notifyQueuedRunDispatch(tx, scope);
    await tx.execute(sql`select hold_scoped_work(${scope.companyId}, ${scope.agentId}, ${new Date(deadline).toISOString()}::timestamptz)`);
  },
  async openOutage(tx, scope) { await tx.execute(sql`select open_scoped_outage(${scope.companyId}, ${scope.agentId})`); },
  async closeOutage(tx, scope) {
    await notifyQueuedRunDispatch(tx, scope);
    await tx.execute(sql`select close_scoped_outage(${scope.companyId}, ${scope.agentId})`);
  },
  dueWakes: tx => readDueWakes(tx),
};
const reservations = createCallSiteReservations<Db>({
  store, token: randomUUID, leaseMs: LEASE_MS, transaction,
  savepoint: (tx, work) => tx.transaction(work),
  gate: {
    isPersonWork: (db, companyId, work) => automaticRunBrake.isPersonWork(db as Db, companyId, work),
    isPersonOrigin: (db, run) => automaticRunBrake.isPersonOrigin(db as Db, run),
    invalidateCompany: automaticRunBrake.invalidateCompany,
    peekWakeAt: automaticRunBrake.peekWakeAt,
    reserveCreation: (db, companyId, work) => automaticRunBrake.reserveCreation(db as Db, companyId, work),
    reserveStart: (db, run) => automaticRunBrake.reserveStart(db as Db, run),
  },
});
export const reserveAutomaticRunCreation = reservations.reserveAutomaticRunCreation;
export function reserveAutomaticRunStart(db: Db, run: RunRef & AutomaticRunFacts, options: { personOrigin?: boolean } = {}) {
  if (!isAutomaticRun(run)) return automaticRunBrake.reserveStart(db, run);
  return reservations.reserveAutomaticRunStart(db, run, options);
}

export function automaticRetryWakeSource(db: Db) {
  return {
    due: (scope?: { companyId: string }) => transaction(db, tx => readDueWakes(tx, scope)),
    async next(scope?: { companyId: string }) {
      const [row] = [...await db.execute<{ wake_at: Date | string | null }>(sql`
        select min(wake_at) as wake_at from scoped_outage_brakes
        where wake_at is not null ${scope ? sql`and company_id=${scope.companyId}` : sql``}`)];
      return row?.wake_at == null ? null : time(row.wake_at);
    },
    async acknowledge(rows: WakeRow[]) {
      if (!rows.length) return;
      const batch = rows.map(row => ({ company_id: row.companyId, agent_id: row.agentId, wake_at: row.wakeVersion }));
      await transaction(db, tx => tx.execute(sql`update scoped_outage_brakes b set wake_at=null
        from jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
          as w(company_id text, agent_id text, wake_at timestamptz)
        where b.company_id=w.company_id and b.agent_id=w.agent_id and b.wake_at=w.wake_at`));
    },
  };
}

async function readDueWakes(tx: Db, scope?: { companyId: string }): Promise<WakeRow[]> {
  const rows = [...await tx.execute<{ company_id: string; agent_id: string; wake_at: Date | string; wake_version: string }>(sql`
    select company_id, agent_id, wake_at, wake_at::text as wake_version
    from scoped_outage_brakes
    where wake_at is not null and wake_at <= statement_timestamp()
      ${scope ? sql`and company_id=${scope.companyId}` : sql``}
    order by wake_at, company_id, agent_id limit 256`)];
  return rows.map(row => ({ companyId: row.company_id, agentId: row.agent_id,
    wakeAt: time(row.wake_at), wakeVersion: row.wake_version }));
}
