import { markBudgetCancelledWorkForResume } from "./budget-resume-continuation.js";
import { notifyMuseContactVerification } from "../modules/external-agents/index.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyStatusCardIssueChange } from "./status-card-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyAttentionRetentionWork, notifyCompanyRetentionWork } from "./retention-work-notifications.js";
import { addCents, compareCents, normalizeCents } from "@paperclipai/shared";
import { and, desc, eq, inArray, sql, or, isNull } from "drizzle-orm";
import type { Db } from "@paperclipai/db";

import {
  agents,
  approvals,
  budgetEvaluationWork,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  budgetRunAttempts,
  companies,
  costEvents,
  heartbeatRuns,
  projects,
} from "@paperclipai/db";
import type {
  BudgetIncident,
  BudgetIncidentResolutionInput,
  BudgetMetric,
  BudgetOverview,
  BudgetRunAttemptOutcome,
  BudgetRunAttemptTrigger,
  PauseReason,
  BudgetPolicy,
  BudgetPolicySummary,
  BudgetPolicyUpsertInput,
  BudgetScopeType,
  BudgetThresholdType,
  BudgetWindowKind,
} from "@paperclipai/shared";
import { HttpError, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { withAccountingReadSnapshot, withAccountingTransaction, withOperationAccountingTransaction } from "./accounting-transaction.js";
import { logActivity, type LogActivityInput, type ActivityPublication } from "./activity-log.js";
import { computeObservedSpend, computeObservedSpends, rollingWindowDurationMs, type ObservedSpend } from "./budget-exposure.js";
import { notifyDeliveryWork, DELIVERY_QUEUES } from "./delivery-work-notifications.js";
import { listPendingBudgetCancellationScopes } from "./heartbeat/budget-cancellation.js";
import { withBudgetSpan } from "./budget-tracing.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
export { computeObservedSpend, computeObservedSpends } from "./budget-exposure.js";
export type { BudgetExposure } from "./budget-exposure.js";

type ScopeRecord = {
  companyId: string;
  name: string;
  paused: boolean;
  pauseReason: PauseReason | null;
  budgetHeld: boolean;
};

export type InvocationBlockCause = "company_paused" | "budget_exhausted";

type PolicyRow = typeof budgetPolicies.$inferSelect;
type IncidentRow = typeof budgetIncidents.$inferSelect;
const overviewExposureBatchSize = 16;

export type BudgetEnforcementScope = {
  companyId: string;
  scopeType: BudgetScopeType;
  scopeId: string;
  /** Snapshot taken under the company lock, before a later budget grant can admit new work. */
  createdBefore?: Date;
  /** Revalidated at the durable cancellation write, under the admission lock. */
  enforcement?: { policyId: string; version: number };
};

export type BudgetServiceHooks = {
  cancelWorkForScope?: (scope: BudgetEnforcementScope) => Promise<void>;
  /** Deliver budget-resume continuations; the enforcement worker calls it after Stop delivery. */
  deliverResumeContinuations?: () => Promise<void>;
};

export type BudgetDashboardCounts = {
  activeIncidents: number;
  pendingApprovalCount: number;
  pausedAgentCount: number;
  pausedProjectCount: number;
};

export function classifyRunAttemptTrigger(input: {
  invocationSource?: string | null;
  triggerDetail?: string | null;
  isRetry?: boolean;
}): BudgetRunAttemptTrigger {
  if (input.isRetry) return "retried";
  const detail = (input.triggerDetail ?? "").toLowerCase();
  const source = (input.invocationSource ?? "").toLowerCase();
  if (detail.includes("retry") || source.includes("retry")) return "retried";
  if (detail.includes("webhook") || source === "webhook") return "webhook";
  if (source === "timer" || detail.includes("schedule") || detail.includes("routine") || detail.includes("cron")) {
    return "scheduled";
  }
  if (source === "assignment" || source === "automation" || detail.includes("delegat")) {
    return "delegated";
  }
  return "manual";
}

export type RunAttemptRecordInput = {
  agentId: string | null;
  projectId?: string | null;
  heartbeatRunId?: string | null;
  triggerKind: BudgetRunAttemptTrigger;
  outcome?: BudgetRunAttemptOutcome;
  attemptedAt?: Date;
};

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  const start = new Date(Date.UTC(year, month, 1, 0, 0, 0, 0));
  const end = new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0));
  return { start, end };
}

function resolveWindow(windowKind: BudgetWindowKind, now = new Date()) {
  if (windowKind === "lifetime") {
    return {
      start: new Date(Date.UTC(1970, 0, 1, 0, 0, 0, 0)),
      end: new Date(Date.UTC(9999, 0, 1, 0, 0, 0, 0)),
    };
  }
  return currentUtcMonthWindow(now);
}

function budgetStatusFromObserved(
  observedAmount: string,
  amount: number,
  warnPercent: number,
): BudgetPolicySummary["status"] {
  if (amount <= 0) return "ok";
  if (compareCents(observedAmount, amount) >= 0) return "hard_stop";
  if (compareCents(observedAmount, Math.ceil((amount * warnPercent) / 100)) >= 0) return "warning";
  return "ok";
}

function normalizeScopeName(scopeType: BudgetScopeType, name: string) {
  if (scopeType === "company") return name;
  return name.trim().length > 0 ? name : scopeType;
}

const companyScopeFields = {
  companyId: companies.id, name: companies.name, status: companies.status,
  pauseReason: companies.pauseReason, pausedAt: companies.pausedAt,
};
const agentScopeFields = {
  companyId: agents.companyId, name: agents.name, status: agents.status,
  pauseReason: agents.pauseReason, lifecycleHolds: agents.lifecycleHolds,
};
const projectScopeFields = {
  companyId: projects.companyId, name: projects.name,
  pauseReason: projects.pauseReason, pausedAt: projects.pausedAt,
};

function companyScopeRecord(row: Pick<typeof companies.$inferSelect, Exclude<keyof typeof companyScopeFields, "companyId">> & { companyId: string }): ScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: row.status === "paused" || Boolean(row.pausedAt),
    pauseReason: row.pauseReason as ScopeRecord["pauseReason"],
    budgetHeld: row.pauseReason === "budget",
  };
}

function agentScopeRecord(row: Pick<typeof agents.$inferSelect, keyof typeof agentScopeFields>): ScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: row.status === "paused",
    pauseReason: row.pauseReason as ScopeRecord["pauseReason"],
    budgetHeld: row.lifecycleHolds.includes("budget"),
  };
}

function projectScopeRecord(row: Pick<typeof projects.$inferSelect, keyof typeof projectScopeFields>): ScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: Boolean(row.pausedAt),
    pauseReason: row.pauseReason as ScopeRecord["pauseReason"],
    budgetHeld: row.pauseReason === "budget",
  };
}

async function findScopeRecord(db: Db, scopeType: BudgetScopeType, scopeId: string): Promise<ScopeRecord | undefined> {
  if (scopeType === "company") {
    const [row] = await db.select(companyScopeFields).from(companies).where(eq(companies.id, scopeId));
    return row && companyScopeRecord(row);
  }
  if (scopeType === "agent") {
    const [row] = await db.select(agentScopeFields).from(agents).where(eq(agents.id, scopeId));
    return row && agentScopeRecord(row);
  }
  const [row] = await db.select(projectScopeFields).from(projects).where(eq(projects.id, scopeId));
  return row && projectScopeRecord(row);
}

async function resolveScopeRecord(db: Db, scopeType: BudgetScopeType, scopeId: string): Promise<ScopeRecord> {
  const scope = await findScopeRecord(db, scopeType, scopeId);
  if (!scope) throw missingBudgetScope(scopeType);
  return scope;
}

function missingBudgetScope(scopeType: BudgetScopeType) {
  if (scopeType === "company") return notFound("Company not found");
  return notFound(scopeType === "agent" ? "Agent not found" : "Project not found");
}

function summaryScopeRecord(companyId: string, scopeType: BudgetScopeType, scope: ScopeRecord | undefined): ScopeRecord {
  if (scope) {
    if (scope.companyId !== companyId) throw notFound("Budget scope not found");
    return scope;
  }
  if (scopeType !== "agent" && scopeType !== "project") throw missingBudgetScope(scopeType);
  return { companyId, name: scopeType === "agent" ? "Deleted agent" : "Deleted project",
    paused: false, pauseReason: null, budgetHeld: false };
}

async function resolveSummaryScopeRecord(db: Db, companyId: string, scopeType: BudgetScopeType, scopeId: string): Promise<ScopeRecord> {
  return summaryScopeRecord(companyId, scopeType, await findScopeRecord(db, scopeType, scopeId));
}

const joinedScopeFields = { company: companyScopeFields, agent: agentScopeFields, project: projectScopeFields };

function joinedSummaryScope(row: { companyId: string; scopeType: string }, joined: {
  company: Parameters<typeof companyScopeRecord>[0] | null;
  agent: Parameters<typeof agentScopeRecord>[0] | null;
  project: Parameters<typeof projectScopeRecord>[0] | null;
}): ScopeRecord {
  const scope = joined.company ? companyScopeRecord(joined.company)
    : joined.agent ? agentScopeRecord(joined.agent)
    : joined.project ? projectScopeRecord(joined.project)
    : undefined;
  return summaryScopeRecord(row.companyId, row.scopeType as BudgetScopeType, scope);
}

/** The display name of a budget scope, as budget incidents show it. */
export async function budgetScopeName(db: Db, scopeType: BudgetScopeType, scopeId: string): Promise<string> {
  const scope = await resolveScopeRecord(db, scopeType, scopeId);
  return normalizeScopeName(scopeType, scope.name);
}

/** Filter in PostgreSQL so one run never loads unrelated agents' policies. */
export function budgetPoliciesForRun(companyId: string, agentId: string | null, projectId: string | null) {
  return or(
    and(eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, companyId)),
    agentId ? and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, agentId)) : undefined,
    projectId ? and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, projectId)) : undefined,
  );
}

/** `runId` names the run being admitted, so its own pending accounting never holds it. */
type AdmissionContext = { issueId?: string | null; projectId?: string | null; runId?: string | null;
  /** The caller continues work that was already admitted: a validated
   * recovery owner, or a running run's own tool mutations. It reuses its
   * original reservation, so other runs' holds filling the budget never
   * refuse it. Hard stops and pauses still apply. */
  admittedRecovery?: boolean };

async function readAdmissionScopes(db: Db, companyId: string, agentId: string | null, context?: AdmissionContext) {
  const scopes: Array<{ scopeType: BudgetScopeType; scopeId: string }> = [
    { scopeType: "company", scopeId: companyId }, ...(agentId ? [{ scopeType: "agent" as const, scopeId: agentId }] : []),
    ...(context?.projectId ? [{ scopeType: "project" as const, scopeId: context.projectId }] : []),
  ];
  const records = await Promise.all(scopes.map(scope => resolveScopeRecord(db, scope.scopeType, scope.scopeId)));
  if (records.some(scope => scope.companyId !== companyId)) throw notFound("Budget scope not found");
  const policies = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.companyId, companyId),
    budgetPoliciesForRun(companyId, agentId, context?.projectId ?? null)));
  return { scopes, records, policies };
}

function scopePauseBlock(scopeType: BudgetScopeType, scopeId: string, scope: ScopeRecord, hasPolicies: boolean) {
  const cause: InvocationBlockCause = scopeType === "company" && scope.paused ? "company_paused" : "budget_exhausted";
  if (scopeType !== "agent" && scope.paused && scope.pauseReason !== "budget") {
    return { scopeType, scopeId, scopeName: scope.name, cause, reason: `${scopeType === "company" ? "Company" : "Project"} is paused and cannot start new work.` };
  }
  if (scope.paused && scope.pauseReason === "budget" && !hasPolicies) {
    return { scopeType, scopeId, scopeName: scope.name, cause, reason: "Budget pause requires a policy or an explicit operator resume." };
  }
  return null;
}

function unpricedUsageBlocks(policy: PolicyRow, observed: ObservedSpend) {
  return policy.unpricedUsagePolicy !== "allow"
    && (observed.unpricedEventCount > 0 || observed.unknownBrowserRunCount > 0);
}

function shouldResolveSoftIncident(policy: PolicyRow, observed: ObservedSpend) {
  return !policy.isActive || !policy.notifyEnabled
    || compareCents(observed.totalExact, Math.ceil(policy.amount * policy.warnPercent / 100)) < 0;
}

/** Spend reached the limit, or the operator blocks unpriced usage. Only this
 * opens a hard-stop incident, pauses a scope, or stops running work. */
function hardStopReached(policy: PolicyRow, observed: Awaited<ReturnType<typeof computeObservedSpend>>) {
  if (!policy.isActive || !policy.hardStopEnabled || policy.amount <= 0) return false;
  return compareCents(observed.totalExact, policy.amount) >= 0 || unpricedUsageBlocks(policy, observed);
}

export async function policyBlocks(db: Db, policy: PolicyRow) {
  if (!policy.isActive || !policy.hardStopEnabled || policy.amount <= 0) return false;
  return hardStopReached(policy, await computeObservedSpend(db, policy));
}

/** Supplemental handoff check after authoritative accounting admission commits.
 * Read only: the caller can hold issue/run ownership, so this must never take
 * the company lock, reconcile holds, or deliver effects. A later concurrent
 * charge targets already-admitted work through the normal durable Stop path. */
export async function recheckAdmittedRunBudgetReadOnly(db: Db, input: {
  companyId: string; agentId: string; runId: string; projectId: string | null; reservationId: string;
  /** See AdmissionContext.admittedRecovery. */
  admittedRecovery?: boolean;
}): Promise<string | null> {
  return withBudgetSpan("budget.admission.evaluate", async () => {
    const [reservation] = await db.select({ amountCents: budgetReservations.amountCents }).from(budgetReservations).where(and(
      eq(budgetReservations.id, input.reservationId), eq(budgetReservations.companyId, input.companyId),
      eq(budgetReservations.runId, input.runId), eq(budgetReservations.agentId, input.agentId),
      sql`${budgetReservations.projectId} is not distinct from ${input.projectId}::uuid`,
      eq(budgetReservations.state, "held"),
    ));
    if (!reservation) return "Provider dispatch no longer owns a held budget reservation";
    const policies = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.companyId, input.companyId),
      eq(budgetPolicies.isActive, true), eq(budgetPolicies.hardStopEnabled, true), eq(budgetPolicies.metric, "billed_cents"),
      sql`${budgetPolicies.amount} > 0`, budgetPoliciesForRun(input.companyId, input.agentId, input.projectId)));
    const observations = await computeObservedSpends(db, policies);
    for (const [index, policy] of policies.entries()) {
      const observed = observations[index];
      if (hardStopReached(policy, observed)) return "Applicable budget no longer permits provider work";
      // An owned recovery reuses the hold reserveRunBudget already admitted;
      // other runs' holds filling the budget must not refuse it.
      if (input.admittedRecovery) continue;
      const capacity = compareCents(addCents(observed.ledgerCents, observed.effectiveHeldCents), policy.amount);
      if (capacity > 0 || (compareCents(reservation.amountCents, 0) === 0 && capacity >= 0))
        return "Available budget is reserved by unfinished runs";
    }
    return null;
  });
}

function buildApprovalPayload(input: {
  policy: PolicyRow;
  scopeName: string;
  thresholdType: BudgetThresholdType;
  amountObserved: number;
  amountObservedExact: string;
  windowStart: Date;
  windowEnd: Date;
}) {
  return {
    scopeType: input.policy.scopeType,
    scopeId: input.policy.scopeId,
    scopeName: input.scopeName,
    metric: input.policy.metric,
    windowKind: input.policy.windowKind,
    thresholdType: input.thresholdType,
    budgetAmount: input.policy.amount,
    observedAmount: input.amountObserved,
    observedAmountExact: input.amountObservedExact,
    warnPercent: input.policy.warnPercent,
    windowStart: input.windowStart.toISOString(),
    windowEnd: input.windowEnd.toISOString(),
    policyId: input.policy.id,
    guidance: "Resolve pending or unpriced accounting, raise the budget, or keep the scope paused.",
  };
}

async function markApprovalStatus(
  db: Db,
  approvalId: string | null,
  status: "approved" | "rejected",
  decisionNote: string | null | undefined,
  decidedByUserId: string,
) {
  if (!approvalId) return;
  const [approval] = await db.select({ companyId: approvals.companyId }).from(approvals).where(eq(approvals.id, approvalId));
  if (!approval) return;
  await notifyApprovalWork(db, approval.companyId, { approvalId });
  await db
    .update(approvals)
    .set({
      status,
      decisionNote: decisionNote ?? null,
      decidedByUserId,
      decidedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(approvals.id, approvalId));
}

/** Owner transactions read eligibility or append work. Only the fenced worker
 * and explicit policy edits evaluate and publish aggregate transitions. */
export function budgetServiceInTransaction(db: Db, publications: ActivityPublication[] = [],
  options: { evaluate?: boolean; now?: Date } = {}) {
  const now = options.now ?? new Date();
  const recordActivity = (input: LogActivityInput) => logActivity(db, input, publications);
  async function pauseScopeForBudget(policy: PolicyRow) {
    const now = new Date();
    if (policy.scopeType === "agent") {
      const { applyAgentBudgetHoldInTransaction } = await import("./agent-lifecycle.js");
      await applyAgentBudgetHoldInTransaction(db, policy.companyId, policy.scopeId, true, publications);
      return;
    }

    if (policy.scopeType === "project") {
      // Admission rechecks the same hard stop. Lock current eligibility before
      // publishing intent so a no-op pause cannot reactivate its own receipts.
      const [project] = await db.select({ pausedAt: projects.pausedAt }).from(projects)
        .where(and(eq(projects.id, policy.scopeId), eq(projects.companyId, policy.companyId))).for("update");
      if (!project || project.pausedAt !== null) return;
      await notifyRunDispatch(db, { companyId: policy.companyId });
      await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
      await db
        .update(projects)
        .set({
          pauseReason: "budget",
          pausedAt: now,
          updatedAt: now,
        })
        .where(and(eq(projects.id, policy.scopeId), eq(projects.companyId, policy.companyId), isNull(projects.pausedAt)));
      return;
    }

    const scope = await resolveScopeRecord(db, "company", policy.scopeId);
    if (scope.paused) return;
    await notifyRunDispatch(db, { companyId: policy.companyId });
    await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
    await notifyCompanyRetentionWork(db, policy.companyId);
    await notifyStatusCardIssueChange(db, policy.companyId);
    await notifyExternalObjectRefresh(db, policy.companyId);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.agentTimers);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.routineSchedules);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.issueMonitors);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.agentLifecycle, policy.companyId);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.skillSourceSync);
    await db
      .update(companies)
      .set({
        status: "paused",
        pauseReason: "budget",
        pausedAt: now,
        updatedAt: now,
      })
      .where(and(eq(companies.id, policy.scopeId), eq(companies.status, "active")));
  }

  async function pauseAndCancelScopeForBudget(policy: PolicyRow, requestCancellation = true) {
    await pauseScopeForBudget(policy);
    if (!requestCancellation) return;
    // A pending generation already covers all admitted work in this scope.
    // Rechecks must not invalidate a worker that is delivering that intent.
    await notifyDeliveryWork(db, DELIVERY_QUEUES.budgetEnforcement, policy.companyId);
    await db.update(budgetPolicies).set({
      enforcementVersion: sql`case when ${budgetPolicies.enforcementVersion} > ${budgetPolicies.enforcementDeliveredVersion}
        then ${budgetPolicies.enforcementVersion} else ${budgetPolicies.enforcementVersion} + 1 end`,
      updatedAt: sql`case when ${budgetPolicies.enforcementVersion} > ${budgetPolicies.enforcementDeliveredVersion}
        then ${budgetPolicies.updatedAt} else now() end`,
    }).where(eq(budgetPolicies.id, policy.id));
  }

  async function resumeScopeFromBudget(policy: PolicyRow) {
    const policies = await db.select().from(budgetPolicies).where(and(
      eq(budgetPolicies.companyId, policy.companyId), eq(budgetPolicies.scopeType, policy.scopeType),
      eq(budgetPolicies.scopeId, policy.scopeId), eq(budgetPolicies.isActive, true), eq(budgetPolicies.hardStopEnabled, true),
    ));
    const observations = await computeObservedSpends(db, policies, now);
    if (policies.some((candidate, index) => hardStopReached(candidate, observations[index]))) return;
    // Lifting a budget pause is a hold-release event for deferred work intents.
    await promoteDeferredWorkIntents(db, { companyId: policy.companyId, trigger: "pause_lifted" });
    if (policy.scopeType === "agent") {
      const { applyAgentBudgetHoldInTransaction } = await import("./agent-lifecycle.js");
      await applyAgentBudgetHoldInTransaction(db, policy.companyId, policy.scopeId, false, publications);
      return;
    }

    if (policy.scopeType === "project") {
      await notifyRunDispatch(db, { companyId: policy.companyId, everyTask: true });
      await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
      await db
        .update(projects)
        .set({
          pauseReason: null,
          pausedAt: null,
          updatedAt: now,
        })
        .where(and(eq(projects.id, policy.scopeId), eq(projects.pauseReason, "budget")));
      return;
    }

    await notifyDeliveryWork(db, DELIVERY_QUEUES.skillSourceSync);
    const scope = await resolveScopeRecord(db, "company", policy.scopeId);
    if (scope.pauseReason !== "budget") return;
    await notifyMuseContactVerification(db,{companyId:policy.companyId});
    await notifyRunDispatch(db, { companyId: policy.companyId, everyTask: true });
    await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
    await notifyCompanyRetentionWork(db, policy.companyId);
    await notifyStatusCardIssueChange(db, policy.companyId);
    await notifyExternalObjectRefresh(db, policy.companyId);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.agentTimers);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.routineSchedules);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.issueMonitors);
    await notifyDeliveryWork(db, DELIVERY_QUEUES.agentLifecycle, policy.companyId);
    await db
      .update(companies)
      .set({
        status: "active",
        pauseReason: null,
        pausedAt: null,
        updatedAt: now,
      })
      .where(and(eq(companies.id, policy.scopeId), eq(companies.status, "paused"), eq(companies.pauseReason, "budget")));
  }

  async function getPolicyRow(policyId: string) {
    const policy = await db
      .select()
      .from(budgetPolicies)
      .where(eq(budgetPolicies.id, policyId))
      .then((rows) => rows[0] ?? null);
    if (!policy) throw notFound("Budget policy not found");
    return policy;
  }

  async function listPolicyRows(companyId: string) {
    return db
      .select()
      .from(budgetPolicies)
      .where(eq(budgetPolicies.companyId, companyId))
      .orderBy(desc(budgetPolicies.updatedAt));
  }

  function buildPolicySummary(policy: PolicyRow, scope: ScopeRecord, observed: ObservedSpend): BudgetPolicySummary {
    const { total: observedAmount, totalExact: observedAmountExact, unpricedEventCount, pendingRunCount } = observed;
    const { windowStart: start, windowEnd: end } = observed;
    const amount = policy.isActive ? policy.amount : 0;
    const utilizationPercent =
      amount > 0 ? Number(((observedAmount / amount) * 100).toFixed(2)) : 0;
    return {
      policyId: policy.id,
      companyId: policy.companyId,
      scopeType: policy.scopeType as BudgetScopeType,
      scopeId: policy.scopeId,
      scopeName: normalizeScopeName(policy.scopeType as BudgetScopeType, scope.name),
      metric: policy.metric as BudgetMetric,
      windowKind: policy.windowKind as BudgetWindowKind,
      amount,
      observedAmount,
      observedAmountExact,
      reservationCents: policy.reservationCents,
      unpricedEventCount,
      pendingRunCount,
      unpricedUsageBlocked: unpricedUsageBlocks(policy, observed),
      ...(policy.metric === "attempted_runs"
        ? {
            attemptBreakdown: observed.attemptBreakdown,
            oldestAttemptExpiresAt: observed.oldestAttemptExpiresAt ?? null,
          }
        : {}),
      unpricedUsagePolicy: policy.unpricedUsagePolicy as "block" | "allow",
      remainingAmount: amount > 0 ? Math.max(0, amount - observedAmount) : 0,
      utilizationPercent,
      warnPercent: policy.warnPercent,
      hardStopEnabled: policy.hardStopEnabled,
      notifyEnabled: policy.notifyEnabled,
      isActive: policy.isActive,
      status: hardStopReached(policy, observed) ? "hard_stop" : policy.isActive
        ? budgetStatusFromObserved(observedAmountExact, amount, policy.warnPercent)
        : "ok",
      paused: scope.paused,
      pauseReason: scope.pauseReason,
      windowStart: start,
      windowEnd: end,
    };
  }

  async function createIncidentIfNeeded(
    policy: PolicyRow,
    thresholdType: BudgetThresholdType,
    observed: Awaited<ReturnType<typeof computeObservedSpend>>,
  ) {
    const { windowStart: start, windowEnd: end } = observed;
    const isRolling = rollingWindowDurationMs(policy.windowKind) !== null;
    const existing = await db
      .select()
      .from(budgetIncidents)
      .where(
        and(
          eq(budgetIncidents.policyId, policy.id),
          isRolling ? undefined : eq(budgetIncidents.windowStart, start),
          eq(budgetIncidents.thresholdType, thresholdType),
          or(
            eq(budgetIncidents.status, "open"),
            and(
              eq(budgetIncidents.status, "dismissed"),
              eq(budgetIncidents.amountLimit, policy.amount),
              isRolling ? sql`${budgetIncidents.createdAt} >= ${start.toISOString()}::timestamptz` : undefined,
            ),
          ),
        ),
      )
      .orderBy(desc(budgetIncidents.createdAt))
      .then((rows) => rows[0] ?? null);
    if (existing) return { incident: existing, created: false };

    const { total: amountObserved, totalExact: amountObservedExact } = observed;
    const scope = await resolveScopeRecord(db, policy.scopeType as BudgetScopeType, policy.scopeId);
    const payload = buildApprovalPayload({
      policy,
      scopeName: normalizeScopeName(policy.scopeType as BudgetScopeType, scope.name),
      thresholdType,
      amountObserved,
      amountObservedExact,
      windowStart: start,
      windowEnd: end,
    });

    await notifyAttentionRetentionWork(db, { companyId: policy.companyId, sourceKind: "budget_alert" });
    if (thresholdType === "hard") await notifyApprovalWork(db, policy.companyId);
    const approval = thresholdType === "hard"
      ? await db
        .insert(approvals)
        .values({
          companyId: policy.companyId,
          type: "budget_override_required",
          requestedByUserId: null,
          requestedByAgentId: null,
          status: "pending",
          payload,
        })
        .returning()
        .then((rows) => rows[0] ?? null)
      : null;

    const incident = await db
      .insert(budgetIncidents)
      .values({
        companyId: policy.companyId,
        policyId: policy.id,
        scopeType: policy.scopeType,
        scopeId: policy.scopeId,
        metric: policy.metric,
        windowKind: policy.windowKind,
        windowStart: start,
        windowEnd: end,
        thresholdType,
        amountLimit: policy.amount,
        amountObserved: sql`${amountObservedExact}::numeric`,
        status: "open",
        approvalId: approval?.id ?? null,
      })
      .returning()
      .then((rows) => rows[0] ?? null);
    return incident ? { incident, created: true } : null;
  }

  async function resolveOpenSoftIncidents(policyId: string, companyId: string) {
    await notifyAttentionRetentionWork(db, { companyId, sourceKind: "budget_alert" });
    await db
      .update(budgetIncidents)
      .set({
        status: "resolved",
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(budgetIncidents.policyId, policyId),
          eq(budgetIncidents.thresholdType, "soft"),
          eq(budgetIncidents.status, "open"),
        ),
      );
  }

  async function resolveOpenIncidentsForPolicy(
    policyId: string,
    companyId: string,
    approvalStatus: "approved" | "rejected" | null,
    decidedByUserId: string | null,
    thresholdType?: BudgetThresholdType,
  ) {
    await notifyAttentionRetentionWork(db, { companyId, sourceKind: "budget_alert" });
    const condition = and(eq(budgetIncidents.policyId, policyId), eq(budgetIncidents.status, "open"),
      thresholdType ? eq(budgetIncidents.thresholdType, thresholdType) : undefined);
    const openRows = await db
      .select()
      .from(budgetIncidents)
      .where(condition);

    await db
      .update(budgetIncidents)
      .set({
        status: "resolved",
        resolvedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(condition);

    if (!approvalStatus || !decidedByUserId) return;
    for (const row of openRows) {
      await markApprovalStatus(db, row.approvalId ?? null, approvalStatus, "Resolved via budget update", decidedByUserId);
    }
  }

  function buildIncident(row: IncidentRow, scope: ScopeRecord, approvalStatus: BudgetIncident["approvalStatus"]): BudgetIncident {
    return {
      id: row.id,
      companyId: row.companyId,
      policyId: row.policyId,
      scopeType: row.scopeType as BudgetScopeType,
      scopeId: row.scopeId,
      scopeName: normalizeScopeName(row.scopeType as BudgetScopeType, scope.name),
      metric: row.metric as BudgetMetric,
      windowKind: row.windowKind as BudgetWindowKind,
      windowStart: row.windowStart,
      windowEnd: row.windowEnd,
      thresholdType: row.thresholdType as BudgetThresholdType,
      amountLimit: row.amountLimit,
      amountObserved: row.amountObserved,
      status: row.status as BudgetIncident["status"],
      approvalId: row.approvalId ?? null,
      approvalStatus,
      resolvedAt: row.resolvedAt ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  async function listOpenIncidents(companyId: string): Promise<BudgetIncident[]> {
    const rows = await db.select({ incident: budgetIncidents, approvalStatus: approvals.status, ...joinedScopeFields })
      .from(budgetIncidents)
      .leftJoin(approvals, eq(budgetIncidents.approvalId, approvals.id))
      .leftJoin(companies, and(eq(budgetIncidents.scopeType, "company"), eq(budgetIncidents.scopeId, companies.id)))
      .leftJoin(agents, and(eq(budgetIncidents.scopeType, "agent"), eq(budgetIncidents.scopeId, agents.id)))
      .leftJoin(projects, and(eq(budgetIncidents.scopeType, "project"), eq(budgetIncidents.scopeId, projects.id)))
      .where(and(eq(budgetIncidents.companyId, companyId), eq(budgetIncidents.status, "open")))
      .orderBy(desc(budgetIncidents.createdAt));
    return rows.map(row => buildIncident(row.incident, joinedSummaryScope(row.incident, row), row.approvalStatus));
  }

  async function reconcileScope(companyId: string, scopeType: BudgetScopeType, scopeId: string,
    prepared?: { scope: ScopeRecord; policies: PolicyRow[]; observations: ObservedSpend[] }) {
    const scope = prepared?.scope ?? await resolveScopeRecord(db, scopeType, scopeId);
    if (scope.companyId !== companyId) throw notFound("Budget scope not found");
    const policies = prepared?.policies ?? await db.select().from(budgetPolicies).where(and(
      eq(budgetPolicies.companyId, companyId), eq(budgetPolicies.scopeType, scopeType), eq(budgetPolicies.scopeId, scopeId),
    ));
    const observations = prepared?.observations ?? await computeObservedSpends(db, policies, now);
    const title = scopeType === "company" ? "Company" : scopeType === "agent" ? "Agent" : "Project";
    const cause: InvocationBlockCause = scopeType === "company" && scope.paused ? "company_paused" : "budget_exhausted";
    for (const [index, policy] of policies.entries()) {
      const observed = observations[index];
      if (hardStopReached(policy, observed)) {
        await createIncidentIfNeeded(policy, "hard", observed);
        await pauseAndCancelScopeForBudget(
          policy,
          policy.metric === "attempted_runs" ? false : !scope.budgetHeld,
        );
        if (unpricedUsageBlocks(policy, observed)) {
          return { scopeType, scopeId, scopeName: scope.name, cause, reason: `${title} cannot start work because recorded usage has no reliable price.` };
        }
        return { scopeType, scopeId, scopeName: scope.name, cause, reason: scopeType === "project"
          ? "Project cannot start work because its budget hard-stop is still exceeded."
          : `${title} is paused because its budget hard-stop was reached.` };
      }
      // A closed UTC window, inactive policy, or budget raise releases only
      // budget-owned pauses. Manual pauses remain operator decisions.
      await resolveOpenIncidentsForPolicy(policy.id, policy.companyId, "approved", "budget_service", "hard");
      if (shouldResolveSoftIncident(policy, observed)) {
        await resolveOpenIncidentsForPolicy(policy.id, policy.companyId, "approved", "budget_service", "soft");
      }
    }
    const pauseBlock = scopePauseBlock(scopeType, scopeId, scope, policies.length > 0);
    if (pauseBlock) return pauseBlock;
    if (scope.budgetHeld && policies[0]) await resumeScopeFromBudget(policies[0]);
    return null;
  }

  async function applyThresholdTransitions(
    policy: PolicyRow,
    observed: ObservedSpend,
    requestCancellation: boolean,
    pauseScope = true,
  ) {
    const observedAmount = observed.total;
    const softThreshold = Math.ceil((policy.amount * policy.warnPercent) / 100);

    if (policy.notifyEnabled && compareCents(observed.totalExact, softThreshold) >= 0 && (!policy.hardStopEnabled || compareCents(observed.totalExact, policy.amount) < 0)) {
      const softIncident = await createIncidentIfNeeded(policy, "soft", observed);
      if (softIncident?.created) {
        await recordActivity({
          companyId: policy.companyId,
          actorType: "system",
          actorId: "budget_service",
          action: "budget.soft_threshold_crossed",
          entityType: "budget_incident",
          entityId: softIncident.incident.id,
          details: {
            scopeType: policy.scopeType,
            scopeId: policy.scopeId,
            metric: policy.metric,
            windowKind: policy.windowKind,
            amountObserved: observedAmount,
            amountLimit: policy.amount,
          },
        });
      }
    }

    if (hardStopReached(policy, observed)) {
      await resolveOpenSoftIncidents(policy.id, policy.companyId);
      const hardIncident = await createIncidentIfNeeded(policy, "hard", observed);
      if (pauseScope) {
        await pauseAndCancelScopeForBudget(policy, requestCancellation);
      }
      if (hardIncident?.created) {
        await recordActivity({
          companyId: policy.companyId,
          actorType: "system",
          actorId: "budget_service",
          action: "budget.hard_threshold_crossed",
          entityType: "budget_incident",
          entityId: hardIncident.incident.id,
          details: {
            scopeType: policy.scopeType,
            scopeId: policy.scopeId,
            metric: policy.metric,
            windowKind: policy.windowKind,
            amountObserved: observedAmount,
            amountLimit: policy.amount,
            approvalId: hardIncident.incident.approvalId ?? null,
          },
        });
      }
    }
  }

  async function evaluateAffectedScopes(companyId: string, agentId: string | null, projectId: string | null,
    prepared?: { policies: PolicyRow[]; observations: ObservedSpend[] }) {
    const candidatePolicies = prepared?.policies ?? await db
      .select()
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.isActive, true),
          budgetPoliciesForRun(companyId, agentId, projectId),
        ),
      );

    const policies = candidatePolicies.filter(
      (policy) => policy.isActive && (policy.metric === "billed_cents" || policy.metric === "attempted_runs") && policy.amount > 0,
    );
    const observations = prepared ? policies.map(policy => prepared.observations[prepared.policies.findIndex(row => row.id === policy.id)])
      : await computeObservedSpends(db, policies, now);
    for (const [index, policy] of policies.entries()) {
      if (policy.metric === "attempted_runs") {
        // Attempted-run caps gate new starts in recordRunAttempt and must not
        // pause or cancel an already-admitted in-flight run during background evaluation.
        await applyThresholdTransitions(policy, observations[index], false, false);
      } else {
        await applyThresholdTransitions(policy, observations[index], true);
      }
    }
    // A final receipt or price correction can reduce a partial observation.
    // Release only this scope's budget-owned hold after all its policies agree.
    const healthyScopes = new Map<string, PolicyRow>();
    for (const [index, policy] of policies.entries()) {
      if (!hardStopReached(policy, observations[index])) healthyScopes.set(`${policy.scopeType}:${policy.scopeId}`, policy);
    }
    for (const policy of healthyScopes.values()) {
      const scope = await resolveScopeRecord(db, policy.scopeType as BudgetScopeType, policy.scopeId);
      if (scope.budgetHeld) await resumeScopeFromBudget(policy);
    }
  }

  async function evaluateAdmissionInTransaction(companyId: string, agentId: string | null,
    context?: AdmissionContext) {
    const { scopes, records, policies } = await readAdmissionScopes(db, companyId, agentId, context);
    const observations = await computeObservedSpends(db, policies, now, 128, { excludeRunId: context?.runId ?? null });
    const reservationIndexes = policies.map((policy, i) => policy.isActive && policy.hardStopEnabled && policy.metric === "billed_cents" && policy.amount > 0 ? i : -1).filter(i => i >= 0);
    const admission = (block: Awaited<ReturnType<typeof reconcileScope>>) => ({ block,
      policies: reservationIndexes.map(i => policies[i]), observations: reservationIndexes.map(i => observations[i]) });
    for (const [index, { scopeType, scopeId }] of scopes.entries()) {
      const scope = records[index];
      const cause: InvocationBlockCause = scopeType === "company" && scope.paused ? "company_paused" : "budget_exhausted";
      const scoped = policies.map((policy, i) => ({ policy, observed: observations[i] }))
        .filter(({ policy }) => policy.scopeType === scopeType && policy.scopeId === scopeId);
      const pause = scopePauseBlock(scopeType, scopeId, scope, scoped.length > 0);
      if (pause) return admission(pause);
      // Admission is independent of cleanup (SPEC 11.6, invariant 3): only a
      // reached hard stop or an explicit pause refuses work. Unfinished
      // accounting adds its bounded estimate to exposure, never a gate, and a
      // budget-owned scope hold with no reached hard stop is stale: the budget
      // worker releases it, admission does not wait for that.
      for (const { policy, observed } of scoped) {
        const title = scopeType === "company" ? "Company" : scopeType === "agent" ? "Agent" : "Project";
        if (hardStopReached(policy, observed)) return admission({ scopeType, scopeId, scopeName: scope.name, cause,
          reason: unpricedUsageBlocks(policy, observed) ? `${title} cannot start work because recorded usage has no reliable price.`
            : scopeType === "project" ? "Project cannot start work because its budget hard-stop is still exceeded."
              : `${title} is paused because its budget hard-stop was reached.` });
      }
    }
    return admission(null);
  }

  const evaluateAdmission = (...args: Parameters<typeof evaluateAdmissionInTransaction>) =>
    withBudgetSpan("budget.admission.evaluate", () => evaluateAdmissionInTransaction(...args));

  return {
    reconcileScope,
    listPolicies: async (companyId: string): Promise<BudgetPolicy[]> => {
      const rows = await listPolicyRows(companyId);
      return rows.map((row) => ({
        ...row,
        scopeType: row.scopeType as BudgetScopeType,
        unpricedUsagePolicy: row.unpricedUsagePolicy as "block" | "allow",
        metric: row.metric as BudgetMetric,
        windowKind: row.windowKind as BudgetWindowKind,
      }));
    },

    upsertPolicy: async (
      companyId: string,
      input: BudgetPolicyUpsertInput,
      actorUserId: string | null,
    ): Promise<BudgetPolicySummary> => {
      const scope = await resolveScopeRecord(db, input.scopeType, input.scopeId);
      if (scope.companyId !== companyId) {
        throw unprocessable("Budget scope does not belong to company");
      }

      if (input.reservationCents !== undefined && compareCents(input.reservationCents, 0) < 0) throw unprocessable("Reservation cannot be negative");
      const metric = input.metric ?? "billed_cents";
      const windowKind = input.windowKind ?? (input.scopeType === "project" ? "lifetime" : "calendar_month_utc");
      if (metric !== "attempted_runs" && rollingWindowDurationMs(windowKind) !== null) {
        throw unprocessable("Rolling time windows are only supported for attempted_runs policies");
      }
      const existing = await db
        .select()
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.scopeType, input.scopeType),
            eq(budgetPolicies.scopeId, input.scopeId),
            eq(budgetPolicies.metric, metric),
            // Attempted-run caps have one canonical policy per scope so switching
            // rolling windows updates the existing policy in place instead of
            // creating duplicate active caps.
            metric === "attempted_runs" ? undefined : eq(budgetPolicies.windowKind, windowKind),
          ),
        )
        .orderBy(desc(budgetPolicies.updatedAt))
        .then((rows) => rows.find((r) => r.windowKind === windowKind) ?? rows[0] ?? null);

      if (!existing && input.amount === undefined) throw unprocessable("Amount is required for a new budget policy");
      const amount = Math.max(0, Math.floor(input.amount ?? existing!.amount));
      // A saved zero disables enforcement. Raising it is an explicit limit
      // setting; editing a disabled positive policy must preserve that choice.
      const nextIsActive = amount > 0 && (input.isActive ?? (existing?.amount === 0 ? true : existing?.isActive) ?? true);
      const now = new Date();
      await notifyDeliveryWork(db, DELIVERY_QUEUES.budgetEnforcement, companyId);
      const row = existing
        ? await db
          .update(budgetPolicies)
          .set({
            windowKind,
            amount,
            reservationCents: normalizeCents(input.reservationCents ?? existing.reservationCents ?? 0),
            warnPercent: input.warnPercent ?? existing.warnPercent,
            hardStopEnabled: input.hardStopEnabled ?? existing.hardStopEnabled,
            notifyEnabled: input.notifyEnabled ?? existing.notifyEnabled,
            unpricedUsagePolicy: input.unpricedUsagePolicy ?? existing.unpricedUsagePolicy,
            isActive: nextIsActive,
            updatedByUserId: actorUserId,
            updatedAt: now,
            enforcementVersion: sql`${budgetPolicies.enforcementVersion} + 1`,
          })
          .where(eq(budgetPolicies.id, existing.id))
          .returning()
          .then((rows) => rows[0])
        : await db
          .insert(budgetPolicies)
          .values({
            companyId,
            scopeType: input.scopeType,
            scopeId: input.scopeId,
            metric,
            windowKind,
            amount,
            reservationCents: normalizeCents(input.reservationCents ?? 0),
            warnPercent: input.warnPercent ?? 80,
            hardStopEnabled: input.hardStopEnabled ?? true,
            notifyEnabled: input.notifyEnabled ?? true,
            unpricedUsagePolicy: input.unpricedUsagePolicy ?? "block",
            isActive: nextIsActive,
            createdByUserId: actorUserId,
            updatedByUserId: actorUserId,
          })
          .returning()
          .then((rows) => rows[0]);

      // A newly created policy can race a no-policy batch that already consumed
      // its charge. Its own committed input must trigger a fresh evaluation.
      await queueBudgetEvaluation(db, { companyId,
        agentId: input.scopeType === "agent" ? input.scopeId : null,
        projectId: input.scopeType === "project" ? input.scopeId : null });

      if (metric === "billed_cents" && input.scopeType === "company" && windowKind === "calendar_month_utc") {
        await db
          .update(companies)
          .set({
            budgetMonthlyCents: amount,
            updatedAt: now,
          })
          .where(eq(companies.id, input.scopeId));
      }

      if (metric === "billed_cents" && input.scopeType === "agent" && windowKind === "calendar_month_utc") {
        await db
          .update(agents)
          .set({
            budgetMonthlyCents: amount,
            updatedAt: now,
          })
          .where(eq(agents.id, input.scopeId));
      }

      if (row.isActive && amount > 0) {
        const observed = await computeObservedSpend(db, row);
        if (!hardStopReached(row, observed)) {
          await resumeScopeFromBudget(row);
          await resolveOpenIncidentsForPolicy(row.id, row.companyId, "approved", actorUserId ?? "budget_service", "hard");
          if (row.notifyEnabled && compareCents(observed.totalExact, Math.ceil(row.amount * row.warnPercent / 100)) >= 0) {
            await createIncidentIfNeeded(row, "soft", observed);
          } else {
            await resolveOpenIncidentsForPolicy(row.id, row.companyId, null, null, "soft");
          }
        } else {
          const softThreshold = Math.ceil((row.amount * row.warnPercent) / 100);
          if (row.notifyEnabled && compareCents(observed.totalExact, softThreshold) >= 0 && (!row.hardStopEnabled || compareCents(observed.totalExact, row.amount) < 0)) {
            await createIncidentIfNeeded(row, "soft", observed);
          }
          if (hardStopReached(row, observed)) {
            await resolveOpenSoftIncidents(row.id, row.companyId);
            await createIncidentIfNeeded(row, "hard", observed);
            await pauseAndCancelScopeForBudget(row);
          }
        }
      } else {
        await resumeScopeFromBudget(row);
        await resolveOpenIncidentsForPolicy(row.id, row.companyId, "approved", actorUserId ?? "budget_service");
      }

      await recordActivity({
        companyId,
        actorType: "user",
        actorId: actorUserId ?? "board",
        action: "budget.policy_upserted",
        entityType: "budget_policy",
        entityId: row.id,
        details: {
          scopeType: row.scopeType,
          scopeId: row.scopeId,
          amount: row.amount,
          windowKind: row.windowKind,
        },
      });

      const savedScope = await resolveSummaryScopeRecord(db, companyId, row.scopeType as BudgetScopeType, row.scopeId);
      return buildPolicySummary(row, savedScope, await computeObservedSpend(db, row, now));
    },

    /** The `activeIncidents` of `overview`, without the spend of every policy. */
    openIncidents: listOpenIncidents,

    overview: async (companyId: string): Promise<BudgetOverview> => {
      const rows = await db.select({
        policy: budgetPolicies, ...joinedScopeFields,
      })
        .from(budgetPolicies)
        .leftJoin(companies, and(eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, companies.id)))
        .leftJoin(agents, and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, agents.id)))
        .leftJoin(projects, and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, projects.id)))
        .where(eq(budgetPolicies.companyId, companyId))
        .orderBy(desc(budgetPolicies.updatedAt));
      const spend = await computeObservedSpends(db, rows.map(({ policy }) => policy), now, overviewExposureBatchSize);
      const policies = rows.map((row, index) => buildPolicySummary(row.policy, joinedSummaryScope(row.policy, row), spend[index]));
      const activeIncidents = await listOpenIncidents(companyId);
      return {
        companyId,
        policies,
        activeIncidents,
        pausedAgentCount: new Set(policies.filter((policy) => policy.scopeType === "agent" && policy.paused).map((policy) => policy.scopeId)).size,
        pausedProjectCount: new Set(policies.filter((policy) => policy.scopeType === "project" && policy.paused).map((policy) => policy.scopeId)).size,
        pendingApprovalCount: activeIncidents.filter((incident) => incident.approvalStatus === "pending").length,
      };
    },

    evaluateAffectedScopes: options.evaluate ? evaluateAffectedScopes
      : (companyId: string, agentId: string | null, projectId: string | null) => queueBudgetEvaluation(db, { companyId, agentId, projectId }),
    evaluateCostEvent: (event: typeof costEvents.$inferSelect) => options.evaluate
      ? evaluateAffectedScopes(event.companyId, event.agentId, event.projectId)
      : queueBudgetEvaluation(db, { companyId: event.companyId, agentId: event.agentId, projectId: event.projectId }),

    evaluateAdmission,
    getInvocationBlock: async (companyId: string, agentId: string | null, context?: AdmissionContext) =>
      (await evaluateAdmission(companyId, agentId, context)).block,

    recordRunAttempt: async (companyId: string, input: RunAttemptRecordInput) => {
      const attemptTime = input.attemptedAt ?? now;
      // Fast-path: skip advisory lock & attempt persistence when no active
      // attempted_runs cap applies to this scope so companies without run caps
      // incur zero serialization overhead or unbounded table growth.
      const candidatePolicies = await db
        .select({ id: budgetPolicies.id })
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.isActive, true),
            eq(budgetPolicies.metric, "attempted_runs"),
            sql`${budgetPolicies.amount} > 0`,
            budgetPoliciesForRun(companyId, input.agentId, input.projectId ?? null),
          ),
        )
        .limit(1);
      if (candidatePolicies.length === 0) {
        return { allowed: true as const, block: null };
      }

      // Serialize concurrent admissions for this company so a burst across
      // multiple agents cannot observe the same pre-insert count and exceed cap.
      await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`budget_run_attempt:${companyId}`}, 0))`);
      const runCapPolicies = await db
        .select()
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.isActive, true),
            eq(budgetPolicies.metric, "attempted_runs"),
            sql`${budgetPolicies.amount} > 0`,
            budgetPoliciesForRun(companyId, input.agentId, input.projectId ?? null),
          ),
        );

      if (runCapPolicies.length > 0) {
        const beforeObservations = await computeObservedSpends(db, runCapPolicies, attemptTime);
        for (const [index, policy] of runCapPolicies.entries()) {
          const observed = beforeObservations[index];
          if (hardStopReached(policy, observed)) {
            await applyThresholdTransitions(policy, observed, false);
            if (input.heartbeatRunId) {
              await db.insert(budgetRunAttempts).values({
                companyId,
                agentId: input.agentId,
                projectId: input.projectId ?? null,
                heartbeatRunId: input.heartbeatRunId,
                triggerKind: input.triggerKind,
                outcome: "blocked",
                attemptedAt: attemptTime,
              }).onConflictDoNothing();
            }
            await recordActivity({
              companyId,
              actorType: "system",
              actorId: "budget_service",
              action: "budget.run_attempt_blocked",
              entityType: "budget_policy",
              entityId: policy.id,
              details: {
                scopeType: policy.scopeType,
                scopeId: policy.scopeId,
                metric: policy.metric,
                windowKind: policy.windowKind,
                triggerKind: input.triggerKind,
                heartbeatRunId: input.heartbeatRunId ?? null,
                amountObserved: observed.total,
                amountLimit: policy.amount,
              },
            });
            const scope = await resolveSummaryScopeRecord(db, companyId, policy.scopeType as BudgetScopeType, policy.scopeId);
            const title = policy.scopeType === "company" ? "Company" : policy.scopeType === "agent" ? "Agent" : "Project";
            return {
              allowed: false as const,
              block: {
                scopeType: policy.scopeType as BudgetScopeType,
                scopeId: policy.scopeId,
                scopeName: scope.name,
                cause: (policy.scopeType === "company" ? "company_paused" : "budget_exhausted") as InvocationBlockCause,
                reason: `${title} reached its attempted-run cap (${observed.total}/${policy.amount} in ${policy.windowKind}).`,
              },
            };
          }
        }
      }

      const [inserted] = await db.insert(budgetRunAttempts).values({
        companyId,
        agentId: input.agentId,
        projectId: input.projectId ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        triggerKind: input.triggerKind,
        outcome: input.outcome ?? "admitted",
        attemptedAt: attemptTime,
      }).onConflictDoNothing().returning({ id: budgetRunAttempts.id });

      if (inserted && runCapPolicies.length > 0) {
        const afterObservations = await computeObservedSpends(db, runCapPolicies, attemptTime);
        for (const [index, policy] of runCapPolicies.entries()) {
          // Open soft/hard incidents immediately, but do NOT pause the scope
          // while this newly admitted attempt is still reaching provider dispatch;
          // any subsequent attempt hits the pre-insert check above and pauses.
          await applyThresholdTransitions(policy, afterObservations[index], false, false);
        }
      }

      return { allowed: true as const, block: null };
    },

    markRunAttemptPreLeaseFailed: async (companyId: string, input: Omit<RunAttemptRecordInput, "outcome">) => {
      const attemptTime = input.attemptedAt ?? now;
      if (input.heartbeatRunId) {
        const updated = await db
          .update(budgetRunAttempts)
          .set({ outcome: "pre_lease_failed" })
          .where(and(eq(budgetRunAttempts.companyId, companyId), eq(budgetRunAttempts.heartbeatRunId, input.heartbeatRunId)))
          .returning({ id: budgetRunAttempts.id });
        if (updated.length > 0) return;
      }
      // Fast-path companies without an active attempted-run cap so pre-lease
      // failures do not accumulate unbounded rows in budget_run_attempts.
      const candidatePolicies = await db
        .select({ id: budgetPolicies.id })
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.isActive, true),
            eq(budgetPolicies.metric, "attempted_runs"),
            sql`${budgetPolicies.amount} > 0`,
            budgetPoliciesForRun(companyId, input.agentId, input.projectId ?? null),
          ),
        )
        .limit(1);
      if (candidatePolicies.length === 0) return;

      await db.insert(budgetRunAttempts).values({
        companyId,
        agentId: input.agentId,
        projectId: input.projectId ?? null,
        heartbeatRunId: input.heartbeatRunId ?? null,
        triggerKind: input.triggerKind,
        outcome: "pre_lease_failed",
        attemptedAt: attemptTime,
      }).onConflictDoNothing();
      await evaluateAffectedScopes(companyId, input.agentId, input.projectId ?? null);
    },

    resolveIncident: async (
      companyId: string,
      incidentId: string,
      input: BudgetIncidentResolutionInput,
      actorUserId: string,
      /** The resolving actor's session source, kept for the continuation Retry. */
      actorSource?: string | null,
      options: { activityDetails?: Record<string, unknown> } = {},
    ): Promise<BudgetIncident> => {
      const incident = await db
        .select()
        .from(budgetIncidents)
        .where(eq(budgetIncidents.id, incidentId))
        .then((rows) => rows[0] ?? null);
      if (!incident) throw notFound("Budget incident not found");
      if (incident.companyId !== companyId) throw notFound("Budget incident not found");

      const policy = await getPolicyRow(incident.policyId);
      if (policy.companyId !== companyId || policy.scopeType !== incident.scopeType || policy.scopeId !== incident.scopeId) {
        throw notFound("Budget scope not found");
      }
      const scope = input.action === "keep_paused"
        ? await resolveSummaryScopeRecord(db, companyId, policy.scopeType as BudgetScopeType, policy.scopeId)
        : await resolveScopeRecord(db, policy.scopeType as BudgetScopeType, policy.scopeId);
      if (scope.companyId !== companyId) throw notFound("Budget scope not found");
      if (input.action === "raise_budget_and_resume") {
        const now = new Date();
        await queueBudgetEvaluation(db, { companyId,
          agentId: policy.scopeType === "agent" ? policy.scopeId : null,
          projectId: policy.scopeType === "project" ? policy.scopeId : null });
        const nextAmount = Math.max(0, Math.floor(input.amount ?? 0));
        const observed = await computeObservedSpend(db, policy, now);
        if (unpricedUsageBlocks(policy, observed)) {
          throw unprocessable("Resolve unpriced usage or explicitly allow it in the budget policy before resuming");
        }
        if (compareCents(observed.totalExact, nextAmount) >= 0) {
          throw unprocessable("New budget must exceed current observed spend");
        }

        await notifyAttentionRetentionWork(db, { companyId, sourceKind: "budget_alert" });
        await notifyDeliveryWork(db, DELIVERY_QUEUES.budgetEnforcement, companyId);
        await db
          .update(budgetPolicies)
          .set({
            amount: nextAmount,
            isActive: true,
            updatedByUserId: actorUserId,
            updatedAt: now,
            enforcementVersion: sql`${budgetPolicies.enforcementVersion} + 1`,
          })
          .where(eq(budgetPolicies.id, policy.id));

        if (policy.metric === "billed_cents" && policy.scopeType === "company" && policy.windowKind === "calendar_month_utc") {
          await db
            .update(companies)
            .set({ budgetMonthlyCents: nextAmount, updatedAt: now })
            .where(eq(companies.id, policy.scopeId));
        }

        if (policy.metric === "billed_cents" && policy.scopeType === "agent" && policy.windowKind === "calendar_month_utc") {
          await db
            .update(agents)
            .set({ budgetMonthlyCents: nextAmount, updatedAt: now })
            .where(eq(agents.id, policy.scopeId));
        }

        await resumeScopeFromBudget(policy);
        // Claim the work this stop cancelled for one continuation each, before
        // the incident closes: a crash before here leaves the incident open,
        // and resolving it again keeps existing claims. The continuation
        // worker delivers each claim once its stop has settled.
        const claimedRunIds = await markBudgetCancelledWorkForResume(db, {
          companyId, scopeType: policy.scopeType as BudgetScopeType, scopeId: policy.scopeId,
          incidentId: incident.id, incidentOpenedAt: incident.createdAt, actorUserId, actorSource,
        });
        if (claimedRunIds.length > 0) await recordActivity({
          companyId,
          actorType: "user",
          actorId: actorUserId,
          action: "budget.cancelled_work_resume_requested",
          entityType: "budget_incident",
          entityId: incident.id,
          details: { scopeType: policy.scopeType, scopeId: policy.scopeId, runCount: claimedRunIds.length,
            sampleRunIds: claimedRunIds.slice(0, 20) },
        });
        await db
          .update(budgetIncidents)
          .set({
            status: "resolved",
            resolvedAt: now,
            updatedAt: now,
          })
          .where(and(eq(budgetIncidents.policyId, policy.id), eq(budgetIncidents.status, "open")));

        await markApprovalStatus(db, incident.approvalId ?? null, "approved", input.decisionNote, actorUserId);
      } else {
        await db
          .update(budgetIncidents)
          .set({
            status: "dismissed",
            resolvedAt: new Date(),
            updatedAt: new Date(),
          })
          .where(eq(budgetIncidents.id, incident.id));
        await markApprovalStatus(db, incident.approvalId ?? null, "rejected", input.decisionNote, actorUserId);
      }

      await recordActivity({
        companyId: incident.companyId,
        actorType: "user",
        actorId: actorUserId,
        action: "budget.incident_resolved",
        entityType: "budget_incident",
        entityId: incident.id,
        details: {
          action: input.action,
          amount: input.amount ?? null,
          scopeType: incident.scopeType,
          scopeId: incident.scopeId,
          ...options.activityDetails,
        },
      });

      const [approval] = incident.approvalId
        ? await db.select({ status: approvals.status }).from(approvals).where(eq(approvals.id, incident.approvalId))
        : [];
      const savedScope = await resolveSummaryScopeRecord(db, companyId, incident.scopeType as BudgetScopeType, incident.scopeId);
      return buildIncident({
        ...incident,
        status: input.action === "raise_budget_and_resume" ? "resolved" : "dismissed",
        resolvedAt: new Date(),
        updatedAt: new Date(),
      }, savedScope, approval?.status ?? null);
    },
  };
}

/** Fence the durable stop intent against policy edits and admission. External
 * process shutdown must happen after this transaction, without holding locks
 * that the executor needs to persist its final usage receipt. */
export async function withCurrentBudgetEnforcement<T>(db: Db, scope: BudgetEnforcementScope, work: (tx: Db) => Promise<T>): Promise<T | null> {
  return withOperationAccountingTransaction(db, scope.companyId, async (tx) => {
    if (scope.enforcement) {
      const [policy] = await tx.select().from(budgetPolicies).where(and(
        eq(budgetPolicies.id, scope.enforcement.policyId), eq(budgetPolicies.companyId, scope.companyId),
      )).for("update");
      if (!policy || policy.scopeType !== scope.scopeType || policy.scopeId !== scope.scopeId
        || policy.enforcementVersion !== scope.enforcement.version || !(await policyBlocks(tx, policy))) return null;
    }
    return work(tx);
  });
}

async function deliverScopes<T>(items: T[], deliver: (item: T) => Promise<void>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, async () => {
    while (next < items.length) await deliver(items[next++]);
  }));
}

/** Cancellation is an at-least-once external effect. Only the delivery worker
 * invokes this: request paths commit intent and return without awaiting it. */
export async function deliverBudgetEnforcement(db: Db, hooks: BudgetServiceHooks, companyId?: string, _agentId?: string | null) {
  if (!hooks.cancelWorkForScope) return;
  const attempted = new Set<string>();
  const scopeKey = (scope: BudgetEnforcementScope) => `${scope.companyId}:${scope.scopeType}:${scope.scopeId}`;
  const pending = await db.select().from(budgetPolicies).where(and(
    sql`${budgetPolicies.enforcementVersion} > ${budgetPolicies.enforcementDeliveredVersion}`,
    companyId ? eq(budgetPolicies.companyId, companyId) : undefined,
  )).orderBy(budgetPolicies.updatedAt, budgetPolicies.id).limit(100);
  await deliverScopes(pending, policy => withBudgetSpan("budget.enforcement.scope", async () => {
      try {
        const cancellation = await withOperationAccountingTransaction(db, policy.companyId, async tx => {
          const [current] = await tx.select().from(budgetPolicies).where(eq(budgetPolicies.id, policy.id));
          if (!current || current.enforcementVersion !== policy.enforcementVersion || !(await policyBlocks(tx, current))) return null;
          return { companyId: policy.companyId, scopeType: policy.scopeType as BudgetScopeType, scopeId: policy.scopeId,
            createdBefore: new Date(), enforcement: { policyId: policy.id, version: policy.enforcementVersion } };
        });
        if (cancellation) {
          attempted.add(scopeKey(cancellation));
          await hooks.cancelWorkForScope!(cancellation);
        }
        await db.update(budgetPolicies).set({ enforcementDeliveredVersion: policy.enforcementVersion })
          .where(and(eq(budgetPolicies.id, policy.id), eq(budgetPolicies.enforcementVersion, policy.enforcementVersion)));
      } catch (error) {
        logger.warn({ err: error, policyId: policy.id }, "Budget cancellation delivery pending; accounting is committed");
        // Rotate a failed scope behind other pending work. A poisoned delivery
        // must not monopolize the bounded batch on every retry.
        await db.update(budgetPolicies).set({ updatedAt: new Date() }).where(and(eq(budgetPolicies.id, policy.id),
          eq(budgetPolicies.enforcementVersion, policy.enforcementVersion))).catch(() => undefined);
      }
    }, { "budget.enforcement.queue_delay_ms": Math.max(0, Date.now() - policy.updatedAt.getTime()) }));
  // A committed run Stop outlives a policy edit or deletion. It remains owed
  // even if no policy generation now authorizes a fresh cancellation.
  const committed = (await listPendingBudgetCancellationScopes(db))
    .filter(scope => (!companyId || scope.companyId === companyId) && !attempted.has(scopeKey(scope)));
  await deliverScopes(committed, async scope => {
    try { await hooks.cancelWorkForScope!(scope); }
    catch (error) { logger.warn({ err: error, companyId: scope.companyId, scopeType: scope.scopeType, scopeId: scope.scopeId }, "Committed budget Stop remains pending"); }
  });
}

export async function hasPendingBudgetEnforcement(db: Db): Promise<boolean> {
  const [pending] = await db.select({ id: budgetPolicies.id }).from(budgetPolicies)
    .where(sql`${budgetPolicies.enforcementVersion} > ${budgetPolicies.enforcementDeliveredVersion}`).limit(1);
  return Boolean(pending) || (await listPendingBudgetCancellationScopes(db, 1)).length > 0;
}

/** Policy-only coordination, off the financial path. RR detects a policy edit
 * or newer evaluator after this snapshot; every pass advances its publication
 * fence even when no threshold transition is needed. */
async function fenceBudgetPolicies(tx: Db, companyId: string, extra?: { scopeType: string; scopeId: string }) {
  const policies = await tx.select().from(budgetPolicies).where(eq(budgetPolicies.companyId, companyId))
    .orderBy(budgetPolicies.id).for("update");
  // Existing control/configuration writers own their resource before changing
  // policies. Never wait for those resources while holding the policy fence:
  // relinquish this transaction so the control writer can finish. These locks
  // are only for aggregate publication, never receipt or settlement commits.
  const scopes = [...policies, ...(extra ? [extra] : [])];
  try {
    for (const [table, scopeType] of [[companies, "company"], [agents, "agent"], [projects, "project"]] as const) {
      const ids = [...new Set(scopes.filter(scope => scope.scopeType === scopeType).map(scope => scope.scopeId))].sort();
      if (ids.length) await tx.select({ id: table.id }).from(table).where(inArray(table.id, ids))
        .orderBy(table.id).for("no key update", { noWait: true });
    }
  } catch (error) {
    const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
    if (code === "55P03") throw Object.assign(new Error("Budget control changed during evaluation", { cause: error }), { code: "40001" });
    throw error;
  }
  if (policies.length) await tx.update(budgetPolicies).set({ evaluationVersion: sql`${budgetPolicies.evaluationVersion} + 1` })
    .where(inArray(budgetPolicies.id, policies.map(row => row.id)));
  return policies;
}

/** Consume selected committed IDs only. Earlier allocated IDs that commit
 * later remain discoverable; no company high-water mark is written. */
export async function flushBudgetEvaluationWork(db: Db, options: { companyId?: string } = {}): Promise<number> {
  return (await flushBudgetEvaluationWorkPage(db, options)).consumed;
}

/** The cursor rotates bounded company pages; it is a scheduling hint only.
 * Pending inputs remain durable across retries, lower-ID arrivals and restart. */
export async function flushBudgetEvaluationWorkPage(db: Db, options: { companyId?: string; cursor?: string | null } = {}): Promise<{ consumed: number; nextCursor: string | null }> {
  const pending = await db.selectDistinct({ companyId: budgetEvaluationWork.companyId }).from(budgetEvaluationWork)
    .where(and(options.companyId ? eq(budgetEvaluationWork.companyId, options.companyId) : undefined,
      options.cursor ? sql`${budgetEvaluationWork.companyId} > ${options.cursor}::uuid` : undefined))
    .orderBy(budgetEvaluationWork.companyId).limit(100);
  let consumed = 0;
  for (const { companyId } of pending) {
    try {
      consumed += await withOperationAccountingTransaction(db, companyId, async (tx, publications) => {
        const now = new Date();
        const inputs = await tx.select().from(budgetEvaluationWork).where(eq(budgetEvaluationWork.companyId, companyId))
          .orderBy(budgetEvaluationWork.createdAt, budgetEvaluationWork.id).limit(500);
        if (!inputs.length) return 0;
        const agents = new Set(inputs.map(input => input.agentId));
        const projects = new Set(inputs.map(input => input.projectId));
        const policies = (await fenceBudgetPolicies(tx, companyId)).filter(policy => policy.scopeType === "company"
          || (policy.scopeType === "agent" ? agents : projects).has(policy.scopeId));
        const existing: PolicyRow[] = [];
        const scopes = new Map<string, ScopeRecord>();
        for (const policy of policies) {
          const key = `${policy.scopeType}:${policy.scopeId}`;
          try {
            if (!scopes.has(key)) scopes.set(key, await resolveScopeRecord(tx, policy.scopeType as BudgetScopeType, policy.scopeId));
            existing.push(policy);
          } catch (error) {
            if (!(error instanceof HttpError) || error.status !== 404) throw error;
            // Archived charges outlive deleted scope resources; they still affect
            // the company policy, without resurrecting the deleted scope.
          }
        }
        const observations = await computeObservedSpends(tx, existing, now);
        const service = budgetServiceInTransaction(tx, publications, { evaluate: true, now });
        await service.evaluateAffectedScopes(companyId, null, null, { policies: existing, observations });
        for (const [key, scope] of scopes) {
          const scoped = existing.map((policy, index) => ({ policy, observed: observations[index] }))
            .filter(({ policy }) => `${policy.scopeType}:${policy.scopeId}` === key);
          if (!scoped.length) continue;
          await service.reconcileScope(companyId, scoped[0].policy.scopeType as BudgetScopeType, scoped[0].policy.scopeId,
            { scope, policies: scoped.map(row => row.policy), observations: scoped.map(row => row.observed) });
        }
        if (existing.some(policy => policy.windowKind === "calendar_month_utc") && Date.now() >= currentUtcMonthWindow(now).end.getTime())
          throw Object.assign(new Error("Budget window changed during evaluation"), { code: "40001" });
        await tx.delete(budgetEvaluationWork).where(inArray(budgetEvaluationWork.id, inputs.map(input => input.id)));
        return inputs.length;
      });
    } catch (error) {
      // One company's control contention or malformed retained input must not
      // suppress another company's evaluations or already-committed Stops.
      // The rolled-back input IDs stay pending for the coordinator's retry.
      logger.warn({ err: error, companyId }, "Budget evaluation remains pending");
    }
  }
  return { consumed, nextCursor: pending.length === 100 ? pending[pending.length - 1].companyId : null };
}

const budgetOwnedScope = or(
  and(eq(budgetPolicies.scopeType, "company"), sql`exists (select 1 from ${companies} where ${companies.id} = ${budgetPolicies.scopeId} and ${companies.pauseReason} = 'budget')`),
  and(eq(budgetPolicies.scopeType, "agent"), sql`exists (select 1 from ${agents} where ${agents.id} = ${budgetPolicies.scopeId} and ${agents.lifecycleHolds} @> '["budget"]'::jsonb)`),
  and(eq(budgetPolicies.scopeType, "project"), sql`exists (select 1 from ${projects} where ${projects.id} = ${budgetPolicies.scopeId} and ${projects.pauseReason} = 'budget')`),
)!;

const openIncidentScope = sql`exists (select 1 from ${budgetIncidents}
  where ${budgetIncidents.policyId} = ${budgetPolicies.id} and ${budgetIncidents.status} = 'open')`;
const unfinishedRunScope = sql`exists (select 1 from ${heartbeatRuns}
  where ${heartbeatRuns.companyId} = ${budgetPolicies.companyId} and ${heartbeatRuns.costAccountingPending} = true
    and ${heartbeatRuns.costAccountedAt} is null and (${budgetPolicies.scopeType} = 'company'
      or (${budgetPolicies.scopeType} = 'agent' and ${heartbeatRuns.agentId} = ${budgetPolicies.scopeId})
      or (${budgetPolicies.scopeType} = 'project' and ${heartbeatRuns.usageJson}->'ledgerScope'->>'projectId' = ${budgetPolicies.scopeId}::text)))`;

const ROLLING_WINDOW_KINDS = ["rolling_24h", "rolling_72h", "rolling_7d"] as const;

export async function nextBudgetReconciliationAt(db: Db): Promise<Date | null> {
  const [monthlyHeld] = await db.select({ id: budgetPolicies.id }).from(budgetPolicies)
    .where(and(eq(budgetPolicies.windowKind, "calendar_month_utc"), or(budgetOwnedScope, openIncidentScope))).limit(1);
  let earliest: Date | null = monthlyHeld ? currentUtcMonthWindow().end : null;

  const rollingHeld = await db.select().from(budgetPolicies)
    .where(and(
      eq(budgetPolicies.metric, "attempted_runs"),
      inArray(budgetPolicies.windowKind, [...ROLLING_WINDOW_KINDS]),
      or(budgetOwnedScope, openIncidentScope),
    ));
  if (rollingHeld.length > 0) {
    const now = new Date();
    const observations = await computeObservedSpends(db, rollingHeld, now);
    for (const obs of observations) {
      if (!obs.oldestAttemptExpiresAt) continue;
      if (!earliest || obs.oldestAttemptExpiresAt.getTime() < earliest.getTime()) {
        earliest = obs.oldestAttemptExpiresAt;
      }
    }
  }
  return earliest;
}

/** Startup repairs configured policy scopes, not every agent. Afterwards
 * held monthly and rolling-window scopes owe a timed reevaluation; writes reconcile their own scopes. */
export async function reconcileDueBudgetPolicies(db: Db, options: { startup?: boolean; cursor?: string | null } = {}): Promise<{ nextCursor: string | null; hadFailures?: boolean }> {
  const actionable = options.startup ? or(budgetOwnedScope, openIncidentScope,
    sql`${budgetPolicies.enforcementVersion} > ${budgetPolicies.enforcementDeliveredVersion}`,
    and(eq(budgetPolicies.isActive, true), eq(budgetPolicies.hardStopEnabled, true), sql`${budgetPolicies.amount} > 0`, unfinishedRunScope))
    : and(inArray(budgetPolicies.windowKind, ["calendar_month_utc", ...ROLLING_WINDOW_KINDS]), or(budgetOwnedScope, openIncidentScope));
  const rows = await db.select({ id: budgetPolicies.id, companyId: budgetPolicies.companyId, scopeType: budgetPolicies.scopeType, scopeId: budgetPolicies.scopeId })
    .from(budgetPolicies).where(and(actionable, options.cursor ? sql`${budgetPolicies.id} > ${options.cursor}::uuid` : undefined))
    .orderBy(budgetPolicies.id).limit(100);
  const scopes = new Map(rows.map(scope => [`${scope.companyId}:${scope.scopeType}:${scope.scopeId}`, scope]));
  let hadFailures = false;
  for (const scope of scopes.values()) {
    try {
      await withOperationAccountingTransaction(db, scope.companyId, async (tx, publications) => {
        const now = new Date();
        await fenceBudgetPolicies(tx, scope.companyId, scope);
        const result = await budgetServiceInTransaction(tx, publications, { evaluate: true, now })
          .reconcileScope(scope.companyId, scope.scopeType as BudgetScopeType, scope.scopeId);
        if (Date.now() >= currentUtcMonthWindow(now).end.getTime())
          throw Object.assign(new Error("Budget window changed during reconciliation"), { code: "40001" });
        return result;
      });
    } catch (error) {
      if (error instanceof HttpError && error.status === 404) continue;
      hadFailures = true;
      logger.warn({ err: error, companyId: scope.companyId, policyId: scope.id }, "Budget scope reconciliation remains pending");
    }
  }
  return { nextCursor: rows.length === 100 ? rows[rows.length - 1].id : null, ...(hadFailures ? { hadFailures: true } : {}) };
}

export function budgetService(db: Db, _hooks: BudgetServiceHooks = {}) {
  const mutate = <T>(companyId: string, work: (service: ReturnType<typeof budgetServiceInTransaction>) => Promise<T>,
    scope?: { scopeType: string; scopeId: string }) => withOperationAccountingTransaction(db, companyId, async (tx, publications) => {
      const now = new Date();
      const policies = await fenceBudgetPolicies(tx, companyId, scope);
      const result = await work(budgetServiceInTransaction(tx, publications, { evaluate: true, now }));
      if ((policies.some(policy => policy.windowKind === "calendar_month_utc") || scope) && Date.now() >= currentUtcMonthWindow(now).end.getTime())
        throw Object.assign(new Error("Budget window changed during publication"), { code: "40001" });
      return result;
    });
  return {
    listPolicies: (companyId: string) => withAccountingReadSnapshot(db, companyId,
      tx => budgetServiceInTransaction(tx).listPolicies(companyId)),
    overview: (companyId: string) => withAccountingReadSnapshot(db, companyId,
      tx => budgetServiceInTransaction(tx).overview(companyId)),
    dashboardCounts: async (companyId: string): Promise<BudgetDashboardCounts> => {
      const rows = (await db.execute(sql`
        WITH incident_counts AS (
          SELECT
            count(*)::int AS active_incidents,
            count(*) FILTER (WHERE a.status = 'pending')::int AS pending_approvals
          FROM ${budgetIncidents} AS bi
          LEFT JOIN ${approvals} AS a ON a.id = bi.approval_id
          WHERE bi.company_id = ${companyId}
            AND bi.status = 'open'
        )
        SELECT
          ic.active_incidents,
          ic.pending_approvals,
          (
            SELECT count(DISTINCT bp.scope_id)::int
            FROM ${budgetPolicies} AS bp
            INNER JOIN ${agents} AS ag
              ON ag.id = bp.scope_id
              AND ag.company_id = bp.company_id
            WHERE bp.company_id = ${companyId}
              AND bp.scope_type = 'agent'
              AND ag.status = 'paused'
          ) AS paused_agents,
          (
            SELECT count(DISTINCT bp.scope_id)::int
            FROM ${budgetPolicies} AS bp
            INNER JOIN ${projects} AS pr
              ON pr.id = bp.scope_id
              AND pr.company_id = bp.company_id
            WHERE bp.company_id = ${companyId}
              AND bp.scope_type = 'project'
              AND pr.paused_at IS NOT NULL
          ) AS paused_projects
        FROM incident_counts AS ic
      `)) as unknown as Array<{
        active_incidents: number | string;
        pending_approvals: number | string;
        paused_agents: number | string;
        paused_projects: number | string;
      }>;
      const row = rows[0];
      return {
        activeIncidents: Number(row?.active_incidents ?? 0),
        pendingApprovalCount: Number(row?.pending_approvals ?? 0),
        pausedAgentCount: Number(row?.paused_agents ?? 0),
        pausedProjectCount: Number(row?.paused_projects ?? 0),
      };
    },
    openIncidents: (companyId: string) => withAccountingReadSnapshot(db, companyId,
      tx => budgetServiceInTransaction(tx).openIncidents(companyId)),
    evaluateAdmission: (companyId: string, agentId: string | null, context?: AdmissionContext) =>
      withAccountingReadSnapshot(db, companyId, tx => budgetServiceInTransaction(tx).evaluateAdmission(companyId, agentId, context)),
    evaluateAffectedScopes: (companyId: string, agentId: string | null, projectId: string | null) =>
      withOperationAccountingTransaction(db, companyId, tx => queueBudgetEvaluation(tx, { companyId, agentId, projectId })),
    reconcileScope: (companyId: string, scopeType: BudgetScopeType, scopeId: string) =>
      mutate(companyId, service => service.reconcileScope(companyId, scopeType, scopeId), { scopeType, scopeId }),
    reconcilePolicies: () => reconcileDueBudgetPolicies(db, { startup: true }),
    upsertPolicy: (companyId: string, input: BudgetPolicyUpsertInput, actorUserId: string | null) =>
      mutate(companyId, service => service.upsertPolicy(companyId, input, actorUserId), input),
    evaluateCostEvent: (event: typeof costEvents.$inferSelect) => withOperationAccountingTransaction(db, event.companyId, tx => queueBudgetEvaluation(tx, { companyId: event.companyId, agentId: event.agentId, projectId: event.projectId })),
    getInvocationBlock: (companyId: string, agentId: string | null, context?: AdmissionContext) =>
      withBudgetSpan("budget.admission.inspect", () => withAccountingReadSnapshot(db, companyId,
        tx => budgetServiceInTransaction(tx).getInvocationBlock(companyId, agentId, context))),
    recordRunAttempt: (companyId: string, input: RunAttemptRecordInput) =>
      withAccountingTransaction(db, companyId, async (tx, publications) =>
        budgetServiceInTransaction(tx, publications, { evaluate: true, now: new Date() }).recordRunAttempt(companyId, input),
      ),
    markRunAttemptPreLeaseFailed: (companyId: string, input: Omit<RunAttemptRecordInput, "outcome">) =>
      withAccountingTransaction(db, companyId, async (tx, publications) =>
        budgetServiceInTransaction(tx, publications, { evaluate: true, now: new Date() }).markRunAttemptPreLeaseFailed(companyId, input),
      ),
    resolveIncident: async (companyId: string, incidentId: string, input: BudgetIncidentResolutionInput, actorUserId: string,
      actorSource?: string | null, options: { activityDetails?: Record<string, unknown> } = {}) => {
      const [scope] = await db.select({ scopeType: budgetIncidents.scopeType, scopeId: budgetIncidents.scopeId }).from(budgetIncidents)
        .where(and(eq(budgetIncidents.id, incidentId), eq(budgetIncidents.companyId, companyId)));
      if (!scope) throw notFound("Budget incident not found");
      return mutate(companyId, service => service.resolveIncident(companyId, incidentId, input, actorUserId, actorSource, options), scope);
    },
  };
}
