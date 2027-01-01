import { types as utilTypes } from "node:util";
import { and, eq, is, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import {
  accountingDb,
  agents,
  budgetEvaluationWork,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  companies,
  heartbeatRuns,
  nativeRunFinalizations,
  projects,
  type Db,
} from "@paperclipai/db";
import {
  DATABASE_WORK_CHANNEL,
  withSingleStatementDatabaseWork,
} from "@paperclipai/db/work-signals";
import { centsToUnits, unitsToCents } from "@paperclipai/shared";
import { conflict, HttpError, notFound } from "../errors.js";
import { withOperationAccountingTransaction, withPipelinedCompanyLockAccountingTransaction } from "./accounting-transaction.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { lockBudgetAdmissionControls } from "./budget-admission-controls.js";
import { ensureCostSpendReadCacheHooks } from "./cost-spend-read-cache.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "./delivery-work-notifications.js";
import {
  agentScopeFields,
  budgetServiceInTransaction,
  buildCandidateBudgetPoliciesQuery,
  companyScopeFields,
  projectScopeFields,
  type RetainedBudgetScopeRows,
} from "./budgets.js";
import { withBudgetSpan } from "./budget-tracing.js";
import type { ActivityPublication } from "./activity-log.js";
import { readClaimedNativeStopRecovery } from "./native-runtime/native-cancellation-request.js";
import { extendOwnNativeRecoveryClaimInTransaction, readOwnNativeRecoveryClaimLease } from "./native-runtime/native-execution-lease.js";

const RUN_CANCELLATION_REQUESTED = "Run cancellation already requested";

export function isRunCancellationRefusal(error: unknown): boolean {
  return error instanceof HttpError && error.status === 409 && error.message === RUN_CANCELLATION_REQUESTED;
}

const MAX_BUDGET_RESERVATION_SCOPE_HINTS = 512;
const BUDGET_RESERVATION_SCOPE_HINT_TTL_MS = 60_000;
const recentBudgetReservationHints = new Map<
  string,
  { companyId: string; agentId: string; projectId: string | null; recordedAtMs: number }
>();

function rememberBudgetReservationScopeHint(
  companyId: string,
  runId: string,
  agentId: string,
  projectId: string | null,
): void {
  const key = `${companyId}:${runId}`;
  recentBudgetReservationHints.delete(key);
  while (recentBudgetReservationHints.size >= MAX_BUDGET_RESERVATION_SCOPE_HINTS) {
    recentBudgetReservationHints.delete(recentBudgetReservationHints.keys().next().value!);
  }
  recentBudgetReservationHints.set(key, {
    companyId,
    agentId,
    projectId,
    recordedAtMs: Date.now(),
  });
}

export function peekBudgetReservationScopeHint(
  companyId: string,
  runId: string,
): { agentId: string; projectId: string | null } | null {
  const key = `${companyId}:${runId}`;
  const entry = recentBudgetReservationHints.get(key);
  if (!entry) return null;
  if (Date.now() - entry.recordedAtMs > BUDGET_RESERVATION_SCOPE_HINT_TTL_MS) {
    recentBudgetReservationHints.delete(key);
    return null;
  }
  return { agentId: entry.agentId, projectId: entry.projectId };
}

function isLockNotAvailableError(error: unknown): boolean {
  const seen = new Set<object>();
  let current: unknown = error;
  while (current && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === "55P03") return true;
    current = candidate.cause;
  }
  return false;
}

function canUseSingleStatementAccountingFastPath(db: Db): boolean {
  const txFn = (db as { transaction?: unknown }).transaction;
  const hasMockTx = typeof txFn === "function" && "mock" in txFn;
  return (
    !is(db, PgTransaction) &&
    !hasMockTx &&
    !utilTypes.isProxy(db) &&
    typeof (db as { execute?: unknown })?.execute === "function"
  );
}

async function trySingleCteReserveRunBudget(
  db: Db,
  companyId: string,
  runId: string,
  projectId: string | null,
  ledgerScope: Record<string, unknown>,
  agentIdHint: string,
): Promise<(typeof budgetReservations.$inferSelect & { reused: false }) | null> {
  if (!canUseSingleStatementAccountingFastPath(db)) return null;
  const targetDb = accountingDb(db);
  ensureCostSpendReadCacheHooks(targetDb);
  const zeroAmountCents = unitsToCents(0n);
  const mergedLedgerScopePatchJson = JSON.stringify({ ...ledgerScope, projectId });

  let row:
    | {
        id: string;
        company_id: string;
        run_id: string | null;
        agent_id: string | null;
        project_id: string | null;
        amount_cents: string;
        state: typeof budgetReservations.$inferSelect.state;
        provider_started_at: Date | string | null;
        settled_at: Date | string | null;
        created_at: Date | string;
      }
    | undefined;
  try {
    row = await withSingleStatementDatabaseWork(
      targetDb,
      async (workConn, { statementFenceToken, getCommitNotifications }) => {
        await notifyDeliveryWork(workConn, DELIVERY_QUEUES.budgetEnforcement, companyId);
        const commitNotifications = getCommitNotifications();
        const rawRows = await targetDb.execute<{
          id: string;
          company_id: string;
          run_id: string | null;
          agent_id: string | null;
          project_id: string | null;
          amount_cents: string;
          state: typeof budgetReservations.$inferSelect.state;
          provider_started_at: Date | string | null;
          settled_at: Date | string | null;
          created_at: Date | string;
        }>(sql`
          WITH statement_fence AS MATERIALIZED (
            SELECT pg_advisory_xact_lock(hashtextextended(${statementFenceToken}, 0)) AS fenced
          ),
          snap_company AS MATERIALIZED (
            SELECT c.id, c.xmin AS snap_xmin
            FROM ${companies} AS c
            WHERE EXISTS (SELECT 1 FROM statement_fence)
              AND c.id = ${companyId}::uuid
          ),
          locked_company AS MATERIALIZED (
            SELECT c.id, c.status, c.paused_at
            FROM ${companies} AS c
            INNER JOIN snap_company AS sc ON sc.id = c.id
            WHERE c.id = ${companyId}::uuid
              AND c.xmin = sc.snap_xmin
            FOR SHARE NOWAIT
          ),
          locked_project AS MATERIALIZED (
            SELECT p.id, p.paused_at
            FROM ${projects} AS p
            WHERE ${projectId !== null}
              AND EXISTS (SELECT 1 FROM locked_company)
              AND p.id = ${projectId}::uuid
              AND p.company_id = ${companyId}::uuid
            FOR SHARE NOWAIT
          ),
          locked_agent AS MATERIALIZED (
            SELECT a.id, a.status, a.lifecycle_state, a.lifecycle_holds
            FROM ${agents} AS a
            WHERE EXISTS (SELECT 1 FROM locked_company)
              AND (${projectId === null} OR EXISTS (SELECT 1 FROM locked_project))
              AND a.company_id = ${companyId}::uuid
              AND a.id = ${agentIdHint}::uuid
            FOR SHARE NOWAIT
          ),
          locked_run AS MATERIALIZED (
            SELECT
              hr.id,
              hr.company_id,
              hr.agent_id,
              hr.status,
              hr.cost_accounted_at,
              (hr.result_json->'cancellation' IS NOT NULL OR hr.result_json->'startupCancellation' IS NOT NULL) AS has_cancellation,
              CASE
                WHEN jsonb_typeof(hr.usage_json->'ledgerScope') = 'object' THEN hr.usage_json->'ledgerScope'
                ELSE '{}'::jsonb
              END AS prior_ledger_scope
            FROM ${heartbeatRuns} AS hr
            WHERE EXISTS (SELECT 1 FROM locked_company)
              AND (${projectId === null} OR EXISTS (SELECT 1 FROM locked_project))
              AND EXISTS (SELECT 1 FROM locked_agent)
              AND hr.id = ${runId}::uuid
              AND hr.company_id = ${companyId}::uuid
            FOR UPDATE NOWAIT
          ),
          admitted AS MATERIALIZED (
            SELECT lr.*
            FROM locked_run AS lr
            INNER JOIN locked_company AS lc ON lc.id = lr.company_id
            INNER JOIN locked_agent AS la ON la.id = lr.agent_id
            WHERE lc.status <> 'paused'
              AND lc.paused_at IS NULL
              AND (${projectId === null} OR EXISTS (SELECT 1 FROM locked_project AS lp WHERE lp.paused_at IS NULL))
              AND lr.agent_id = ${agentIdHint}::uuid
              AND la.lifecycle_state = 'ready'
              AND la.status NOT IN ('paused', 'terminated', 'pending_approval')
              AND coalesce(jsonb_array_length(la.lifecycle_holds), 0) = 0
              AND lr.cost_accounted_at IS NULL
              AND lr.status IN ('queued', 'running')
              AND NOT lr.has_cancellation
              AND NOT EXISTS (
                SELECT 1 FROM ${budgetReservations} AS br
                WHERE br.company_id = ${companyId}::uuid
                  AND br.run_id = ${runId}::uuid
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${budgetPolicies} AS bp
                WHERE bp.company_id = ${companyId}::uuid
                  AND bp.is_active = true
                  AND (
                    bp.scope_type = 'company'
                    OR (bp.scope_type = 'agent' AND bp.scope_id = ${agentIdHint}::uuid)
                    OR (${projectId !== null} AND bp.scope_type = 'project' AND bp.scope_id = ${projectId}::uuid)
                    OR bp.scope_type NOT IN ('company', 'agent', 'project')
                  )
              )
              AND NOT EXISTS (
                SELECT 1 FROM ${budgetIncidents} AS bi
                WHERE bi.company_id = ${companyId}::uuid
                  AND bi.status = 'open'
              )
          ),
          inserted_reservation AS (
            INSERT INTO ${budgetReservations} (
              company_id,
              run_id,
              agent_id,
              project_id,
              amount_cents,
              provider_started_at
            )
            SELECT
              ${companyId}::uuid,
              lr.id,
              lr.agent_id,
              ${projectId}::uuid,
              ${zeroAmountCents},
              now()
            FROM admitted AS lr
            RETURNING
              id,
              company_id,
              run_id,
              agent_id,
              project_id,
              amount_cents,
              state,
              provider_started_at,
              settled_at,
              created_at
          ),
          updated_run AS (
            UPDATE ${heartbeatRuns} AS hr
            SET
              cost_accounting_pending = true,
              usage_json = coalesce(hr.usage_json, '{}'::jsonb) || jsonb_build_object(
                'accountingReceiptReady',
                false,
                'ledgerScope',
                lr.prior_ledger_scope || ${mergedLedgerScopePatchJson}::jsonb
              )
            FROM admitted AS lr
            WHERE hr.id = lr.id
            RETURNING hr.id
          ),
          queued_eval AS (
            INSERT INTO ${budgetEvaluationWork} (company_id, agent_id, project_id)
            SELECT ${companyId}::uuid, lr.agent_id, ${projectId}::uuid
            FROM admitted AS lr
            RETURNING id
          ),
          notified AS (
            SELECT count((pg_notify(${DATABASE_WORK_CHANNEL}, payload))::text) AS notified_count
            FROM admitted
            CROSS JOIN jsonb_array_elements_text(${JSON.stringify(commitNotifications)}::jsonb) AS notification(payload)
          )
          SELECT
            ir.id,
            ir.company_id,
            ir.run_id,
            ir.agent_id,
            ir.project_id,
            ir.amount_cents,
            ir.state,
            ir.provider_started_at,
            ir.settled_at,
            ir.created_at
          FROM inserted_reservation AS ir
          CROSS JOIN admitted AS lr
          LEFT JOIN updated_run AS ur ON ur.id = lr.id
          LEFT JOIN queued_eval AS qe ON true
          CROSS JOIN notified AS nf
        `);
        const rows = Array.isArray(rawRows)
          ? rawRows
          : ((rawRows as { rows?: Array<Record<string, unknown>> } | null | undefined)?.rows ?? []);
        return rows[0] as typeof row;
      },
    );
  } catch (error) {
    if (isLockNotAvailableError(error)) return null;
    throw error;
  }

  if (!row) return null;
  const reservation: typeof budgetReservations.$inferSelect & { reused: false } = {
    id: row.id,
    companyId: row.company_id,
    runId: row.run_id,
    promptInjectionInvocationId: null,
    decisionInvocationId: null,
    fastResponseRequestId: null,
    responsibilitySummaryInvocationId: null,
    agentId: row.agent_id,
    projectId: row.project_id ?? null,
    amountCents: String(row.amount_cents),
    state: row.state,
    providerStartedAt:
      row.provider_started_at == null
        ? null
        : row.provider_started_at instanceof Date
          ? row.provider_started_at
          : new Date(row.provider_started_at),
    settledAt: row.settled_at == null ? null : row.settled_at instanceof Date ? row.settled_at : new Date(row.settled_at),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(row.created_at),
    reused: false,
  };
  rememberBudgetReservationScopeHint(
    companyId,
    runId,
    reservation.agentId ?? agentIdHint,
    reservation.projectId ?? null,
  );
  return reservation;
}
/** Native finalization takes its coordinator before issue/run locks. Recovery
 * admission uses the same order after the company accounting lock, so its
 * later ownership checks never wait for a coordinator while holding a run. */
export async function lockRunBudgetRecoveryOwnerInTransaction(
  tx: Db, companyId: string, runId: string, recoveryLeaseOwner?: string,
) {
  if (!recoveryLeaseOwner) return;
  const [coordinator] = await tx.select({ leaseOwner: nativeRunFinalizations.leaseOwner }).from(nativeRunFinalizations)
    .where(and(eq(nativeRunFinalizations.companyId, companyId), eq(nativeRunFinalizations.runId, runId))).for("update");
  if (!coordinator || coordinator.leaseOwner !== recoveryLeaseOwner
    || await readOwnNativeRecoveryClaimLease(tx, { companyId, runId, leaseOwner: recoveryLeaseOwner }) === "lost")
    throw conflict("Native recovery no longer owns provider dispatch");
}

/** Called by the final dispatch gate with the company and run already locked.
 * Admission may have waited through preparation; that earlier reservation is
 * evidence of ownership, not permission to bypass a newer charge or pause.
 * Recovery callers prelock their coordinator before taking issue/run locks. */
export async function recheckRunBudgetReservationInTransaction(
  tx: Db,
  publications: ActivityPublication[],
  run: typeof heartbeatRuns.$inferSelect,
  reservationId: string,
  recoveryLeaseOwner?: string,
  retainedScopeRows?: RetainedBudgetScopeRows,
): Promise<string | null> {
  const stopRecovery = await readClaimedNativeStopRecovery(tx, run, recoveryLeaseOwner);
  if ((run.resultJson?.cancellation || run.resultJson?.startupCancellation) && !stopRecovery)
    return RUN_CANCELLATION_REQUESTED;
  if (run.costAccountedAt || !["queued", "running"].includes(run.status))
    return "Run can no longer start provider work";
  const retainedAgent = retainedScopeRows?.agent
    && retainedScopeRows.agent.id === run.agentId
    && retainedScopeRows.agent.companyId === run.companyId
    && retainedScopeRows.agent.lifecycleState !== undefined
    ? { status: retainedScopeRows.agent.status, lifecycleState: retainedScopeRows.agent.lifecycleState }
    : null;
  const prelockedReservation =
    retainedScopeRows?.lockedReservation !== undefined
      ? (retainedScopeRows.lockedReservation &&
        retainedScopeRows.lockedReservation.id === reservationId &&
        retainedScopeRows.lockedReservation.companyId === run.companyId &&
        retainedScopeRows.lockedReservation.runId === run.id &&
        retainedScopeRows.lockedReservation.agentId === run.agentId &&
        retainedScopeRows.lockedReservation.state === "held"
          ? retainedScopeRows.lockedReservation
          : null)
      : undefined;
  // Pipeline reservation lock + read-only agent status check on the same
  // transaction connection; keep both queries lazy so reservation FOR UPDATE
  // dispatches strictly first. When the caller already locked and read the
  // reservation and/or agent row in this transaction, reuse them directly.
  const [[reservation], [queriedAgent]] = await Promise.all([
    prelockedReservation !== undefined
      ? Promise.resolve([prelockedReservation])
      : tx.select().from(budgetReservations).where(and(
          eq(budgetReservations.id, reservationId), eq(budgetReservations.companyId, run.companyId),
          eq(budgetReservations.runId, run.id), eq(budgetReservations.agentId, run.agentId),
          eq(budgetReservations.state, "held"),
        )).for("update"),
    retainedAgent
      ? Promise.resolve([retainedAgent])
      : tx
          .select({ status: agents.status, lifecycleState: agents.lifecycleState })
          .from(agents)
          .where(and(eq(agents.companyId, run.companyId), eq(agents.id, run.agentId))),
  ]);
  const agent = queriedAgent;
  if (!reservation) return "Provider dispatch no longer owns a held budget reservation";
  if (recoveryLeaseOwner && (run.runtimeMode !== "native" || await readOwnNativeRecoveryClaimLease(tx,
    { companyId: run.companyId, runId: run.id, leaseOwner: recoveryLeaseOwner }) === "lost"))
    return "Native recovery no longer owns provider dispatch";
  const keepRecoveryClaim = async () => !recoveryLeaseOwner || await extendOwnNativeRecoveryClaimInTransaction(tx,
    { companyId: run.companyId, runId: run.id, leaseOwner: recoveryLeaseOwner })
    ? null : "Native recovery no longer owns provider dispatch";
  if (stopRecovery) return keepRecoveryClaim();
  const { block, policies, observations } = await budgetServiceInTransaction(tx, publications).evaluateAdmission(
    run.companyId,
    run.agentId,
    {
      projectId: reservation.projectId,
      runId: run.id,
      admittedRecovery: Boolean(recoveryLeaseOwner),
      ...(retainedScopeRows ? { retainedScopeRows } : {}),
    },
  );
  if (block) return block.reason;
  if (!agent || agent.lifecycleState !== "ready" || ["paused", "terminated", "pending_approval"].includes(agent.status))
    return "Agent is paused or its lifecycle is not ready for new work";
  // An owned recovery reuses the hold reserveRunBudget already admitted;
  // other runs' holds filling the budget must not refuse it.
  if (recoveryLeaseOwner) return keepRecoveryClaim();
  for (const [index, policy] of policies.entries()) {
    const observed = observations[index];
    // This operation's hold is already included in exposure. Do not propose it
    // twice, or reject a nonzero reservation that exactly fills the budget.
    const committed = centsToUnits(observed.ledgerCents) + centsToUnits(observed.effectiveHeldCents);
    const limit = centsToUnits(policy.amount);
    if (committed > limit || (centsToUnits(reservation.amountCents) === 0n && committed >= limit))
      return "Available budget is reserved by unfinished runs";
  }
  return null;
}

const RESERVATION_RUN_COLUMNS = {
  id: heartbeatRuns.id,
  companyId: heartbeatRuns.companyId,
  agentId: heartbeatRuns.agentId,
  nativeIssueId: heartbeatRuns.nativeIssueId,
  status: heartbeatRuns.status,
  costAccountedAt: heartbeatRuns.costAccountedAt,
  resultJson: heartbeatRuns.resultJson,
  runtimeMode: heartbeatRuns.runtimeMode,
  usageJson: heartbeatRuns.usageJson,
};

/** Reserve before dispatch, under the same company lock as charges and policy
 * changes. Estimates constrain admission; they cannot cap a provider's bill.
 * A reservation survives timeouts and restarts until accounting proves closure.
 *
 * READ COMMITTED: every mutable read follows the shared admission fences, the
 * agent share lock and the run-row lock, so it sees each commit that preceded
 * those locks. Run-log appends and output progress update the run row while a
 * run prepares; a repeatable-read snapshot taken before the run lock went stale
 * on each such commit and could exhaust every retry. Exposure is one statement
 * (hold-to-ledger atomic), and the per-run unique index plus the run lock
 * fence a duplicate reservation. */
export async function reserveRunBudget(db: Db, companyId: string, runId: string, projectId: string | null, ledgerScope: Record<string, unknown> = {}, recoveryLeaseOwner?: string, agentIdHint?: string) {
  const finishLockedReservation = async (
    tx: Db,
    publications: ActivityPublication[],
    locked: {
      run: {
        id: string;
        companyId: string;
        agentId: string;
        nativeIssueId: string | null;
        status: string;
        costAccountedAt: Date | null;
        resultJson: typeof heartbeatRuns.$inferSelect.resultJson;
        runtimeMode: typeof heartbeatRuns.$inferSelect.runtimeMode;
        usageJson: typeof heartbeatRuns.$inferSelect.usageJson;
      } | undefined;
      lockedAgent: { id: string; status: string; lifecycleState: string } | undefined;
      hintAgentId: string | undefined;
      existing: typeof budgetReservations.$inferSelect | undefined;
      retainedScopeRows?: RetainedBudgetScopeRows;
      preloadedCandidatePolicies?: Awaited<ReturnType<typeof buildCandidateBudgetPoliciesQuery>>;
    },
  ) => {
    const { run, existing } = locked;
    let { lockedAgent } = locked;
    if (!run) throw notFound("Run not found");
    const agentMatchedHint = run.agentId === locked.hintAgentId;
    if (!agentMatchedHint) {
      [lockedAgent] = await tx.select({ id: agents.id, status: agents.status, lifecycleState: agents.lifecycleState }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, run.agentId))).for("share");
    }
    const stopRecovery = await readClaimedNativeStopRecovery(tx, run, recoveryLeaseOwner);
    if ((run.resultJson?.cancellation || run.resultJson?.startupCancellation) && !stopRecovery) {
      if (run.runtimeMode !== "native") throw conflict(RUN_CANCELLATION_REQUESTED);
      const { NativeCancellationPendingRecoveryError } = await import("./native-runtime/native-session-executor.js");
      throw new NativeCancellationPendingRecoveryError();
    }
    if (run.costAccountedAt || !["queued", "running"].includes(run.status)) throw conflict("Run can no longer start provider work");
    if (existing) {
      const owner = recoveryLeaseOwner && run.runtimeMode === "native" && existing.state === "held"
        && existing.projectId === projectId
        && await readOwnNativeRecoveryClaimLease(tx, { companyId, runId, leaseOwner: recoveryLeaseOwner }) !== "lost";
      const keepRecoveryClaim = async () => {
        if (!await extendOwnNativeRecoveryClaimInTransaction(tx, { companyId, runId, leaseOwner: recoveryLeaseOwner! }))
          throw conflict("Native recovery no longer owns provider dispatch");
      };
      if (owner) {
        if (stopRecovery) {
          await keepRecoveryClaim();
          return { ...existing, reused: true };
        }
        const block = await budgetServiceInTransaction(tx, publications).getInvocationBlock(companyId, run.agentId, { projectId, runId, admittedRecovery: true });
        if (block) return { admissionBlockReason: block.reason };
        if (!lockedAgent || lockedAgent.lifecycleState !== "ready" || ["paused", "terminated", "pending_approval"].includes(lockedAgent.status))
          return { admissionBlockReason: "Agent is paused and cannot start new work" };
        await keepRecoveryClaim();
        return { ...existing, reused: true };
      }
      throw conflict("Provider dispatch has already reserved this run");
    }
    if (stopRecovery) throw conflict("Native Stop recovery requires the original held reservation");
    const { block, policies, observations } = await budgetServiceInTransaction(tx, publications).evaluateAdmission(
      companyId,
      run.agentId,
      {
        projectId,
        runId,
        ...(agentMatchedHint && locked.retainedScopeRows ? { retainedScopeRows: locked.retainedScopeRows } : {}),
        ...(agentMatchedHint && locked.preloadedCandidatePolicies
          ? { preloadedCandidatePolicies: locked.preloadedCandidatePolicies }
          : {}),
      },
    );
    if (block) return { admissionBlockReason: block.reason };
    if (!lockedAgent || lockedAgent.lifecycleState !== "ready" || ["paused", "terminated", "pending_approval"].includes(lockedAgent.status))
      return { admissionBlockReason: "Agent is paused or its lifecycle is not ready for new work" };
    const amount = policies.reduce((max, policy) => { const next = centsToUnits(policy.reservationCents); return next > max ? next : max; }, 0n);
    for (const [index, policy] of policies.entries()) {
      const observed = observations[index];
      const committed = centsToUnits(observed.ledgerCents) + centsToUnits(observed.effectiveHeldCents);
      const limit = centsToUnits(policy.amount);
      if (committed >= limit || committed + amount > limit) return { admissionBlockReason: "Available budget is reserved by unfinished runs" };
    }
    const [[reservation]] = await Promise.all([
      tx.insert(budgetReservations).values({
        companyId,
        runId,
        agentId: run.agentId,
        projectId,
        amountCents: unitsToCents(amount),
        providerStartedAt: new Date(),
      }).returning(),
      tx.update(heartbeatRuns).set({
        costAccountingPending: true,
        usageJson: sql`coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || ${JSON.stringify({ accountingReceiptReady: false, ledgerScope: { ...(run.usageJson?.ledgerScope as object ?? {}), ...ledgerScope, projectId } })}::jsonb`,
      }).where(eq(heartbeatRuns.id, runId)),
      queueBudgetEvaluation(tx, { companyId, agentId: run.agentId, projectId }),
    ]);
    if (recoveryLeaseOwner && !await extendOwnNativeRecoveryClaimInTransaction(tx, { companyId, runId, leaseOwner: recoveryLeaseOwner }))
      throw conflict("Native recovery no longer owns provider dispatch");
    return {
      ...reservation,
      reused: false,
    };
  };

  const result = await withBudgetSpan("budget.admission.reserve", async () => {
    if (agentIdHint && !recoveryLeaseOwner) {
      const fastReserved = await trySingleCteReserveRunBudget(
        db,
        companyId,
        runId,
        projectId,
        ledgerScope,
        agentIdHint,
      );
      if (fastReserved) return fastReserved;
    }
    return agentIdHint && !recoveryLeaseOwner
      ? withPipelinedCompanyLockAccountingTransaction(
          db,
          companyId,
          async (tx) => {
            // Acquire company/project/agent share locks + run update lock first in
            // strict lock order (`companies -> projects -> agents -> heartbeat_runs`),
            // then read existing reservations and candidate policies in a fresh
            // post-lock statement snapshot so an overlapping policy publication sees
            // its newly committed `reservationCents`.
            const [companyRows, projectRows, agentRows, runRows] = await Promise.all([
              tx.select({ id: companies.id, ...companyScopeFields }).from(companies).where(eq(companies.id, companyId)).for("share"),
              projectId
                ? tx.select({ id: projects.id, ...projectScopeFields }).from(projects)
                    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId))).for("share")
                : Promise.resolve(null),
              tx.select({ id: agents.id, lifecycleState: agents.lifecycleState, ...agentScopeFields }).from(agents)
                .where(and(eq(agents.companyId, companyId), eq(agents.id, agentIdHint))).for("share"),
              tx.select(RESERVATION_RUN_COLUMNS).from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId))).for("update"),
            ]);
            const [existingRows, candidatePolicies] = await Promise.all([
              tx.select().from(budgetReservations)
                .where(and(eq(budgetReservations.companyId, companyId), eq(budgetReservations.runId, runId))),
              buildCandidateBudgetPoliciesQuery(tx, companyId, agentIdHint, projectId),
            ]);
            return {
              company: companyRows[0] ?? null,
              project: projectRows?.[0] ?? null,
              agent: agentRows[0] ?? null,
              run: runRows[0],
              existing: existingRows[0],
              candidatePolicies,
            };
          },
          async (tx, locks, publications) => {
            if (projectId && !locks.project) throw notFound("Budget project not found");
            const retainedScopeRows: RetainedBudgetScopeRows = {
              company: locks.company,
              ...(locks.agent ? { agent: locks.agent } : {}),
              ...(locks.project ? { project: locks.project } : {}),
            };
            return finishLockedReservation(tx, publications, {
              run: locks.run,
              lockedAgent: locks.agent ?? undefined,
              hintAgentId: agentIdHint,
              existing: locks.existing,
              retainedScopeRows,
              preloadedCandidatePolicies: locks.candidatePolicies,
            });
          },
          { isolationLevel: "read committed" },
        )
      : withOperationAccountingTransaction(db, companyId, async (tx, publications) => {
          let hintAgentId = agentIdHint;
          await lockBudgetAdmissionControls(tx, companyId, projectId);
          if (!hintAgentId) {
            const [hint] = await tx.select({ agentId: heartbeatRuns.agentId }).from(heartbeatRuns)
              .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)));
            if (!hint) throw notFound("Run not found");
            hintAgentId = hint.agentId;
          }
          const [lockedAgent] = await tx.select({ id: agents.id, status: agents.status, lifecycleState: agents.lifecycleState }).from(agents)
            .where(and(eq(agents.companyId, companyId), eq(agents.id, hintAgentId))).for("share");
          await lockRunBudgetRecoveryOwnerInTransaction(tx, companyId, runId, recoveryLeaseOwner);
          const [runRows, existingRows] = await Promise.all([
            tx.select(RESERVATION_RUN_COLUMNS).from(heartbeatRuns)
              .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId))).for("update"),
            tx.select().from(budgetReservations).where(and(eq(budgetReservations.companyId, companyId), eq(budgetReservations.runId, runId))),
          ]);
          return finishLockedReservation(tx, publications, {
            run: runRows[0],
            lockedAgent,
            hintAgentId,
            existing: existingRows[0],
          });
        }, { isolationLevel: "read committed" });
  });
  if (!("admissionBlockReason" in result) && result.agentId) {
    rememberBudgetReservationScopeHint(companyId, runId, result.agentId, result.projectId ?? null);
  }
  // Commit required block/resume transitions even when dispatch is denied.
  // Throwing inside the transaction would discard those durable obligations.
  if ("admissionBlockReason" in result) throw conflict(result.admissionBlockReason ?? "Budget admission blocked");
  return result;
}
