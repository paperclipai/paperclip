import { randomUUID } from "node:crypto";
import { and, eq, is, sql } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import { accountingDb, agents, budgetPolicies, budgetReservations, companies, heartbeatRuns, nativeRunFinalizations, projects, type Db } from "@paperclipai/db";
import { centsToUnits, unitsToCents } from "@paperclipai/shared";
import { conflict, HttpError, notFound } from "../errors.js";
import { withOperationAccountingTransaction, withPipelinedCompanyLockAccountingTransaction } from "./accounting-transaction.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { lockBudgetAdmissionControls } from "./budget-admission-controls.js";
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
    return { ...reservation, reused: false };
  };

  const result = await withBudgetSpan("budget.admission.reserve", async () => {
    const canTrySingleCteReserve =
      Boolean(agentIdHint) &&
      !recoveryLeaseOwner &&
      !is(db, PgTransaction) &&
      typeof db.execute === "function" &&
      typeof (db as { $client?: unknown }).$client === "function" &&
      !(
        typeof (db as { transaction?: unknown }).transaction === "function" &&
        "mock" in (db as unknown as { transaction: object }).transaction
      );
    if (canTrySingleCteReserve) {
      const targetDb = accountingDb(db);
      const reservationId = randomUUID();
      const now = new Date();
      const nowIso = now.toISOString();
      const zeroAmountCents = unitsToCents(0n);
      const ledgerScopePatch = JSON.stringify({ ...ledgerScope, projectId });
      const cteRows = (await targetDb.execute(sql`
        WITH locked_company AS (
          SELECT ${companies.id} AS id
          FROM ${companies}
          WHERE ${companies.id} = ${companyId}
            AND ${companies.status} = 'active'
            AND ${companies.pausedAt} IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM ${budgetPolicies}
              WHERE ${budgetPolicies.companyId} = ${companyId}
                AND ${budgetPolicies.isActive} = true
                AND ${budgetPolicies.hardStopEnabled} = true
                AND ${budgetPolicies.metric} = 'billed_cents'
                AND ${budgetPolicies.amount} > 0
            )
          FOR SHARE
        ),
        locked_project AS (
          ${
            projectId
              ? sql`SELECT ${projects.id} AS id
                    FROM ${projects}
                    WHERE ${projects.id} = ${projectId}
                      AND ${projects.companyId} = ${companyId}
                      AND ${projects.pausedAt} IS NULL
                      AND EXISTS (SELECT 1 FROM locked_company)
                    FOR SHARE`
              : sql`SELECT 1 AS id WHERE EXISTS (SELECT 1 FROM locked_company)`
          }
        ),
        locked_agent AS (
          SELECT ${agents.id} AS id
          FROM ${agents}
          WHERE ${agents.id} = ${agentIdHint!}
            AND ${agents.companyId} = ${companyId}
            AND ${agents.lifecycleState} = 'ready'
            AND ${agents.status} NOT IN ('paused', 'terminated', 'pending_approval')
            AND coalesce(${agents.lifecycleHolds}, '[]'::jsonb) = '[]'::jsonb
            AND EXISTS (SELECT 1 FROM locked_project)
          FOR SHARE
        ),
        locked_run AS (
          SELECT ${heartbeatRuns.id} AS id
          FROM ${heartbeatRuns}
          WHERE ${heartbeatRuns.id} = ${runId}
            AND ${heartbeatRuns.companyId} = ${companyId}
            AND ${heartbeatRuns.agentId} = ${agentIdHint!}
            AND ${heartbeatRuns.status} IN ('queued', 'running')
            AND ${heartbeatRuns.costAccountedAt} IS NULL
            AND coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) -> 'cancellation' IS NULL
            AND coalesce(${heartbeatRuns.resultJson}, '{}'::jsonb) -> 'startupCancellation' IS NULL
            AND NOT EXISTS (
              SELECT 1
              FROM ${budgetReservations}
              WHERE ${budgetReservations.companyId} = ${companyId}
                AND ${budgetReservations.runId} = ${runId}
            )
            AND EXISTS (SELECT 1 FROM locked_agent)
          FOR UPDATE
        ),
        inserted_res AS (
          INSERT INTO ${budgetReservations} (
            id, company_id, run_id, agent_id, project_id, amount_cents, state, provider_started_at, created_at
          )
          SELECT
            ${reservationId}::uuid,
            ${companyId}::uuid,
            ${runId}::uuid,
            ${agentIdHint!}::uuid,
            ${projectId ? sql`${projectId}::uuid` : sql`NULL::uuid`},
            ${zeroAmountCents}::numeric,
            'held',
            ${nowIso}::timestamptz,
            ${nowIso}::timestamptz
          FROM locked_run
          ON CONFLICT (company_id, run_id) DO NOTHING
          RETURNING id
        )
        UPDATE ${heartbeatRuns}
        SET
          cost_accounting_pending = true,
          usage_json = jsonb_set(
            coalesce(${heartbeatRuns.usageJson}, '{}'::jsonb) || '{"accountingReceiptReady":false}'::jsonb,
            '{ledgerScope}',
            coalesce(${heartbeatRuns.usageJson} -> 'ledgerScope', '{}'::jsonb) || ${ledgerScopePatch}::jsonb
          )
        FROM locked_run, inserted_res
        WHERE ${heartbeatRuns.id} = locked_run.id
        RETURNING inserted_res.id AS reservation_id
      `)) as unknown as Array<{ reservation_id: string }>;
      if (Array.isArray(cteRows) && cteRows.length === 1) {
        return {
          id: reservationId,
          companyId,
          runId,
          promptInjectionInvocationId: null,
          decisionInvocationId: null,
          fastResponseRequestId: null,
          responsibilitySummaryInvocationId: null,
          agentId: agentIdHint!,
          projectId,
          amountCents: zeroAmountCents,
          state: "held",
          providerStartedAt: now,
          settledAt: null,
          createdAt: now,
          reused: false,
        };
      }
    }
    return agentIdHint && !recoveryLeaseOwner
      ? withPipelinedCompanyLockAccountingTransaction(
          db,
          companyId,
          async (tx) => {
            // Pipeline company existence/share lock + project/agent share locks +
            // run update lock + existing reservation + candidate policies in one
            // single round-trip wave in strict lock order:
            // companies -> projects -> agents -> heartbeat_runs.
            const [companyRows, projectRows, agentRows, runRows, existingRows, candidatePolicies] = await Promise.all([
              tx.select({ id: companies.id, ...companyScopeFields }).from(companies).where(eq(companies.id, companyId)).for("share"),
              projectId
                ? tx.select({ id: projects.id, ...projectScopeFields }).from(projects)
                    .where(and(eq(projects.id, projectId), eq(projects.companyId, companyId))).for("share")
                : Promise.resolve(null),
              tx.select({ id: agents.id, lifecycleState: agents.lifecycleState, ...agentScopeFields }).from(agents)
                .where(and(eq(agents.companyId, companyId), eq(agents.id, agentIdHint))).for("share"),
              tx.select(RESERVATION_RUN_COLUMNS).from(heartbeatRuns)
                .where(and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId))).for("update"),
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
