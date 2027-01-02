import { markBudgetCancelledWorkForResume } from "./budget-resume-continuation.js";
import { notifyMuseContactVerification } from "../modules/external-agents/index.js";
import { promoteDeferredWorkIntents } from "./work-intent-outbox.js";
import { notifyDeferredExecutionEligibility } from "./deferred-execution-notifications.js";
import { notifyRunDispatch } from "./run-dispatch-notifications.js";
import { notifyExternalObjectRefresh } from "./external-object-refresh-notifications.js";
import { notifyApprovalWork } from "./approval-work-notifications.js";
import { notifyAttentionRetentionWork, notifyCompanyRetentionWork } from "./retention-work-notifications.js";
import { types as utilTypes } from "node:util";
import { addCents, compareCents, normalizeCents } from "@paperclipai/shared";
import { and, desc, eq, inArray, is, notInArray, sql, or, isNull, type SQL } from "drizzle-orm";
import { PgTransaction } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";

import {
  agents,
  approvals,
  browserUseRuns,
  browserUseSessions,
  budgetEvaluationWork,
  budgetIncidents,
  budgetPolicies,
  budgetReservations,
  budgetRunAttempts,
  companies,
  costEvents,
  heartbeatRuns,
  issues,
  projects,
  teamMembers,
  teams,
} from "@paperclipai/db";
import type {
  BudgetIncident,
  BudgetIncidentResolutionInput,
  AgentUnpricedUsage,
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
import { inUuidArray } from "../database-id-filter.js";
import { HttpError, notFound, unprocessable } from "../errors.js";
import { logger } from "../middleware/logger.js";
import { withAccountingReadSnapshot, withAccountingTransaction, withOperationAccountingTransaction } from "./accounting-transaction.js";
import { logActivity, publishActivity, type LogActivityInput, type ActivityPublication } from "./activity-log.js";
import { budgetWindow, computeObservedSpend, computeObservedSpends, rollingWindowDurationMs, type ObservedSpend } from "./budget-exposure.js";
import { agentsWaitingForPricedUsage, listUnpricedUsageSources } from "./budget-unpriced-usage.js";
import { ensureCostSpendReadCacheHooks } from "./cost-spend-read-cache.js";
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

type OverviewPolicyPayload = Pick<
  PolicyRow,
  | "id"
  | "companyId"
  | "scopeType"
  | "scopeId"
  | "metric"
  | "windowKind"
  | "amount"
  | "reservationCents"
  | "warnPercent"
  | "hardStopEnabled"
  | "unpricedUsagePolicy"
  | "notifyEnabled"
  | "isActive"
>;

type OverviewScopeCompany = {
  companyId: string;
  name: string;
  status: string;
  pauseReason: string | null;
  pausedAt: string | null;
};

type OverviewScopeAgent = {
  companyId: string;
  name: string;
  status: string;
  pauseReason: string | null;
  lifecycleHolds: string[];
};

type OverviewScopeProject = {
  companyId: string;
  name: string;
  pauseReason: string | null;
  pausedAt: string | null;
};

type OverviewScopeTeam = {
  companyId: string;
  name: string;
  archivedAt: string | null;
  hasOpenHardIncident?: boolean;
};

type OverviewPolicyResultRow = {
  policy: OverviewPolicyPayload;
  company: OverviewScopeCompany | null;
  agent: OverviewScopeAgent | null;
  project: OverviewScopeProject | null;
  team: OverviewScopeTeam | null;
  ledgerCents: string;
  unpricedEventCount: number;
  liveObservedCents: string;
  pendingRunCount: number;
  unknownBrowserRunCount: number;
  attemptCount: number;
  attemptManual: number;
  attemptScheduled: number;
  attemptDelegated: number;
  attemptWebhook: number;
  attemptRetried: number;
  attemptPreLeaseFailed: number;
  attemptOldest: string | null;
};

type OverviewIncidentResultRow = {
  incident: {
    id: string;
    companyId: string;
    policyId: string;
    scopeType: string;
    scopeId: string;
    metric: string;
    windowKind: string;
    windowStart: string;
    windowEnd: string;
    thresholdType: string;
    amountLimit: number;
    amountObserved: number;
    status: string;
    approvalId: string | null;
    resolvedAt: string | null;
    createdAt: string;
    updatedAt: string;
  };
  approvalStatus: BudgetIncident["approvalStatus"];
  company: OverviewScopeCompany | null;
  agent: OverviewScopeAgent | null;
  project: OverviewScopeProject | null;
  team: OverviewScopeTeam | null;
};

function overviewNumericCentsSql(value: SQL, usd = false) {
  const scale = usd ? 1_000_000_000 : 10_000_000;
  return sql`case when length(${value}) <= 160 and ${value} ~ '^[+]?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]{1,3})?$'
    then case when abs(coalesce(substring(${value} from '[eE]([+-]?[0-9]+)$'), '0')::int) <= 100
      then case when round((${value})::numeric * ${scale}) <= 999999999999999999999999::numeric
        then round((${value})::numeric * ${scale}) / 10000000::numeric else null end
      else null end else null end`;
}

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

export const companyScopeFields = {
  companyId: companies.id, name: companies.name, status: companies.status,
  pauseReason: companies.pauseReason, pausedAt: companies.pausedAt,
};
export const agentScopeFields = {
  companyId: agents.companyId, name: agents.name, status: agents.status,
  pauseReason: agents.pauseReason, lifecycleHolds: agents.lifecycleHolds,
};
export const projectScopeFields = {
  companyId: projects.companyId, name: projects.name,
  pauseReason: projects.pauseReason, pausedAt: projects.pausedAt,
};
export const teamScopeFields = {
  companyId: teams.companyId, name: teams.name, archivedAt: teams.archivedAt,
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

function teamScopeRecord(
  row: Pick<typeof teams.$inferSelect, keyof typeof teamScopeFields>,
  hasOpenHardIncident = false,
): ScopeRecord {
  return {
    companyId: row.companyId,
    name: row.name,
    paused: hasOpenHardIncident,
    pauseReason: hasOpenHardIncident ? "budget" : null,
    budgetHeld: hasOpenHardIncident,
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
  if (scopeType === "team") {
    const [row] = await db.select(teamScopeFields).from(teams).where(and(eq(teams.id, scopeId), isNull(teams.archivedAt)));
    if (!row) return undefined;
    const [openHard] = await db
      .select({ id: budgetIncidents.id })
      .from(budgetIncidents)
      .where(
        and(
          eq(budgetIncidents.companyId, row.companyId),
          eq(budgetIncidents.scopeType, "team"),
          eq(budgetIncidents.scopeId, scopeId),
          eq(budgetIncidents.thresholdType, "hard"),
          eq(budgetIncidents.status, "open"),
        ),
      )
      .limit(1);
    return teamScopeRecord(row, Boolean(openHard));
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
  if (scopeType === "team") return notFound("Team not found");
  return notFound(scopeType === "agent" ? "Agent not found" : "Project not found");
}

function summaryScopeRecord(companyId: string, scopeType: BudgetScopeType, scope: ScopeRecord | undefined): ScopeRecord {
  if (scope) {
    if (scope.companyId !== companyId) throw notFound("Budget scope not found");
    return scope;
  }
  if (scopeType !== "agent" && scopeType !== "project" && scopeType !== "team") throw missingBudgetScope(scopeType);
  return {
    companyId,
    name: scopeType === "agent" ? "Deleted agent" : scopeType === "team" ? "Deleted team" : "Deleted project",
    paused: false,
    pauseReason: null,
    budgetHeld: false,
  };
}

async function resolveSummaryScopeRecord(db: Db, companyId: string, scopeType: BudgetScopeType, scopeId: string): Promise<ScopeRecord> {
  return summaryScopeRecord(companyId, scopeType, await findScopeRecord(db, scopeType, scopeId));
}

const joinedScopeFields = { company: companyScopeFields, agent: agentScopeFields, project: projectScopeFields, team: teamScopeFields };

function joinedSummaryScope(row: { companyId: string; scopeType: string }, joined: {
  company: Parameters<typeof companyScopeRecord>[0] | null;
  agent: Parameters<typeof agentScopeRecord>[0] | null;
  project: Parameters<typeof projectScopeRecord>[0] | null;
  team?: (Parameters<typeof teamScopeRecord>[0] & { hasOpenHardIncident?: boolean }) | null;
}): ScopeRecord {
  const scope = joined.company ? companyScopeRecord(joined.company)
    : joined.agent ? agentScopeRecord(joined.agent)
    : joined.project ? projectScopeRecord(joined.project)
    : joined.team ? teamScopeRecord(joined.team, Boolean(joined.team.hasOpenHardIncident))
    : undefined;
  return summaryScopeRecord(row.companyId, row.scopeType as BudgetScopeType, scope);
}

/** Resolve active team IDs that govern an agent and/or project in a company. */
async function resolveActiveTeamIdsForRun(
  db: Db,
  companyId: string,
  agentId: string | null,
  projectId: string | null,
): Promise<string[]> {
  const teamIds = new Set<string>();
  const queries: Array<Promise<void>> = [];
  if (agentId) {
    queries.push(
      db
        .select({ teamId: teamMembers.teamId })
        .from(teamMembers)
        .innerJoin(teams, and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)))
        .where(
          and(
            eq(teamMembers.companyId, companyId),
            eq(teamMembers.subjectType, "agent"),
            eq(teamMembers.subjectId, agentId),
            isNull(teams.archivedAt),
          ),
        )
        .then((rows) => {
          for (const r of rows) teamIds.add(r.teamId);
        }),
    );
    queries.push(
      db
        .select({ ownerTeamId: agents.ownerTeamId })
        .from(agents)
        .innerJoin(teams, and(eq(teams.id, agents.ownerTeamId), eq(teams.companyId, agents.companyId)))
        .where(
          and(
            eq(agents.companyId, companyId),
            eq(agents.id, agentId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1)
        .then((rows) => {
          if (rows[0]?.ownerTeamId) teamIds.add(rows[0].ownerTeamId);
        }),
    );
  }
  if (projectId) {
    queries.push(
      db
        .select({ ownerTeamId: projects.ownerTeamId })
        .from(projects)
        .innerJoin(teams, and(eq(teams.id, projects.ownerTeamId), eq(teams.companyId, projects.companyId)))
        .where(
          and(
            eq(projects.companyId, companyId),
            eq(projects.id, projectId),
            isNull(teams.archivedAt),
          ),
        )
        .limit(1)
        .then((rows) => {
          if (rows[0]?.ownerTeamId) teamIds.add(rows[0].ownerTeamId);
        }),
    );
  }
  if (queries.length > 0) await Promise.all(queries);
  return [...teamIds];
}

/** The display name of a budget scope, as budget incidents show it. */
export async function budgetScopeName(db: Db, scopeType: BudgetScopeType, scopeId: string): Promise<string> {
  const scope = await resolveScopeRecord(db, scopeType, scopeId);
  return normalizeScopeName(scopeType, scope.name);
}

/** Filter in PostgreSQL so one run never loads unrelated agents' policies. */
export function budgetPoliciesForRun(
  companyId: string,
  agentId: string | null,
  projectId: string | null,
  teamIds: readonly string[] = [],
) {
  return or(
    and(eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, companyId)),
    agentId ? and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, agentId)) : undefined,
    projectId ? and(eq(budgetPolicies.scopeType, "project"), eq(budgetPolicies.scopeId, projectId)) : undefined,
    teamIds.length > 0 ? and(eq(budgetPolicies.scopeType, "team"), inArray(budgetPolicies.scopeId, [...teamIds])) : undefined,
  );
}

export function buildCandidateBudgetPoliciesQuery(
  db: Db,
  companyId: string,
  agentId: string | null,
  projectId: string | null,
) {
  return db.select().from(budgetPolicies).where(and(
    eq(budgetPolicies.companyId, companyId),
    or(
      budgetPoliciesForRun(companyId, agentId, projectId, []),
      eq(budgetPolicies.scopeType, "team"),
    ),
  ));
}

export type RetainedBudgetScopeRows = {
  company?: Parameters<typeof companyScopeRecord>[0];
  agent?: Parameters<typeof agentScopeRecord>[0] & { id: string; lifecycleState?: string };
  project?: Parameters<typeof projectScopeRecord>[0] & { id: string };
  candidatePolicies?: PolicyRow[];
  lockedReservation?: typeof budgetReservations.$inferSelect | null;
};

/** `runId` names the run being admitted, so its own pending accounting never holds it. */
type AdmissionContext = { issueId?: string | null; projectId?: string | null; runId?: string | null;
  /** The caller continues work that was already admitted: a validated
   * recovery owner, or a running run's own tool mutations. It reuses its
   * original reservation, so other runs' holds filling the budget never
   * refuse it. Hard stops and pauses still apply. */
  admittedRecovery?: boolean;
  /** Company, agent, and project rows the caller read under lock in this transaction, so admission does not re-read them. */
  retainedScopeRows?: RetainedBudgetScopeRows;
  preloadedCandidatePolicies?: PolicyRow[] };

function admissionScopeRecord(db: Db, companyId: string, scope: { scopeType: BudgetScopeType; scopeId: string },
  retained: AdmissionContext["retainedScopeRows"]): Promise<ScopeRecord> | ScopeRecord {
  if (scope.scopeType === "company" && retained?.company?.companyId === scope.scopeId) return companyScopeRecord(retained.company);
  if (scope.scopeType === "agent" && retained?.agent?.id === scope.scopeId && retained.agent.companyId === companyId) {
    return agentScopeRecord(retained.agent);
  }
  if (scope.scopeType === "project" && retained?.project?.id === scope.scopeId && retained.project.companyId === companyId) {
    return projectScopeRecord(retained.project);
  }
  return resolveScopeRecord(db, scope.scopeType, scope.scopeId);
}

async function readAdmissionScopes(db: Db, companyId: string, agentId: string | null, context?: AdmissionContext) {
  const baseScopes: Array<{ scopeType: BudgetScopeType; scopeId: string }> = [
    { scopeType: "company", scopeId: companyId },
    ...(agentId ? [{ scopeType: "agent" as const, scopeId: agentId }] : []),
    ...(context?.projectId ? [{ scopeType: "project" as const, scopeId: context.projectId }] : []),
  ];
  const preloadedCandidatePolicies =
    context?.preloadedCandidatePolicies ?? context?.retainedScopeRows?.candidatePolicies;
  const [baseRecords, candidatePolicies] = await Promise.all([
    Promise.all(baseScopes.map(scope => admissionScopeRecord(db, companyId, scope, context?.retainedScopeRows))),
    preloadedCandidatePolicies !== undefined
      ? Promise.resolve(preloadedCandidatePolicies)
      : buildCandidateBudgetPoliciesQuery(db, companyId, agentId, context?.projectId ?? null),
  ]);
  const hasTeamPolicies = candidatePolicies.some((policy) => policy.scopeType === "team");
  let teamIds: string[] = [];
  let teamRecords: ScopeRecord[] = [];
  if (hasTeamPolicies) {
    teamIds = await resolveActiveTeamIdsForRun(db, companyId, agentId, context?.projectId ?? null);
    if (teamIds.length > 0) {
      teamRecords = await Promise.all(
        teamIds.map((teamId) => admissionScopeRecord(db, companyId, { scopeType: "team", scopeId: teamId }, context?.retainedScopeRows)),
      );
    }
  }
  const teamIdSet = new Set(teamIds);
  const policies = candidatePolicies.filter(
    (policy) => policy.scopeType !== "team" || teamIdSet.has(policy.scopeId),
  );
  const scopes: Array<{ scopeType: BudgetScopeType; scopeId: string }> = [
    baseScopes[0]!,
    ...teamIds.map((teamId) => ({ scopeType: "team" as const, scopeId: teamId })),
    ...baseScopes.slice(1),
  ];
  const records = [baseRecords[0]!, ...teamRecords, ...baseRecords.slice(1)];
  if (records.some(scope => scope.companyId !== companyId)) throw notFound("Budget scope not found");
  return { scopes, records, policies };
}

function scopePauseBlock(scopeType: BudgetScopeType, scopeId: string, scope: ScopeRecord, hasPolicies: boolean) {
  const cause: InvocationBlockCause = scopeType === "company" && scope.paused ? "company_paused" : "budget_exhausted";
  if (scopeType !== "agent" && scopeType !== "team" && scope.paused && scope.pauseReason !== "budget") {
    return { scopeType, scopeId, scopeName: scope.name, cause, reason: `${scopeType === "company" ? "Company" : "Project"} is paused and cannot start new work.` };
  }
  if (scope.paused && scope.pauseReason === "budget" && !hasPolicies) {
    return { scopeType, scopeId, scopeName: scope.name, cause, reason: "Budget pause requires a policy or an explicit operator resume." };
  }
  return null;
}

function unpricedUsageBlocks(policy: Pick<PolicyRow, "unpricedUsagePolicy">, observed: ObservedSpend) {
  return policy.unpricedUsagePolicy !== "allow"
    && (observed.unpricedEventCount > 0 || observed.unknownBrowserRunCount > 0);
}

function shouldResolveSoftIncident(policy: PolicyRow, observed: ObservedSpend) {
  return !policy.isActive || !policy.notifyEnabled
    || compareCents(observed.totalExact, Math.ceil(policy.amount * policy.warnPercent / 100)) < 0;
}

/** Spend reached the limit, or an agent's own policy blocks its unpriced usage.
 * Only this pauses a scope or stops all of its running work. */
function hardStopReached(policy: Pick<PolicyRow, "scopeType" | "isActive" | "hardStopEnabled" | "amount" | "unpricedUsagePolicy">, observed: Awaited<ReturnType<typeof computeObservedSpend>>) {
  if (!policy.isActive || !policy.hardStopEnabled || policy.amount <= 0) return false;
  return compareCents(observed.totalExact, policy.amount) >= 0
    || (policy.scopeType === "agent" && unpricedUsageBlocks(policy, observed));
}

function unpricedUsageEnforced(policy: PolicyRow, observed: ObservedSpend) {
  return policy.isActive && policy.hardStopEnabled && policy.amount > 0 && unpricedUsageBlocks(policy, observed);
}

function needsBudgetDecision(policy: PolicyRow, observed: ObservedSpend) {
  return hardStopReached(policy, observed) || unpricedUsageEnforced(policy, observed);
}

export async function policyNeedsBudgetDecision(db: Db, policy: PolicyRow) {
  return needsBudgetDecision(policy, await computeObservedSpend(db, policy));
}

async function unpricedUsageBlocksAgent(db: Db, policy: PolicyRow, agentId: string | null, now?: Date) {
  const [sources] = await listUnpricedUsageSources(db, [policy], now);
  if (sources!.some(source => source.agentId === agentId)) return "unpriced_usage" as const;
  if (sources!.length === 0 || !agentId) return null;
  return (await agentsWaitingForPricedUsage(db, [policy], agentId)).size > 0 ? "new_agent" as const : null;
}

async function unpricedUsagePolicies(db: Db, companyId: string) {
  return db.select().from(budgetPolicies).where(and(
    eq(budgetPolicies.companyId, companyId), inArray(budgetPolicies.scopeType, ["company", "team"]),
    eq(budgetPolicies.metric, "billed_cents"), eq(budgetPolicies.isActive, true), eq(budgetPolicies.hardStopEnabled, true),
    sql`${budgetPolicies.amount} > 0`, sql`${budgetPolicies.unpricedUsagePolicy} <> 'allow'`,
    sql`(${budgetPolicies.scopeType} <> 'team' or exists (select 1 from ${teams}
      where ${teams.id} = ${budgetPolicies.scopeId} and ${teams.archivedAt} is null))`,
  ));
}

export async function reconcileUnpricedUsageHolds(db: Db, companyId: string, publications: ActivityPublication[], now = new Date()) {
  const policies = await unpricedUsagePolicies(db, companyId);
  const blocked = new Set<string>();
  const sources = await listUnpricedUsageSources(db, policies, now);
  for (const source of sources.flat()) if (source.agentId) blocked.add(source.agentId);
  const waiting = await agentsWaitingForPricedUsage(db, policies.filter((_, index) => sources[index]!.length > 0));
  for (const agentIds of waiting.values()) for (const agentId of agentIds) blocked.add(agentId);
  const isHeld = sql<boolean>`${agents.lifecycleHolds} @> '["budget_unpriced"]'::jsonb`;
  const candidates = await db.select({ id: agents.id, held: isHeld }).from(agents).where(and(
    eq(agents.companyId, companyId),
    notInArray(agents.lifecycleState, ["pending_approval", "terminating", "cleaning_up", "terminated", "rejected"]),
    or(isHeld, blocked.size > 0 ? inUuidArray(agents.id, [...blocked]) : undefined),
  )).orderBy(agents.id);
  const released = candidates.filter(agent => agent.held && !blocked.has(agent.id)).map(agent => agent.id);
  const added = candidates.filter(agent => !agent.held && blocked.has(agent.id)).map(agent => agent.id);
  if (released.length + added.length === 0) return;
  const locked = await withoutWaitingForBudgetControl(() => db.select().from(agents)
    .where(inUuidArray(agents.id, [...released, ...added])).orderBy(agents.id).for("no key update", { noWait: true }));
  if (released.length > 0) {
    await promoteDeferredWorkIntents(db, { companyId, trigger: "pause_lifted" });
    await notifyRunDispatch(db, { companyId, everyTask: true });
  } else await notifyRunDispatch(db, { companyId });
  await notifyDeferredExecutionEligibility(db, { companyId });
  const { applyUnpricedUsageHoldsInTransaction } = await import("./agent-lifecycle.js");
  await applyUnpricedUsageHoldsInTransaction(db, companyId, locked, blocked, publications);
}

export async function describeAgentUnpricedUsage(db: Db, companyId: string, agentId: string): Promise<AgentUnpricedUsage> {
  const policies = await unpricedUsagePolicies(db, companyId);
  const sources = await listUnpricedUsageSources(db, policies);
  const own = sources.map(rows => rows.filter(source => source.agentId === agentId));
  const waiting = await agentsWaitingForPricedUsage(db, policies.filter((_, index) => sources[index]!.length > 0));
  const blocking = policies.filter((policy, index) => own[index]!.length > 0 || waiting.get(policy.id)?.has(agentId));
  if (blocking.length === 0) return { cause: null, models: [], policies: [] };
  const [companyRows, teamRows] = await Promise.all([
    db.select({ id: companies.id, name: companies.name }).from(companies).where(eq(companies.id, companyId)),
    db.select({ id: teams.id, name: teams.name }).from(teams).where(and(eq(teams.companyId, companyId),
      inUuidArray(teams.id, blocking.filter(policy => policy.scopeType === "team").map(policy => policy.scopeId)))),
  ]);
  const names = new Map([...companyRows, ...teamRows].map(row => [row.id, row.name]));
  const models = new Set(own.flat().flatMap(source => source.model && source.model !== "unknown" ? [source.model] : []));
  return {
    cause: own.some(rows => rows.length > 0) ? "unpriced_usage" : "new_agent",
    models: [...models].sort(),
    policies: blocking.map(policy => ({ scopeType: policy.scopeType as BudgetScopeType, scopeId: policy.scopeId,
      scopeName: normalizeScopeName(policy.scopeType as BudgetScopeType, names.get(policy.scopeId) ?? ""),
      metric: policy.metric as BudgetMetric, windowKind: policy.windowKind as BudgetWindowKind })),
  };
}

export async function policyBlocks(db: Db, policy: PolicyRow) {
  if (!policy.isActive || !policy.hardStopEnabled || policy.amount <= 0) return false;
  return hardStopReached(policy, await computeObservedSpend(db, policy));
}

/** Supplemental handoff check after authoritative accounting admission commits.
 * Read only: the caller can hold issue/run ownership, so this must never take
 * the company lock, reconcile holds, or deliver effects. A later concurrent
 * charge targets already-admitted work through the normal durable Stop path. */
/** Load active hard-stop billed_cents budget policies for a held reservation's
 * company, agent, and project in one query so callers holding the run lock can
 * pipeline it alongside scope validation. */
export function loadActiveHardStopBudgetPoliciesForReservation(
  db: Db,
  input: { companyId: string; agentId: string; runId: string; reservationId: string },
) {
  return db.select().from(budgetPolicies).where(and(
    eq(budgetPolicies.companyId, input.companyId),
    eq(budgetPolicies.isActive, true),
    eq(budgetPolicies.hardStopEnabled, true),
    eq(budgetPolicies.metric, "billed_cents"),
    sql`${budgetPolicies.amount} > 0`,
    or(
      and(eq(budgetPolicies.scopeType, "company"), eq(budgetPolicies.scopeId, input.companyId)),
      and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, input.agentId)),
      and(
        eq(budgetPolicies.scopeType, "project"),
        sql`${budgetPolicies.scopeId} = (
          select ${budgetReservations.projectId}
          from ${budgetReservations}
          where ${budgetReservations.id} = ${input.reservationId}
            and ${budgetReservations.companyId} = ${input.companyId}
            and ${budgetReservations.runId} = ${input.runId}
            and ${budgetReservations.agentId} = ${input.agentId}
            and ${budgetReservations.state} = 'held'
          limit 1
        )`,
      ),
      and(
        eq(budgetPolicies.scopeType, "team"),
        sql`exists (
          select 1 from ${teams} t
          where t.id = ${budgetPolicies.scopeId}
            and t.company_id = ${input.companyId}
            and t.archived_at is null
            and (
              exists (
                select 1 from ${teamMembers} tm
                where tm.company_id = ${input.companyId}
                  and tm.team_id = t.id
                  and tm.subject_type = 'agent'
                  and tm.subject_id = ${input.agentId}
              )
              or exists (
                select 1 from ${agents} a
                where a.company_id = ${input.companyId}
                  and a.id = ${input.agentId}
                  and a.owner_team_id = t.id
              )
              or exists (
                select 1 from ${budgetReservations} br
                inner join ${projects} p
                  on p.id = br.project_id
                  and p.company_id = ${input.companyId}
                where br.id = ${input.reservationId}
                  and br.company_id = ${input.companyId}
                  and br.run_id = ${input.runId}
                  and br.agent_id = ${input.agentId}
                  and br.state = 'held'
                  and p.owner_team_id = t.id
              )
            )
        )`,
      ),
    ),
  ));
}

export async function recheckAdmittedRunBudgetReadOnly(db: Db, input: {
  companyId: string; agentId: string; runId: string; projectId: string | null; reservationId: string;
  reservationAmountCents?: typeof budgetReservations.$inferSelect["amountCents"];
  /** Pre-fetched active hard-stop policies from the same transaction snapshot. */
  preloadedPolicies?: PolicyRow[];
  /** See AdmissionContext.admittedRecovery. */
  admittedRecovery?: boolean;
}): Promise<string | null> {
  return withBudgetSpan("budget.admission.evaluate", async () => {
    const policiesQuery = async () => {
      const teamIds = await resolveActiveTeamIdsForRun(db, input.companyId, input.agentId, input.projectId);
      return db.select().from(budgetPolicies).where(and(eq(budgetPolicies.companyId, input.companyId),
        eq(budgetPolicies.isActive, true), eq(budgetPolicies.hardStopEnabled, true), eq(budgetPolicies.metric, "billed_cents"),
        sql`${budgetPolicies.amount} > 0`, budgetPoliciesForRun(input.companyId, input.agentId, input.projectId, teamIds)));
    };
    let reservationAmountCents = input.reservationAmountCents;
    let policies: PolicyRow[];
    if (reservationAmountCents !== undefined) {
      policies = input.preloadedPolicies ?? await policiesQuery();
    } else {
      const [[reservation], loadedPolicies] = await Promise.all([
        db.select({ amountCents: budgetReservations.amountCents }).from(budgetReservations).where(and(
          eq(budgetReservations.id, input.reservationId), eq(budgetReservations.companyId, input.companyId),
          eq(budgetReservations.runId, input.runId), eq(budgetReservations.agentId, input.agentId),
          sql`${budgetReservations.projectId} is not distinct from ${input.projectId}::uuid`,
          eq(budgetReservations.state, "held"),
        )),
        input.preloadedPolicies ? Promise.resolve(input.preloadedPolicies) : policiesQuery(),
      ]);
      if (!reservation) return "Provider dispatch no longer owns a held budget reservation";
      reservationAmountCents = reservation.amountCents;
      policies = loadedPolicies;
    }
    if (policies.length === 0) return null;
    const observations = await computeObservedSpends(db, policies);
    for (const [index, policy] of policies.entries()) {
      const observed = observations[index];
      if (hardStopReached(policy, observed) || (unpricedUsageEnforced(policy, observed) && await unpricedUsageBlocksAgent(db, policy, input.agentId)))
        return "Applicable budget no longer permits provider work";
      // An owned recovery reuses the hold reserveRunBudget already admitted;
      // other runs' holds filling the budget must not refuse it.
      if (input.admittedRecovery) continue;
      const capacity = compareCents(addCents(observed.ledgerCents, observed.effectiveHeldCents), policy.amount);
      if (capacity > 0 || (compareCents(reservationAmountCents, 0) === 0 && capacity >= 0))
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
    guidance: "Resolve pending or unpriced accounting, raise the budget on the Budgets page, or keep the scope paused.",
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

async function filterAgentsClearOfHardStops(
  database: Db,
  companyId: string,
  agentIds: readonly string[],
  now: Date,
): Promise<string[]> {
  const uniqueAgentIds = [...new Set(agentIds.filter(Boolean))];
  if (uniqueAgentIds.length === 0) return [];

  const [companyPolicies, agentPolicies, membershipRows, ownedAgentRows] = await Promise.all([
    database
      .select()
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.scopeType, "company"),
          eq(budgetPolicies.scopeId, companyId),
          eq(budgetPolicies.isActive, true),
          eq(budgetPolicies.hardStopEnabled, true),
        ),
      ),
    database
      .select()
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.scopeType, "agent"),
          inArray(budgetPolicies.scopeId, uniqueAgentIds),
          eq(budgetPolicies.isActive, true),
          eq(budgetPolicies.hardStopEnabled, true),
        ),
      ),
    database
      .select({
        agentId: teamMembers.subjectId,
        teamId: teamMembers.teamId,
      })
      .from(teamMembers)
      .innerJoin(
        teams,
        and(eq(teams.id, teamMembers.teamId), eq(teams.companyId, teamMembers.companyId)),
      )
      .where(
        and(
          eq(teamMembers.companyId, companyId),
          eq(teamMembers.subjectType, "agent"),
          inArray(teamMembers.subjectId, uniqueAgentIds),
          isNull(teams.archivedAt),
        ),
      ),
    database
      .select({
        id: agents.id,
        ownerTeamId: agents.ownerTeamId,
      })
      .from(agents)
      .innerJoin(
        teams,
        and(eq(teams.id, agents.ownerTeamId), eq(teams.companyId, agents.companyId)),
      )
      .where(
        and(
          eq(agents.companyId, companyId),
          inArray(agents.id, uniqueAgentIds),
          isNull(teams.archivedAt),
        ),
      ),
  ]);

  const teamsByAgent = new Map<string, Set<string>>();
  const allTeamIds = new Set<string>();
  for (const row of membershipRows) {
    let set = teamsByAgent.get(row.agentId);
    if (!set) {
      set = new Set();
      teamsByAgent.set(row.agentId, set);
    }
    set.add(row.teamId);
    allTeamIds.add(row.teamId);
  }
  for (const row of ownedAgentRows) {
    if (!row.ownerTeamId) continue;
    let set = teamsByAgent.get(row.id);
    if (!set) {
      set = new Set();
      teamsByAgent.set(row.id, set);
    }
    set.add(row.ownerTeamId);
    allTeamIds.add(row.ownerTeamId);
  }

  const teamPolicies = allTeamIds.size > 0
    ? await database
        .select()
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.scopeType, "team"),
            inArray(budgetPolicies.scopeId, [...allTeamIds]),
            eq(budgetPolicies.isActive, true),
            eq(budgetPolicies.hardStopEnabled, true),
          ),
        )
    : [];

  const allPolicies = [...companyPolicies, ...agentPolicies, ...teamPolicies];
  if (allPolicies.length === 0) return uniqueAgentIds;

  const observations = await computeObservedSpends(database, allPolicies, now);
  let companyBlocked = false;
  const blockedAgentIds = new Set<string>();
  const blockedTeamIds = new Set<string>();

  for (let i = 0; i < allPolicies.length; i += 1) {
    const candidate = allPolicies[i]!;
    if (!hardStopReached(candidate, observations[i])) continue;
    if (candidate.scopeType === "company") {
      companyBlocked = true;
      break;
    }
    if (candidate.scopeType === "agent") {
      blockedAgentIds.add(candidate.scopeId);
    } else if (candidate.scopeType === "team") {
      blockedTeamIds.add(candidate.scopeId);
    }
  }

  if (companyBlocked) return [];
  return uniqueAgentIds.filter((agentId) => {
    if (blockedAgentIds.has(agentId)) return false;
    const agentTeams = teamsByAgent.get(agentId);
    if (agentTeams) {
      for (const teamId of agentTeams) {
        if (blockedTeamIds.has(teamId)) return false;
      }
    }
    return true;
  });
}

async function filterProjectsClearOfHardStops(
  database: Db,
  companyId: string,
  projectIds: readonly string[],
  now: Date,
): Promise<string[]> {
  const uniqueProjectIds = [...new Set(projectIds.filter(Boolean))];
  if (uniqueProjectIds.length === 0) return [];

  const [companyPolicies, projectPolicies, projectRows] = await Promise.all([
    database
      .select()
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.scopeType, "company"),
          eq(budgetPolicies.scopeId, companyId),
          eq(budgetPolicies.isActive, true),
          eq(budgetPolicies.hardStopEnabled, true),
        ),
      ),
    database
      .select()
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.scopeType, "project"),
          inArray(budgetPolicies.scopeId, uniqueProjectIds),
          eq(budgetPolicies.isActive, true),
          eq(budgetPolicies.hardStopEnabled, true),
        ),
      ),
    database
      .select({ id: projects.id, ownerTeamId: projects.ownerTeamId })
      .from(projects)
      .innerJoin(
        teams,
        and(eq(teams.id, projects.ownerTeamId), eq(teams.companyId, projects.companyId)),
      )
      .where(
        and(
          eq(projects.companyId, companyId),
          inArray(projects.id, uniqueProjectIds),
          isNull(teams.archivedAt),
        ),
      ),
  ]);

  const ownerTeamByProject = new Map<string, string>();
  const ownerTeamIds = new Set<string>();
  for (const row of projectRows) {
    if (!row.ownerTeamId) continue;
    ownerTeamByProject.set(row.id, row.ownerTeamId);
    ownerTeamIds.add(row.ownerTeamId);
  }

  const teamPolicies = ownerTeamIds.size > 0
    ? await database
        .select()
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.scopeType, "team"),
            inArray(budgetPolicies.scopeId, [...ownerTeamIds]),
            eq(budgetPolicies.isActive, true),
            eq(budgetPolicies.hardStopEnabled, true),
          ),
        )
    : [];

  const allPolicies = [...companyPolicies, ...projectPolicies, ...teamPolicies];
  if (allPolicies.length === 0) return uniqueProjectIds;

  const observations = await computeObservedSpends(database, allPolicies, now);
  let companyBlocked = false;
  const blockedProjectIds = new Set<string>();
  const blockedTeamIds = new Set<string>();

  for (let i = 0; i < allPolicies.length; i += 1) {
    const candidate = allPolicies[i]!;
    if (!hardStopReached(candidate, observations[i])) continue;
    if (candidate.scopeType === "company") {
      companyBlocked = true;
      break;
    }
    if (candidate.scopeType === "project") {
      blockedProjectIds.add(candidate.scopeId);
    } else if (candidate.scopeType === "team") {
      blockedTeamIds.add(candidate.scopeId);
    }
  }

  if (companyBlocked) return [];
  return uniqueProjectIds.filter((projectId) => {
    if (blockedProjectIds.has(projectId)) return false;
    const ownerTeamId = ownerTeamByProject.get(projectId);
    if (ownerTeamId && blockedTeamIds.has(ownerTeamId)) return false;
    return true;
  });
}

/**
 * Reconciles budget holds for agents whose team membership or team ownership
 * changed (e.g., removed from a budget-paused team or team archived). Clears a
 * stale `budget` hold only when no remaining applicable company, agent, or
 * active team policy is currently hard-stopped.
 */
export async function holdAgentCreatedByAgent(db: Db, creatorAgentId: string, agent: { id: string; companyId: string; name: string; role: string }) {
  await logActivity(db, { companyId: agent.companyId, actorType: "agent", actorId: creatorAgentId, agentId: creatorAgentId, action: "agent.created",
    entityType: "agent", entityId: agent.id, details: { name: agent.name, role: agent.role } });
  await reconcileAgentsBudgetHolds(db, agent.companyId, [agent.id]).catch((err) => {
    logger.warn({ err, companyId: agent.companyId, agentId: agent.id }, "Budget hold for a new agent remains pending");
  });
}

export async function reconcileAgentsBudgetHolds(
  db: Db,
  companyId: string,
  agentIds: readonly string[],
): Promise<void> {
  await withOperationAccountingTransaction(db, companyId, (tx, unpricedPublications) =>
    reconcileUnpricedUsageHolds(tx, companyId, unpricedPublications));
  const uniqueAgentIds = [...new Set(agentIds.filter(Boolean))];
  if (uniqueAgentIds.length === 0) return;
  const now = new Date();
  const publications: ActivityPublication[] = [];
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const clearAgentIds = await filterAgentsClearOfHardStops(tx, companyId, uniqueAgentIds, now);
    if (clearAgentIds.length === 0) return;
    const { applyAgentBudgetHoldInTransaction } = await import("./agent-lifecycle.js");
    for (const agentId of clearAgentIds) {
      await applyAgentBudgetHoldInTransaction(tx, companyId, agentId, false, publications);
    }
  });
  for (const publication of publications) {
    publishActivity(publication);
  }
}

export async function reconcileProjectsBudgetHolds(
  db: Db,
  companyId: string,
  projectIds: readonly string[],
): Promise<void> {
  const uniqueProjectIds = [...new Set(projectIds.filter(Boolean))];
  if (uniqueProjectIds.length === 0) return;

  const now = new Date();
  await db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Db;
    const clearProjectIds = await filterProjectsClearOfHardStops(tx, companyId, uniqueProjectIds, now);
    if (clearProjectIds.length === 0) return;
    await tx
      .update(projects)
      .set({
        pausedAt: null,
        pauseReason: null,
        updatedAt: now,
      })
      .where(
        and(
          eq(projects.companyId, companyId),
          inArray(projects.id, clearProjectIds),
          eq(projects.pauseReason, "budget"),
        ),
      );
  });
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

    if (policy.scopeType === "team") {
      const [memberAgents, ownedAgents, ownedProjects] = await Promise.all([
        db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, policy.companyId),
              eq(teamMembers.teamId, policy.scopeId),
              eq(teamMembers.subjectType, "agent"),
            ),
          ),
        db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, policy.companyId), eq(agents.ownerTeamId, policy.scopeId))),
        db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.companyId, policy.companyId),
              eq(projects.ownerTeamId, policy.scopeId),
              isNull(projects.pausedAt),
            ),
          ),
      ]);
      const teamAgentIds = new Set<string>([
        ...memberAgents.map((r) => r.subjectId),
        ...ownedAgents.map((r) => r.id),
      ]);
      if (teamAgentIds.size > 0 || ownedProjects.length > 0) {
        await notifyRunDispatch(db, { companyId: policy.companyId });
        await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
      }
      if (teamAgentIds.size > 0) {
        const { applyAgentBudgetHoldInTransaction } = await import("./agent-lifecycle.js");
        for (const agentId of teamAgentIds) {
          await applyAgentBudgetHoldInTransaction(db, policy.companyId, agentId, true, publications);
        }
      }
      if (ownedProjects.length > 0) {
        await db
          .update(projects)
          .set({
            pauseReason: "budget",
            pausedAt: now,
            updatedAt: now,
          })
          .where(
            and(
              eq(projects.companyId, policy.companyId),
              inArray(projects.id, ownedProjects.map((p) => p.id)),
              isNull(projects.pausedAt),
            ),
          );
      }
      return;
    }

    const scope = await resolveScopeRecord(db, "company", policy.scopeId);
    if (scope.paused) return;
    await notifyRunDispatch(db, { companyId: policy.companyId });
    await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
    await notifyCompanyRetentionWork(db, policy.companyId);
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
      const clearAgentIds = await filterAgentsClearOfHardStops(db, policy.companyId, [policy.scopeId], now);
      if (clearAgentIds.length === 0) return;
      const { applyAgentBudgetHoldInTransaction } = await import("./agent-lifecycle.js");
      await applyAgentBudgetHoldInTransaction(db, policy.companyId, policy.scopeId, false, publications);
      return;
    }

    if (policy.scopeType === "project") {
      const clearProjectIds = await filterProjectsClearOfHardStops(db, policy.companyId, [policy.scopeId], now);
      if (clearProjectIds.length === 0) return;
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

    if (policy.scopeType === "team") {
      const [memberAgents, ownedAgents, ownedProjects] = await Promise.all([
        db
          .select({ subjectId: teamMembers.subjectId })
          .from(teamMembers)
          .where(
            and(
              eq(teamMembers.companyId, policy.companyId),
              eq(teamMembers.teamId, policy.scopeId),
              eq(teamMembers.subjectType, "agent"),
            ),
          ),
        db
          .select({ id: agents.id })
          .from(agents)
          .where(and(eq(agents.companyId, policy.companyId), eq(agents.ownerTeamId, policy.scopeId))),
        db
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              eq(projects.companyId, policy.companyId),
              eq(projects.ownerTeamId, policy.scopeId),
              eq(projects.pauseReason, "budget"),
            ),
          ),
      ]);
      const teamAgentIds = [...new Set<string>([
        ...memberAgents.map((r) => r.subjectId),
        ...ownedAgents.map((r) => r.id),
      ])];
      const [clearAgentIds, clearProjectIds] = await Promise.all([
        filterAgentsClearOfHardStops(db, policy.companyId, teamAgentIds, now),
        filterProjectsClearOfHardStops(db, policy.companyId, ownedProjects.map((p) => p.id), now),
      ]);
      if (clearAgentIds.length > 0 || clearProjectIds.length > 0) {
        await notifyRunDispatch(db, { companyId: policy.companyId, everyTask: true });
        await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
      }
      if (clearAgentIds.length > 0) {
        const { applyAgentBudgetHoldInTransaction } = await import("./agent-lifecycle.js");
        for (const agentId of clearAgentIds) {
          await applyAgentBudgetHoldInTransaction(db, policy.companyId, agentId, false, publications);
        }
      }
      if (clearProjectIds.length > 0) {
        await db
          .update(projects)
          .set({
            pauseReason: null,
            pausedAt: null,
            updatedAt: now,
          })
          .where(
            and(
              eq(projects.companyId, policy.companyId),
              inArray(projects.id, clearProjectIds),
              eq(projects.pauseReason, "budget"),
            ),
          );
      }
      return;
    }

    await notifyDeliveryWork(db, DELIVERY_QUEUES.skillSourceSync);
    const scope = await resolveScopeRecord(db, "company", policy.scopeId);
    if (scope.pauseReason !== "budget") return;
    await notifyMuseContactVerification(db,{companyId:policy.companyId});
    await notifyRunDispatch(db, { companyId: policy.companyId, everyTask: true });
    await notifyDeferredExecutionEligibility(db, { companyId: policy.companyId });
    await notifyCompanyRetentionWork(db, policy.companyId);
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

  function buildPolicySummary(policy: OverviewPolicyPayload, scope: ScopeRecord, observed: ObservedSpend): BudgetPolicySummary {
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
      ...(policy.scopeType === "team" && !hardStopReached(policy, observed)
        ? { paused: false, pauseReason: null } : { paused: scope.paused, pauseReason: scope.pauseReason }),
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
      .leftJoin(teams, and(eq(budgetIncidents.scopeType, "team"), eq(budgetIncidents.scopeId, teams.id)))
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
    const title = scopeType === "company" ? "Company" : scopeType === "agent" ? "Agent" : scopeType === "team" ? "Team" : "Project";
    const cause: InvocationBlockCause = scopeType === "company" && scope.paused ? "company_paused" : "budget_exhausted";
    for (const [index, policy] of policies.entries()) {
      const observed = observations[index];
      if (hardStopReached(policy, observed)) {
        await createIncidentIfNeeded(policy, "hard", observed);
        await pauseAndCancelScopeForBudget(
          policy,
          policy.metric === "attempted_runs" ? false : !scope.budgetHeld,
        );
        if (scopeType === "agent" && unpricedUsageBlocks(policy, observed)) {
          return { scopeType, scopeId, scopeName: scope.name, cause, reason: `${title} cannot start work because recorded usage has no reliable price.` };
        }
        return { scopeType, scopeId, scopeName: scope.name, cause, reason: scopeType === "project"
          ? "Project cannot start work because its budget hard-stop is still exceeded."
          : scopeType === "team"
            ? "Team cannot start work because its budget hard-stop is still exceeded."
            : `${title} is paused because its budget hard-stop was reached.` };
      }
      // A closed UTC window, inactive policy, or budget raise releases only
      // budget-owned pauses. Manual pauses remain operator decisions.
      if (unpricedUsageEnforced(policy, observed)) await createIncidentIfNeeded(policy, "hard", observed);
      else await resolveOpenIncidentsForPolicy(policy.id, policy.companyId, "approved", "budget_service", "hard");
      if (shouldResolveSoftIncident(policy, observed)) {
        await resolveOpenIncidentsForPolicy(policy.id, policy.companyId, "approved", "budget_service", "soft");
      }
    }
    if (scopeType === "company" || scopeType === "team") await reconcileUnpricedUsageHolds(db, companyId, publications, now);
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

    if (needsBudgetDecision(policy, observed)) {
      if (hardStopReached(policy, observed)) await resolveOpenSoftIncidents(policy.id, policy.companyId);
      const hardIncident = await createIncidentIfNeeded(policy, "hard", observed);
      if (pauseScope && hardStopReached(policy, observed)) {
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
    const teamIds = prepared ? [] : await resolveActiveTeamIdsForRun(db, companyId, agentId, projectId);
    const candidatePolicies = prepared?.policies ?? await db
      .select()
      .from(budgetPolicies)
      .where(
        and(
          eq(budgetPolicies.companyId, companyId),
          eq(budgetPolicies.isActive, true),
          budgetPoliciesForRun(companyId, agentId, projectId, teamIds),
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
    if (policies.some(policy => policy.scopeType === "company" || policy.scopeType === "team"))
      await reconcileUnpricedUsageHolds(db, companyId, publications, now);
  }

  async function evaluateAdmissionInTransaction(companyId: string, agentId: string | null,
    context?: AdmissionContext) {
    const { scopes, records, policies } = await readAdmissionScopes(db, companyId, agentId, context);
    const enforcedPolicies = policies.filter(
      (policy) => policy.isActive && policy.hardStopEnabled && policy.amount > 0,
    );
    const enforcedObservations = enforcedPolicies.length > 0
      ? await computeObservedSpends(db, enforcedPolicies, now, 128, { excludeRunId: context?.runId ?? null })
      : [];
    const reservationIndexes = enforcedPolicies
      .map((policy, i) => (policy.metric === "billed_cents" ? i : -1))
      .filter((i) => i >= 0);
    const admission = (block: Awaited<ReturnType<typeof reconcileScope>>) => ({ block,
      policies: reservationIndexes.map(i => enforcedPolicies[i]), observations: reservationIndexes.map(i => enforcedObservations[i]) });
    for (const [index, { scopeType, scopeId }] of scopes.entries()) {
      const scope = records[index];
      const cause: InvocationBlockCause = scopeType === "company" && scope.paused ? "company_paused" : "budget_exhausted";
      const hasAnyScopePolicy = policies.some(
        (policy) => policy.scopeType === scopeType && policy.scopeId === scopeId,
      );
      const pause = scopePauseBlock(scopeType, scopeId, scope, hasAnyScopePolicy);
      if (pause) return admission(pause);
      // Admission is independent of cleanup (SPEC 11.6, invariant 3): only a
      // reached hard stop or an explicit pause refuses work. Unfinished
      // accounting adds its bounded estimate to exposure, never a gate, and a
      // budget-owned scope hold with no reached hard stop is stale: the budget
      // worker releases it, admission does not wait for that.
      for (const [enforcedIndex, policy] of enforcedPolicies.entries()) {
        if (policy.scopeType !== scopeType || policy.scopeId !== scopeId) continue;
        const observed = enforcedObservations[enforcedIndex];
        const title = scopeType === "company" ? "Company" : scopeType === "agent" ? "Agent" : scopeType === "team" ? "Team" : "Project";
        if (hardStopReached(policy, observed)) return admission({ scopeType, scopeId, scopeName: scope.name, cause,
          reason: scopeType === "agent" && unpricedUsageBlocks(policy, observed) ? `${title} cannot start work because recorded usage has no reliable price.`
            : scopeType === "project" ? "Project cannot start work because its budget hard-stop is still exceeded."
              : scopeType === "team" ? "Team cannot start work because its budget hard-stop is still exceeded."
                : `${title} is paused because its budget hard-stop was reached.` });
        const unpricedBlock = unpricedUsageEnforced(policy, observed) ? await unpricedUsageBlocksAgent(db, policy, agentId, now) : null;
        if (unpricedBlock) return admission({ scopeType, scopeId, scopeName: scope.name,
          cause: "budget_exhausted", reason: unpricedBlock === "new_agent"
            ? "Agent cannot start work because another agent created it and this budget's recorded usage has no reliable price."
            : agentId ? "Agent cannot start work because its recorded usage has no reliable price."
            : `${title} cannot start this work because recorded usage has no reliable price.` });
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
          if (unpricedUsageEnforced(row, observed)) await createIncidentIfNeeded(row, "hard", observed);
          else await resolveOpenIncidentsForPolicy(row.id, row.companyId, "approved", actorUserId ?? "budget_service", "hard");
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
      if (row.scopeType === "company" || row.scopeType === "team") await reconcileUnpricedUsageHolds(db, companyId, publications, now);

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

    overview: async (
      companyId: string,
      scopeFilter?: { scopeType: BudgetScopeType; scopeId: string },
    ): Promise<BudgetOverview> => {
      const monthWindow = currentUtcMonthWindow(now);
      const nowIso = now.toISOString();
      const monthStartIso = monthWindow.start.toISOString();
      const monthEndIso = monthWindow.end.toISOString();
      const rolling24hStartIso = new Date(now.getTime() - rollingWindowDurationMs("rolling_24h")!).toISOString();
      const rolling72hStartIso = new Date(now.getTime() - rollingWindowDurationMs("rolling_72h")!).toISOString();
      const rolling7dTimeMs = now.getTime() - rollingWindowDurationMs("rolling_7d")!;
      const rolling7dStartIso = new Date(rolling7dTimeMs).toISOString();
      const earliestNonLifetimeStartIso =
        monthWindow.start.getTime() < rolling7dTimeMs ? monthStartIso : rolling7dStartIso;
      const latestNonLifetimeEndIso =
        monthWindow.end.getTime() > now.getTime() ? monthEndIso : nowIso;

      const scopeRecordFilter = (alias: SQL) =>
        scopeFilter
          ? sql`AND ${alias}.scope_type = ${scopeFilter.scopeType} AND ${alias}.scope_id = ${scopeFilter.scopeId}::uuid`
          : sql``;
      const agentOnlyFilter = (agentColumn: SQL) =>
        scopeFilter?.scopeType === "agent" ? sql`AND ${agentColumn} = ${scopeFilter.scopeId}::uuid` : sql``;
      const costEventScopeFilterSql =
        scopeFilter?.scopeType === "agent"
          ? sql`AND ce.agent_id = ${scopeFilter.scopeId}::uuid`
          : scopeFilter?.scopeType === "project"
            ? sql`AND ce.project_id = ${scopeFilter.scopeId}::uuid`
            : sql``;

      const projectedLiveCost = overviewNumericCentsSql(sql`hr.usage_json->'budgetExposure'->>'costCents'`);
      const legacyLiveCost = sql`case
        when coalesce(hr.usage_json->>'usageSource', 'per_run') <> 'session_cumulative'
          and coalesce(hr.usage_json->>'usageBasis', 'per_run') <> 'session_cumulative'
        then coalesce(
          ${overviewNumericCentsSql(sql`hr.usage_json->>'cacheAdjustedCostUsd'`, true)},
          ${overviewNumericCentsSql(sql`hr.usage_json->>'costUsdExact'`, true)},
          ${overviewNumericCentsSql(sql`hr.usage_json->>'costUsd'`, true)}
        )
        else null end`;
      const pendingRunLiveCostExpr = sql`CASE
        WHEN hr.cost_accounted_at IS NULL
          AND coalesce(hr.usage_json->>'billingType', '') NOT IN ('subscription_included', 'subscription')
        THEN CASE
          WHEN jsonb_typeof(hr.usage_json->'budgetExposure') = 'object'
            AND jsonb_typeof(hr.usage_json->'budgetExposure'->'sourceId') = 'string'
            AND jsonb_typeof(hr.usage_json->'budgetExposure'->'sequence') = 'number'
          THEN coalesce(${projectedLiveCost}, 0)
          ELSE coalesce(${projectedLiveCost}, ${legacyLiveCost}, 0)
        END
        ELSE 0
      END`;
      // Cheap scalar exclusions run inside each unpriced candidate branch so
      // zero-token metered rows are dropped before UNION deduplication and before
      // probing heartbeat_runs for lost-receipt exemptions.
      const unpricedCheapFilterExpr = sql`ce.cost_cents <= 0
        AND NOT (
          ce.billing_type IN ('metered_api', 'api', 'subscription')
          AND ce.input_tokens = 0
          AND ce.cached_input_tokens = 0
          AND ce.output_tokens = 0
        )`;
      const mtdScopedTotalsSql = (scopeType: "agent" | "project", scopeColumn: SQL) => sql`
        SELECT
          ${scopeType}::text AS scope_kind,
          scopes.scope_id,
          totals.total
        FROM (
          SELECT DISTINCT scope_id
          FROM billable_policies
          WHERE scope_type = ${scopeType}
            AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
        ) AS scopes
        CROSS JOIN LATERAL (
          SELECT coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE ce.company_id = ${companyId}
            AND ${scopeColumn} = scopes.scope_id
            AND ce.occurred_at >= ${monthStartIso}::timestamptz
            AND ce.occurred_at < ${monthEndIso}::timestamptz
        ) AS totals
      `;
      const lifetimeScopedTotalsSql = (scopeType: "agent" | "project", scopeColumn: SQL) => sql`
        SELECT scopes.scope_id, totals.total
        FROM (
          SELECT DISTINCT scope_id
          FROM billable_policies
          WHERE scope_type = ${scopeType} AND window_kind = 'lifetime'
        ) AS scopes
        CROSS JOIN LATERAL (
          SELECT coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE ce.company_id = ${companyId}
            AND ${scopeColumn} = scopes.scope_id
        ) AS totals
      `;
      const rollingScopedTotalsSql = (scopeType: "agent" | "project", scopeColumn: SQL) => sql`
        SELECT
          scopes.scope_id,
          totals.total_24h,
          totals.total_72h,
          totals.total_7d
        FROM (
          SELECT scope_id, min(w_start) AS min_start
          FROM billable_policies
          WHERE scope_type = ${scopeType}
            AND window_kind IN ('rolling_24h', 'rolling_72h', 'rolling_7d')
          GROUP BY scope_id
        ) AS scopes
        CROSS JOIN LATERAL (
          SELECT
            coalesce(sum(ce.cost_cents) FILTER (WHERE ce.occurred_at >= ${rolling24hStartIso}::timestamptz), 0)::text AS total_24h,
            coalesce(sum(ce.cost_cents) FILTER (WHERE ce.occurred_at >= ${rolling72hStartIso}::timestamptz), 0)::text AS total_72h,
            coalesce(sum(ce.cost_cents), 0)::text AS total_7d
          FROM ${costEvents} AS ce
          WHERE ce.company_id = ${companyId}
            AND ${scopeColumn} = scopes.scope_id
            AND ce.occurred_at >= ${rolling7dStartIso}::timestamptz
            AND ce.occurred_at >= scopes.min_start
            AND ce.occurred_at < ${nowIso}::timestamptz
        ) AS totals
      `;
      const unpricedCandidateBranchSql = (extraWhere: SQL) => sql`
        SELECT ce.id, ce.company_id, ce.agent_id, ce.project_id, ce.occurred_at, ce.heartbeat_run_id, ce.idempotency_key
        FROM ${costEvents} AS ce
        WHERE ce.company_id = ${companyId}
          AND ce.cost_status = 'unpriced'
          AND ce.billing_type <> 'subscription_included'
          ${extraWhere}
          AND ${unpricedCheapFilterExpr}
      `;
      const browserHoldExpr = sql`bur.result->'paperclipBudgetHold'`;
      const hasBrowserHoldExpr = sql`coalesce(jsonb_typeof(${browserHoldExpr}) = 'object'
        and ${browserHoldExpr}->>'invocationId' = bur.invocation_id::text, false)`;
      const legacyBrowserPendingExpr = sql`not ${hasBrowserHoldExpr} and bur.events_drained = 0
        and (bur.provider_run_id is not null or bur.status in ('creating', 'unknown', 'queued', 'dispatching', 'running'))`;
      const browserUncappedExpr = sql`case
        when ${browserHoldExpr}->>'uncapped' = 'false' then false
        when ${browserHoldExpr}->>'uncapped' = 'true' then true
        else coalesce(${overviewNumericCentsSql(sql`${browserHoldExpr}->>'amountCents'`)}, 0) = 0 end`;
      const browserDispatchedExpr = sql`(bur.provider_run_id is not null or ${browserHoldExpr}->>'dispatchCommittedAt' is not null)`;
      // Exact predicate of browser_use_runs_company_budget_unknown_idx so
      // PostgreSQL predicate_implied_by proves partial-index eligibility under force_generic_plan.
      const browserUnknownIndexPredicateSql = sql`(
        (coalesce(jsonb_typeof(bur.result->'paperclipBudgetHold') = 'object', false)
          AND (bur.result->'paperclipBudgetHold'->>'state') = 'held')
        OR (
          bur.events_drained = 0
          AND (bur.provider_run_id IS NOT NULL OR bur.status IN ('creating', 'unknown', 'queued', 'dispatching', 'running'))
        )
      )`;

      const queryRows = (await db.execute(sql`
        WITH policy_rows AS MATERIALIZED (
          SELECT
            row_number() OVER (ORDER BY bp.updated_at DESC) AS ord,
            bp.id,
            bp.company_id,
            bp.scope_type,
            bp.scope_id,
            bp.metric,
            bp.window_kind,
            bp.amount,
            bp.reservation_cents,
            bp.warn_percent,
            bp.hard_stop_enabled,
            bp.unpriced_usage_policy,
            bp.notify_enabled,
            bp.is_active,
            CASE bp.window_kind
              WHEN 'lifetime' THEN '-infinity'::timestamptz
              WHEN 'rolling_24h' THEN ${rolling24hStartIso}::timestamptz
              WHEN 'rolling_72h' THEN ${rolling72hStartIso}::timestamptz
              WHEN 'rolling_7d' THEN ${rolling7dStartIso}::timestamptz
              ELSE ${monthStartIso}::timestamptz
            END AS w_start,
            CASE bp.window_kind
              WHEN 'lifetime' THEN 'infinity'::timestamptz
              WHEN 'rolling_24h' THEN ${nowIso}::timestamptz
              WHEN 'rolling_72h' THEN ${nowIso}::timestamptz
              WHEN 'rolling_7d' THEN ${nowIso}::timestamptz
              ELSE ${monthEndIso}::timestamptz
            END AS w_end,
            c.id AS c_company_id,
            c.name AS c_name,
            c.status AS c_status,
            c.pause_reason AS c_pause_reason,
            c.paused_at AS c_paused_at,
            a.company_id AS a_company_id,
            a.name AS a_name,
            a.status AS a_status,
            a.pause_reason AS a_pause_reason,
            a.lifecycle_holds AS a_lifecycle_holds,
            p.company_id AS p_company_id,
            p.name AS p_name,
            p.pause_reason AS p_pause_reason,
            p.paused_at AS p_paused_at,
            t.company_id AS t_company_id,
            t.name AS t_name,
            t.archived_at AS t_archived_at
          FROM ${budgetPolicies} AS bp
          LEFT JOIN ${companies} AS c ON bp.scope_type = 'company' AND bp.scope_id = c.id
          LEFT JOIN ${agents} AS a ON bp.scope_type = 'agent' AND bp.scope_id = a.id
          LEFT JOIN ${projects} AS p ON bp.scope_type = 'project' AND bp.scope_id = p.id
          LEFT JOIN ${teams} AS t ON bp.scope_type = 'team' AND bp.scope_id = t.id
          WHERE bp.company_id = ${companyId}
            ${scopeRecordFilter(sql`bp`)}
        ),
        billable_policies AS MATERIALIZED (
          SELECT id, scope_type, scope_id, window_kind, unpriced_usage_policy, w_start, w_end
          FROM policy_rows
          WHERE metric = 'billed_cents'
        ),
        run_cap_policies AS MATERIALIZED (
          SELECT id, scope_type, scope_id, window_kind, w_start, w_end
          FROM policy_rows
          WHERE metric = 'attempted_runs'
        ),
        mtd_rollups AS MATERIALIZED (
          SELECT
            'company'::text AS scope_kind,
            ${companyId}::uuid AS scope_id,
            coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type IN ('agent', 'project')
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND ce.company_id = ${companyId}
            AND ce.occurred_at >= ${monthStartIso}::timestamptz
            AND ce.occurred_at < ${monthEndIso}::timestamptz
          HAVING EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type IN ('agent', 'project')
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
          UNION ALL
          SELECT
            CASE
              WHEN grouping(ce.agent_id) = 1 THEN 'company'
              ELSE 'agent'
            END AS scope_kind,
            CASE
              WHEN grouping(ce.agent_id) = 1 THEN ${companyId}::uuid
              ELSE ce.agent_id
            END AS scope_id,
            coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'agent'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'project'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND ce.company_id = ${companyId}
            ${costEventScopeFilterSql}
            AND ce.occurred_at >= ${monthStartIso}::timestamptz
            AND ce.occurred_at < ${monthEndIso}::timestamptz
          GROUP BY GROUPING SETS ((), (ce.agent_id))
          HAVING EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'agent'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'project'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND (
              grouping(ce.agent_id) = 1
              OR ce.agent_id IS NOT NULL
            )
          UNION ALL
          SELECT
            CASE
              WHEN grouping(ce.project_id) = 1 THEN 'company'
              ELSE 'project'
            END AS scope_kind,
            CASE
              WHEN grouping(ce.project_id) = 1 THEN ${companyId}::uuid
              ELSE ce.project_id
            END AS scope_id,
            coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'agent'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'project'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND ce.company_id = ${companyId}
            ${costEventScopeFilterSql}
            AND ce.occurred_at >= ${monthStartIso}::timestamptz
            AND ce.occurred_at < ${monthEndIso}::timestamptz
          GROUP BY GROUPING SETS ((), (ce.project_id))
          HAVING EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND NOT EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'agent'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'project'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND (
              grouping(ce.project_id) = 1
              OR ce.project_id IS NOT NULL
            )
          UNION ALL
          SELECT
            CASE
              WHEN grouping(ce.agent_id) = 1 AND grouping(ce.project_id) = 1 THEN 'company'
              WHEN grouping(ce.agent_id) = 0 THEN 'agent'
              ELSE 'project'
            END AS scope_kind,
            CASE
              WHEN grouping(ce.agent_id) = 1 AND grouping(ce.project_id) = 1 THEN ${companyId}::uuid
              WHEN grouping(ce.agent_id) = 0 THEN ce.agent_id
              ELSE ce.project_id
            END AS scope_id,
            coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'agent'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'project'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND ce.company_id = ${companyId}
            ${costEventScopeFilterSql}
            AND ce.occurred_at >= ${monthStartIso}::timestamptz
            AND ce.occurred_at < ${monthEndIso}::timestamptz
          GROUP BY GROUPING SETS ((), (ce.agent_id), (ce.project_id))
          HAVING EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'agent'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'project'
                AND window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND (
              (grouping(ce.agent_id) = 1 AND grouping(ce.project_id) = 1)
              OR (grouping(ce.agent_id) = 0 AND ce.agent_id IS NOT NULL)
              OR (grouping(ce.project_id) = 0 AND ce.project_id IS NOT NULL)
            )
          UNION ALL
          ${mtdScopedTotalsSql("agent", sql`ce.agent_id`)}
          UNION ALL
          ${mtdScopedTotalsSql("project", sql`ce.project_id`)}
        ),
        lifetime_company_total AS (
          SELECT coalesce(sum(ce.cost_cents), 0)::text AS total
          FROM ${costEvents} AS ce
          WHERE EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'company' AND window_kind = 'lifetime')
            AND ce.company_id = ${companyId}
        ),
        lifetime_agent_totals AS (${lifetimeScopedTotalsSql("agent", sql`ce.agent_id`)}),
        lifetime_project_totals AS (${lifetimeScopedTotalsSql("project", sql`ce.project_id`)}),
        rolling_company_totals AS MATERIALIZED (
          SELECT
            coalesce(sum(ce.cost_cents) FILTER (WHERE ce.occurred_at >= ${rolling24hStartIso}::timestamptz), 0)::text AS total_24h,
            coalesce(sum(ce.cost_cents) FILTER (WHERE ce.occurred_at >= ${rolling72hStartIso}::timestamptz), 0)::text AS total_72h,
            coalesce(sum(ce.cost_cents), 0)::text AS total_7d
          FROM ${costEvents} AS ce
          WHERE EXISTS (
              SELECT 1 FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind IN ('rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND ce.company_id = ${companyId}
            AND ce.occurred_at >= ${rolling7dStartIso}::timestamptz
            AND ce.occurred_at >= (
              SELECT min(w_start) FROM billable_policies
              WHERE scope_type = 'company'
                AND window_kind IN ('rolling_24h', 'rolling_72h', 'rolling_7d')
            )
            AND ce.occurred_at < ${nowIso}::timestamptz
        ),
        rolling_agent_totals AS MATERIALIZED (${rollingScopedTotalsSql("agent", sql`ce.agent_id`)}),
        rolling_project_totals AS MATERIALIZED (${rollingScopedTotalsSql("project", sql`ce.project_id`)}),
        ledger_totals AS (
          SELECT bp.id AS policy_id, coalesce(mr.total, '0') AS total
          FROM billable_policies AS bp
          LEFT JOIN mtd_rollups AS mr
            ON mr.scope_kind = bp.scope_type
            AND mr.scope_id = bp.scope_id
          WHERE bp.window_kind NOT IN ('lifetime', 'rolling_24h', 'rolling_72h', 'rolling_7d')
          UNION ALL
          SELECT bp.id AS policy_id, coalesce(lct.total, '0') AS total
          FROM billable_policies AS bp
          LEFT JOIN lifetime_company_total AS lct ON true
          WHERE bp.window_kind = 'lifetime' AND bp.scope_type = 'company'
          UNION ALL
          SELECT bp.id AS policy_id, coalesce(lat.total, '0') AS total
          FROM billable_policies AS bp
          LEFT JOIN lifetime_agent_totals AS lat ON lat.scope_id = bp.scope_id
          WHERE bp.window_kind = 'lifetime' AND bp.scope_type = 'agent'
          UNION ALL
          SELECT bp.id AS policy_id, coalesce(lpt.total, '0') AS total
          FROM billable_policies AS bp
          LEFT JOIN lifetime_project_totals AS lpt ON lpt.scope_id = bp.scope_id
          WHERE bp.window_kind = 'lifetime' AND bp.scope_type = 'project'
          UNION ALL
          SELECT
            bp.id AS policy_id,
            CASE bp.window_kind
              WHEN 'rolling_24h' THEN coalesce(rct.total_24h, '0')
              WHEN 'rolling_72h' THEN coalesce(rct.total_72h, '0')
              ELSE coalesce(rct.total_7d, '0')
            END AS total
          FROM billable_policies AS bp
          LEFT JOIN rolling_company_totals AS rct ON true
          WHERE bp.scope_type = 'company'
            AND bp.window_kind IN ('rolling_24h', 'rolling_72h', 'rolling_7d')
          UNION ALL
          SELECT
            bp.id AS policy_id,
            CASE bp.window_kind
              WHEN 'rolling_24h' THEN coalesce(rat.total_24h, '0')
              WHEN 'rolling_72h' THEN coalesce(rat.total_72h, '0')
              ELSE coalesce(rat.total_7d, '0')
            END AS total
          FROM billable_policies AS bp
          LEFT JOIN rolling_agent_totals AS rat ON rat.scope_id = bp.scope_id
          WHERE bp.scope_type = 'agent'
            AND bp.window_kind IN ('rolling_24h', 'rolling_72h', 'rolling_7d')
          UNION ALL
          SELECT
            bp.id AS policy_id,
            CASE bp.window_kind
              WHEN 'rolling_24h' THEN coalesce(rpt.total_24h, '0')
              WHEN 'rolling_72h' THEN coalesce(rpt.total_72h, '0')
              ELSE coalesce(rpt.total_7d, '0')
            END AS total
          FROM billable_policies AS bp
          LEFT JOIN rolling_project_totals AS rpt ON rpt.scope_id = bp.scope_id
          WHERE bp.scope_type = 'project'
            AND bp.window_kind IN ('rolling_24h', 'rolling_72h', 'rolling_7d')
        ),
        unpriced_candidates AS (
          ${unpricedCandidateBranchSql(sql`
            AND EXISTS (SELECT 1 FROM billable_policies WHERE window_kind <> 'lifetime')
            AND NOT EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'company' AND window_kind = 'lifetime')
            ${costEventScopeFilterSql}
            AND ce.occurred_at >= ${earliestNonLifetimeStartIso}::timestamptz
            AND ce.occurred_at < ${latestNonLifetimeEndIso}::timestamptz
            AND ce.occurred_at >= (SELECT min(w_start) FROM billable_policies WHERE window_kind <> 'lifetime')
            AND ce.occurred_at < (SELECT max(w_end) FROM billable_policies WHERE window_kind <> 'lifetime')
            AND EXISTS (
              SELECT 1 FROM billable_policies AS bp
              WHERE bp.window_kind <> 'lifetime'
                AND ce.occurred_at >= bp.w_start
                AND ce.occurred_at < bp.w_end
                AND (
                  bp.scope_type = 'company'
                  OR (bp.scope_type = 'agent' AND bp.scope_id = ce.agent_id)
                  OR (bp.scope_type = 'project' AND bp.scope_id = ce.project_id)
                )
            )
          `)}
          UNION
          ${unpricedCandidateBranchSql(sql`
            AND EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'company' AND window_kind = 'lifetime')
          `)}
          UNION
          ${unpricedCandidateBranchSql(sql`
            AND EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'agent' AND window_kind = 'lifetime')
            AND NOT EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'company' AND window_kind = 'lifetime')
            AND ce.agent_id = ANY(ARRAY(
              SELECT scope_id FROM billable_policies WHERE scope_type = 'agent' AND window_kind = 'lifetime'
            ))
          `)}
          UNION
          ${unpricedCandidateBranchSql(sql`
            AND EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'project' AND window_kind = 'lifetime')
            AND NOT EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'company' AND window_kind = 'lifetime')
            AND ce.project_id = ANY(ARRAY(
              SELECT scope_id FROM billable_policies WHERE scope_type = 'project' AND window_kind = 'lifetime'
            ))
          `)}
        ),
        unpriced_events AS MATERIALIZED (
          SELECT uc.id, uc.agent_id, uc.project_id, uc.occurred_at
          FROM unpriced_candidates AS uc
          LEFT JOIN LATERAL (
            SELECT 1 AS exempt
            FROM ${heartbeatRuns} AS lost_receipt_run
            WHERE uc.heartbeat_run_id IS NOT NULL
              AND (
                uc.idempotency_key IS NULL
                OR uc.idempotency_key = 'heartbeat:' || uc.heartbeat_run_id::text || ':final'
              )
              AND lost_receipt_run.id = uc.heartbeat_run_id
              AND lost_receipt_run.company_id = uc.company_id
              AND (
                lost_receipt_run.usage_json->>'accountingReceiptUnavailable' = 'true'
                OR lost_receipt_run.usage_json->>'accountingClosureTimedOut' = 'true'
                OR lost_receipt_run.usage_json->>'accountingCaptureFailed' = 'true'
                OR coalesce(lost_receipt_run.usage_json->'pricingProvenance'->>'evidence', '') LIKE '%lost on restore%'
              )
            LIMIT 1
          ) AS lost_receipt ON true
          WHERE lost_receipt.exempt IS NULL
        ),
        unpriced_event_rollups AS MATERIALIZED (
          SELECT
            CASE
              WHEN grouping(ue.agent_id) = 1 AND grouping(ue.project_id) = 1 THEN 'company'
              WHEN grouping(ue.agent_id) = 0 THEN 'agent'
              ELSE 'project'
            END AS scope_kind,
            CASE
              WHEN grouping(ue.agent_id) = 1 AND grouping(ue.project_id) = 1 THEN ${companyId}::uuid
              WHEN grouping(ue.agent_id) = 0 THEN ue.agent_id
              ELSE ue.project_id
            END AS scope_id,
            count(*)::int AS cnt_lifetime,
            count(*) FILTER (
              WHERE ue.occurred_at >= ${monthStartIso}::timestamptz
                AND ue.occurred_at < ${monthEndIso}::timestamptz
            )::int AS cnt_mtd,
            count(*) FILTER (
              WHERE ue.occurred_at >= ${rolling24hStartIso}::timestamptz
                AND ue.occurred_at < ${nowIso}::timestamptz
            )::int AS cnt_24h,
            count(*) FILTER (
              WHERE ue.occurred_at >= ${rolling72hStartIso}::timestamptz
                AND ue.occurred_at < ${nowIso}::timestamptz
            )::int AS cnt_72h,
            count(*) FILTER (
              WHERE ue.occurred_at >= ${rolling7dStartIso}::timestamptz
                AND ue.occurred_at < ${nowIso}::timestamptz
            )::int AS cnt_7d
          FROM unpriced_events AS ue
          GROUP BY GROUPING SETS ((), (ue.agent_id), (ue.project_id))
          HAVING (grouping(ue.agent_id) = 1 AND grouping(ue.project_id) = 1)
            OR (grouping(ue.agent_id) = 0 AND ue.agent_id IS NOT NULL)
            OR (grouping(ue.project_id) = 0 AND ue.project_id IS NOT NULL)
        ),
        pending_runs AS MATERIALIZED (
          SELECT
            hr.agent_id,
            hr.usage_json->'ledgerScope'->>'projectId' AS project_id,
            hr.status,
            hr.finished_at,
            coalesce(hr.usage_json->>'accountingLateReceiptPending', 'false') = 'true' AS late_receipt_debt,
            ${pendingRunLiveCostExpr} AS live_cost
          FROM ${heartbeatRuns} AS hr
          WHERE EXISTS (SELECT 1 FROM billable_policies)
            AND hr.company_id = ${companyId}
            ${agentOnlyFilter(sql`hr.agent_id`)}
            AND hr.cost_accounting_pending = true
            AND hr.status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted', 'queued', 'running', 'scheduled_retry')
            AND (
              EXISTS (SELECT 1 FROM billable_policies WHERE scope_type IN ('company', 'project'))
              OR hr.agent_id = ANY(ARRAY(SELECT scope_id FROM billable_policies WHERE scope_type = 'agent'))
            )
        ),
        candidate_unknown_browser_runs AS MATERIALIZED (
          SELECT
            bur.company_id,
            bur.session_id,
            ${hasBrowserHoldExpr} AS has_hold,
            ${browserHoldExpr}->>'projectId' AS hold_project_id
          FROM ${browserUseRuns} AS bur
          WHERE EXISTS (SELECT 1 FROM billable_policies WHERE unpriced_usage_policy <> 'allow')
            AND bur.company_id = ${companyId}
            AND ${browserUnknownIndexPredicateSql}
            AND (
              (${hasBrowserHoldExpr}
                AND ${browserHoldExpr}->>'state' = 'held'
                AND (${browserHoldExpr}->>'billingUnknown' = 'true' OR (${browserUncappedExpr} AND ${browserDispatchedExpr})))
              OR (${legacyBrowserPendingExpr})
            )
        ),
        unknown_browser_runs AS MATERIALIZED (
          SELECT
            bus.agent_id,
            CASE
              WHEN bur.has_hold THEN bur.hold_project_id
              ELSE i.project_id::text
            END AS project_id
          FROM candidate_unknown_browser_runs AS bur
          INNER JOIN ${browserUseSessions} AS bus
            ON bus.id = bur.session_id AND bus.company_id = bur.company_id
          LEFT JOIN ${issues} AS i
            ON NOT bur.has_hold
            AND EXISTS (SELECT 1 FROM billable_policies WHERE scope_type = 'project' AND unpriced_usage_policy <> 'allow')
            AND i.id = bus.issue_id
            AND i.company_id = bus.company_id
          WHERE 1 = 1
            ${agentOnlyFilter(sql`bus.agent_id`)}
        ),
        unknown_browser_rollups AS MATERIALIZED (
          SELECT
            CASE
              WHEN grouping(ubr.agent_id) = 1 AND grouping(ubr.project_id) = 1 THEN 'company'
              WHEN grouping(ubr.agent_id) = 0 THEN 'agent'
              ELSE 'project'
            END AS scope_kind,
            CASE
              WHEN grouping(ubr.agent_id) = 1 AND grouping(ubr.project_id) = 1 THEN ${companyId}::text
              WHEN grouping(ubr.agent_id) = 0 THEN ubr.agent_id::text
              ELSE ubr.project_id
            END AS scope_id,
            count(*)::int AS cnt
          FROM unknown_browser_runs AS ubr
          GROUP BY GROUPING SETS ((), (ubr.agent_id), (ubr.project_id))
          HAVING (grouping(ubr.agent_id) = 1 AND grouping(ubr.project_id) = 1)
            OR (grouping(ubr.agent_id) = 0 AND ubr.agent_id IS NOT NULL)
            OR (grouping(ubr.project_id) = 0 AND ubr.project_id IS NOT NULL)
        ),
        attempt_stats AS (
          SELECT rp.id AS policy_id, s.*
          FROM run_cap_policies AS rp
          CROSS JOIN LATERAL (
            SELECT
              count(*)::int AS attempt_count,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'manual')::int AS attempt_manual,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'scheduled')::int AS attempt_scheduled,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'delegated')::int AS attempt_delegated,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'webhook')::int AS attempt_webhook,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'retried')::int AS attempt_retried,
              count(*) FILTER (WHERE bra.outcome = 'pre_lease_failed' OR bra.trigger_kind = 'pre_lease_failed')::int AS attempt_pre_lease_failed,
              min(bra.attempted_at) AS attempt_oldest
            FROM ${budgetRunAttempts} AS bra
            WHERE bra.company_id = ${companyId}
              AND bra.outcome <> 'blocked'
              AND bra.attempted_at >= rp.w_start
              AND bra.attempted_at <= rp.w_end
          ) AS s
          WHERE rp.scope_type = 'company'
          UNION ALL
          SELECT rp.id AS policy_id, s.*
          FROM run_cap_policies AS rp
          CROSS JOIN LATERAL (
            SELECT
              count(*)::int AS attempt_count,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'manual')::int AS attempt_manual,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'scheduled')::int AS attempt_scheduled,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'delegated')::int AS attempt_delegated,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'webhook')::int AS attempt_webhook,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'retried')::int AS attempt_retried,
              count(*) FILTER (WHERE bra.outcome = 'pre_lease_failed' OR bra.trigger_kind = 'pre_lease_failed')::int AS attempt_pre_lease_failed,
              min(bra.attempted_at) AS attempt_oldest
            FROM ${budgetRunAttempts} AS bra
            WHERE bra.company_id = ${companyId}
              AND bra.agent_id = rp.scope_id
              AND bra.outcome <> 'blocked'
              AND bra.attempted_at >= rp.w_start
              AND bra.attempted_at <= rp.w_end
          ) AS s
          WHERE rp.scope_type = 'agent'
          UNION ALL
          SELECT rp.id AS policy_id, s.*
          FROM run_cap_policies AS rp
          CROSS JOIN LATERAL (
            SELECT
              count(*)::int AS attempt_count,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'manual')::int AS attempt_manual,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'scheduled')::int AS attempt_scheduled,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'delegated')::int AS attempt_delegated,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'webhook')::int AS attempt_webhook,
              count(*) FILTER (WHERE bra.outcome <> 'pre_lease_failed' AND bra.trigger_kind = 'retried')::int AS attempt_retried,
              count(*) FILTER (WHERE bra.outcome = 'pre_lease_failed' OR bra.trigger_kind = 'pre_lease_failed')::int AS attempt_pre_lease_failed,
              min(bra.attempted_at) AS attempt_oldest
            FROM ${budgetRunAttempts} AS bra
            WHERE bra.company_id = ${companyId}
              AND bra.project_id = rp.scope_id
              AND bra.outcome <> 'blocked'
              AND bra.attempted_at >= rp.w_start
              AND bra.attempted_at <= rp.w_end
          ) AS s
          WHERE rp.scope_type = 'project'
        ),
        policy_results AS (
          SELECT
            bp.ord,
            json_build_object(
              'policy', json_build_object(
                'id', bp.id,
                'companyId', bp.company_id,
                'scopeType', bp.scope_type,
                'scopeId', bp.scope_id,
                'metric', bp.metric,
                'windowKind', bp.window_kind,
                'amount', bp.amount,
                'reservationCents', bp.reservation_cents::text,
                'warnPercent', bp.warn_percent,
                'hardStopEnabled', bp.hard_stop_enabled,
                'unpricedUsagePolicy', bp.unpriced_usage_policy,
                'notifyEnabled', bp.notify_enabled,
                'isActive', bp.is_active
              ),
              'company', CASE WHEN bp.c_company_id IS NOT NULL THEN json_build_object(
                'companyId', bp.c_company_id,
                'name', bp.c_name,
                'status', bp.c_status,
                'pauseReason', bp.c_pause_reason,
                'pausedAt', bp.c_paused_at
              ) ELSE null END,
              'agent', CASE WHEN bp.a_company_id IS NOT NULL THEN json_build_object(
                'companyId', bp.a_company_id,
                'name', bp.a_name,
                'status', bp.a_status,
                'pauseReason', bp.a_pause_reason,
                'lifecycleHolds', bp.a_lifecycle_holds
              ) ELSE null END,
              'project', CASE WHEN bp.p_company_id IS NOT NULL THEN json_build_object(
                'companyId', bp.p_company_id,
                'name', bp.p_name,
                'pauseReason', bp.p_pause_reason,
                'pausedAt', bp.p_paused_at
              ) ELSE null END,
              'team', CASE WHEN bp.t_company_id IS NOT NULL THEN json_build_object(
                'companyId', bp.t_company_id,
                'name', bp.t_name,
                'archivedAt', bp.t_archived_at
              ) ELSE null END,
              'ledgerCents', coalesce(lt.total, '0'),
              'unpricedEventCount', CASE WHEN bp.metric = 'billed_cents' THEN (
                CASE bp.window_kind
                  WHEN 'lifetime' THEN coalesce(uer.cnt_lifetime, 0)
                  WHEN 'rolling_24h' THEN coalesce(uer.cnt_24h, 0)
                  WHEN 'rolling_72h' THEN coalesce(uer.cnt_72h, 0)
                  WHEN 'rolling_7d' THEN coalesce(uer.cnt_7d, 0)
                  ELSE coalesce(uer.cnt_mtd, 0)
                END
              ) ELSE 0 END,
              'liveObservedCents', CASE WHEN bp.metric = 'billed_cents' THEN coalesce(pr_agg.live_observed_cents, '0') ELSE '0' END,
              'pendingRunCount', CASE WHEN bp.metric = 'billed_cents' THEN coalesce(pr_agg.pending_run_count, 0) ELSE 0 END,
              'unknownBrowserRunCount', CASE WHEN bp.metric = 'billed_cents' AND bp.unpriced_usage_policy <> 'allow' THEN coalesce(ubr_agg.cnt, 0) ELSE 0 END,
              'attemptCount', coalesce(ast.attempt_count, 0),
              'attemptManual', coalesce(ast.attempt_manual, 0),
              'attemptScheduled', coalesce(ast.attempt_scheduled, 0),
              'attemptDelegated', coalesce(ast.attempt_delegated, 0),
              'attemptWebhook', coalesce(ast.attempt_webhook, 0),
              'attemptRetried', coalesce(ast.attempt_retried, 0),
              'attemptPreLeaseFailed', coalesce(ast.attempt_pre_lease_failed, 0),
              'attemptOldest', ast.attempt_oldest
            ) AS payload
          FROM policy_rows AS bp
          LEFT JOIN ledger_totals AS lt ON lt.policy_id = bp.id
          LEFT JOIN unpriced_event_rollups AS uer
            ON bp.metric = 'billed_cents'
            AND uer.scope_kind = bp.scope_type
            AND uer.scope_id = bp.scope_id
          LEFT JOIN unknown_browser_rollups AS ubr_agg
            ON bp.metric = 'billed_cents'
            AND bp.unpriced_usage_policy <> 'allow'
            AND ubr_agg.scope_kind = bp.scope_type
            AND ubr_agg.scope_id = bp.scope_id::text
          LEFT JOIN LATERAL (
            SELECT
              coalesce(sum(pr.live_cost) FILTER (
                WHERE bp.window_kind <> 'calendar_month_utc'
                  OR (
                    coalesce(pr.finished_at, ${nowIso}::timestamptz) >= bp.w_start
                    AND coalesce(pr.finished_at, ${nowIso}::timestamptz) < bp.w_end
                  )
              ), 0)::text AS live_observed_cents,
              count(*) FILTER (
                WHERE pr.status IN ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
                  AND (
                    pr.late_receipt_debt
                    OR bp.window_kind <> 'calendar_month_utc'
                    OR (
                      coalesce(pr.finished_at, ${nowIso}::timestamptz) >= bp.w_start
                      AND coalesce(pr.finished_at, ${nowIso}::timestamptz) < bp.w_end
                    )
                  )
              )::int AS pending_run_count
            FROM pending_runs AS pr
            WHERE bp.scope_type = 'company'
              OR (bp.scope_type = 'agent' AND pr.agent_id = bp.scope_id)
              OR (bp.scope_type = 'project' AND pr.project_id = bp.scope_id::text)
          ) AS pr_agg ON bp.metric = 'billed_cents'
          LEFT JOIN attempt_stats AS ast ON ast.policy_id = bp.id
        ),
        incident_results AS (
          SELECT
            row_number() OVER (ORDER BY bi.created_at DESC) AS ord,
            json_build_object(
              'incident', json_build_object(
                'id', bi.id,
                'companyId', bi.company_id,
                'policyId', bi.policy_id,
                'scopeType', bi.scope_type,
                'scopeId', bi.scope_id,
                'metric', bi.metric,
                'windowKind', bi.window_kind,
                'windowStart', bi.window_start,
                'windowEnd', bi.window_end,
                'thresholdType', bi.threshold_type,
                'amountLimit', bi.amount_limit,
                'amountObserved', bi.amount_observed,
                'status', bi.status,
                'approvalId', bi.approval_id,
                'resolvedAt', bi.resolved_at,
                'createdAt', bi.created_at,
                'updatedAt', bi.updated_at
              ),
              'approvalStatus', ap.status,
              'company', CASE WHEN c.id IS NOT NULL THEN json_build_object(
                'companyId', c.id,
                'name', c.name,
                'status', c.status,
                'pauseReason', c.pause_reason,
                'pausedAt', c.paused_at
              ) ELSE null END,
              'agent', CASE WHEN a.id IS NOT NULL THEN json_build_object(
                'companyId', a.company_id,
                'name', a.name,
                'status', a.status,
                'pauseReason', a.pause_reason,
                'lifecycleHolds', a.lifecycle_holds
              ) ELSE null END,
              'project', CASE WHEN p.id IS NOT NULL THEN json_build_object(
                'companyId', p.company_id,
                'name', p.name,
                'pauseReason', p.pause_reason,
                'pausedAt', p.paused_at
              ) ELSE null END,
              'team', CASE WHEN t.id IS NOT NULL THEN json_build_object(
                'companyId', t.company_id,
                'name', t.name,
                'archivedAt', t.archived_at
              ) ELSE null END
            ) AS payload
          FROM ${budgetIncidents} AS bi
          LEFT JOIN ${approvals} AS ap ON ap.id = bi.approval_id
          LEFT JOIN ${companies} AS c ON bi.scope_type = 'company' AND bi.scope_id = c.id
          LEFT JOIN ${agents} AS a ON bi.scope_type = 'agent' AND bi.scope_id = a.id
          LEFT JOIN ${projects} AS p ON bi.scope_type = 'project' AND bi.scope_id = p.id
          LEFT JOIN ${teams} AS t ON bi.scope_type = 'team' AND bi.scope_id = t.id
          WHERE bi.company_id = ${companyId}
            AND bi.status = 'open'
            ${scopeRecordFilter(sql`bi`)}
        )
        SELECT
          EXISTS (SELECT 1 FROM ${companies} WHERE id = ${companyId}) AS company_exists,
          coalesce((SELECT json_agg(pr.payload ORDER BY pr.ord) FROM policy_results AS pr), '[]'::json) AS policies,
          coalesce((SELECT json_agg(ir.payload ORDER BY ir.ord) FROM incident_results AS ir), '[]'::json) AS incidents,
          ${scopeFilter ? sql`'[]'::json` : sql`coalesce((SELECT json_agg(ag.id) FROM ${agents} AS ag
            WHERE ag.company_id = ${companyId} AND ag.status = 'paused' AND ag.pause_reason = 'budget_unpriced'), '[]'::json)`} AS unpriced_paused_agent_ids
      `)) as unknown as Array<{
        unpriced_paused_agent_ids: string[];
        company_exists: boolean;
        policies: OverviewPolicyResultRow[];
        incidents: OverviewIncidentResultRow[];
      }>;

      const row = queryRows[0];
      if (!row?.company_exists) throw notFound("Company not found");

      const openHardTeamIds = new Set(
        (row.incidents ?? [])
          .filter((item) => item.incident.scopeType === "team" && item.incident.thresholdType === "hard")
          .map((item) => item.incident.scopeId),
      );
      const teamPolicyItems = (row.policies ?? []).filter((item) => item.policy.scopeType === "team");
      const teamObservedByPolicyId = new Map<string, ObservedSpend>();
      if (teamPolicyItems.length > 0) {
        const teamObservations = await computeObservedSpends(
          db,
          teamPolicyItems.map((item) => item.policy),
          now,
        );
        for (let i = 0; i < teamPolicyItems.length; i += 1) {
          teamObservedByPolicyId.set(teamPolicyItems[i]!.policy.id, teamObservations[i]!);
        }
      }

      const policies = (row.policies ?? []).map((item) => {
        const policy = item.policy;
        const scope = joinedSummaryScope(policy, {
          company: item.company
            ? { ...item.company, pausedAt: item.company.pausedAt ? new Date(item.company.pausedAt) : null }
            : null,
          agent: item.agent,
          project: item.project
            ? { ...item.project, pausedAt: item.project.pausedAt ? new Date(item.project.pausedAt) : null }
            : null,
          team: item.team
            ? {
                companyId: item.team.companyId,
                name: item.team.name,
                archivedAt: item.team.archivedAt ? new Date(item.team.archivedAt) : null,
                hasOpenHardIncident: openHardTeamIds.has(policy.scopeId),
              }
            : null,
        });
        const teamObserved = teamObservedByPolicyId.get(policy.id);
        if (teamObserved) {
          return buildPolicySummary(policy, scope, teamObserved);
        }
        const win = budgetWindow(policy.windowKind, now);
        let observed: ObservedSpend;
        if (policy.metric === "attempted_runs") {
          const count = Number(item.attemptCount ?? 0);
          const totalExact = normalizeCents(String(count));
          const rollingMs = rollingWindowDurationMs(policy.windowKind);
          const oldestAttemptExpiresAt =
            item.attemptOldest && rollingMs !== null ? new Date(new Date(item.attemptOldest).getTime() + rollingMs) : null;
          observed = {
            windowStart: win.start,
            windowEnd: win.end,
            ledgerCents: totalExact,
            liveObservedCents: "0.0000000",
            effectiveHeldCents: "0.0000000",
            total: count,
            totalExact,
            pendingRunCount: 0,
            pendingTerminalRunCount: 0,
            unpricedEventCount: 0,
            unknownBrowserRunCount: 0,
            attemptBreakdown: {
              manual: Number(item.attemptManual ?? 0),
              scheduled: Number(item.attemptScheduled ?? 0),
              delegated: Number(item.attemptDelegated ?? 0),
              webhook: Number(item.attemptWebhook ?? 0),
              retried: Number(item.attemptRetried ?? 0),
              preLeaseFailed: Number(item.attemptPreLeaseFailed ?? 0),
            },
            oldestAttemptExpiresAt,
          };
        } else {
          const ledgerCents = normalizeCents(String(item.ledgerCents ?? 0));
          const liveObservedCents = normalizeCents(String(item.liveObservedCents ?? 0));
          const totalExact = addCents(ledgerCents, liveObservedCents);
          const pendingRunCount = Number(item.pendingRunCount ?? 0);
          observed = {
            windowStart: win.start,
            windowEnd: win.end,
            ledgerCents,
            liveObservedCents,
            effectiveHeldCents: "0.0000000",
            total: Number(totalExact),
            totalExact,
            pendingRunCount,
            pendingTerminalRunCount: pendingRunCount,
            unpricedEventCount: Number(item.unpricedEventCount ?? 0),
            unknownBrowserRunCount: Number(item.unknownBrowserRunCount ?? 0),
          };
        }
        return buildPolicySummary(policy, scope, observed);
      });

      const activeIncidents = (row.incidents ?? []).map((item) => {
        const incidentRow: IncidentRow = {
          id: item.incident.id,
          companyId: item.incident.companyId,
          policyId: item.incident.policyId,
          scopeType: item.incident.scopeType,
          scopeId: item.incident.scopeId,
          metric: item.incident.metric,
          windowKind: item.incident.windowKind,
          windowStart: new Date(item.incident.windowStart),
          windowEnd: new Date(item.incident.windowEnd),
          thresholdType: item.incident.thresholdType,
          amountLimit: Number(item.incident.amountLimit),
          amountObserved: Number(item.incident.amountObserved),
          status: item.incident.status,
          approvalId: item.incident.approvalId ?? null,
          resolvedAt: item.incident.resolvedAt ? new Date(item.incident.resolvedAt) : null,
          createdAt: new Date(item.incident.createdAt),
          updatedAt: new Date(item.incident.updatedAt),
        };
        const scope = joinedSummaryScope(incidentRow, {
          company: item.company
            ? { ...item.company, pausedAt: item.company.pausedAt ? new Date(item.company.pausedAt) : null }
            : null,
          agent: item.agent,
          project: item.project
            ? { ...item.project, pausedAt: item.project.pausedAt ? new Date(item.project.pausedAt) : null }
            : null,
          team: item.team
            ? {
                companyId: item.team.companyId,
                name: item.team.name,
                archivedAt: item.team.archivedAt ? new Date(item.team.archivedAt) : null,
                hasOpenHardIncident: openHardTeamIds.has(incidentRow.scopeId),
              }
            : null,
        });
        return buildIncident(incidentRow, scope, item.approvalStatus ?? null);
      });

      return {
        companyId,
        policies,
        activeIncidents,
        pausedAgentCount: new Set([
          ...policies.filter((policy) => policy.scopeType === "agent" && policy.paused).map((policy) => policy.scopeId),
          ...row.unpriced_paused_agent_ids,
        ]).size,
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
      const teamIds = await resolveActiveTeamIdsForRun(db, companyId, input.agentId, input.projectId ?? null);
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
            budgetPoliciesForRun(companyId, input.agentId, input.projectId ?? null, teamIds),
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
            budgetPoliciesForRun(companyId, input.agentId, input.projectId ?? null, teamIds),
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
            const title = policy.scopeType === "company" ? "Company" : policy.scopeType === "agent" ? "Agent" : policy.scopeType === "team" ? "Team" : "Project";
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
      const teamIds = await resolveActiveTeamIdsForRun(db, companyId, input.agentId, input.projectId ?? null);
      const candidatePolicies = await db
        .select({ id: budgetPolicies.id })
        .from(budgetPolicies)
        .where(
          and(
            eq(budgetPolicies.companyId, companyId),
            eq(budgetPolicies.isActive, true),
            eq(budgetPolicies.metric, "attempted_runs"),
            sql`${budgetPolicies.amount} > 0`,
            budgetPoliciesForRun(companyId, input.agentId, input.projectId ?? null, teamIds),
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
        if (unpricedUsageBlocks(policy, observed)
          && (policy.scopeType === "agent" || compareCents(observed.totalExact, policy.amount) < 0)) {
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

async function withoutWaitingForBudgetControl<T>(lock: () => Promise<T>): Promise<T> {
  try {
    return await lock();
  } catch (error) {
    const code = (error as { cause?: { code?: string }; code?: string }).cause?.code ?? (error as { code?: string }).code;
    if (code === "55P03") throw Object.assign(new Error("Budget control changed during evaluation", { cause: error }), { code: "40001" });
    throw error;
  }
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
  await withoutWaitingForBudgetControl(async () => {
    for (const [table, scopeType] of [[companies, "company"], [agents, "agent"], [projects, "project"], [teams, "team"]] as const) {
      const scopedIds = scopes.filter(scope => scope.scopeType === scopeType).map(scope => scope.scopeId);
      const ids = [...new Set(scopeType === "company" ? [companyId, ...scopedIds] : scopedIds)].sort();
      if (ids.length) await tx.select({ id: table.id }).from(table).where(inArray(table.id, ids))
        .orderBy(table.id).for("no key update", { noWait: true });
    }
    await tx
      .update(companies)
      .set({ updatedAt: sql`clock_timestamp()` })
      .where(eq(companies.id, companyId));
  });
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
        const inputAgents = new Set(inputs.map(input => input.agentId).filter((id): id is string => Boolean(id)));
        const inputProjects = new Set(inputs.map(input => input.projectId).filter((id): id is string => Boolean(id)));
        const inputTeams = new Set<string>();
        if (inputAgents.size > 0) {
          const [memberRows, ownedAgentRows] = await Promise.all([
            tx
              .select({ teamId: teamMembers.teamId })
              .from(teamMembers)
              .where(
                and(
                  eq(teamMembers.companyId, companyId),
                  eq(teamMembers.subjectType, "agent"),
                  inArray(teamMembers.subjectId, [...inputAgents]),
                ),
              ),
            tx
              .select({ ownerTeamId: agents.ownerTeamId })
              .from(agents)
              .where(and(eq(agents.companyId, companyId), inArray(agents.id, [...inputAgents]))),
          ]);
          for (const r of memberRows) inputTeams.add(r.teamId);
          for (const r of ownedAgentRows) if (r.ownerTeamId) inputTeams.add(r.ownerTeamId);
        }
        if (inputProjects.size > 0) {
          const ownedProjectRows = await tx
            .select({ ownerTeamId: projects.ownerTeamId })
            .from(projects)
            .where(and(eq(projects.companyId, companyId), inArray(projects.id, [...inputProjects])));
          for (const r of ownedProjectRows) if (r.ownerTeamId) inputTeams.add(r.ownerTeamId);
        }
        const policies = (await fenceBudgetPolicies(tx, companyId)).filter(policy => policy.scopeType === "company"
          || (policy.scopeType === "agent" && inputAgents.has(policy.scopeId))
          || (policy.scopeType === "project" && inputProjects.has(policy.scopeId))
          || (policy.scopeType === "team" && (inputTeams.has(policy.scopeId) || inputs.some(i => !i.agentId && !i.projectId))));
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
  and(inArray(budgetPolicies.scopeType, ["company", "team"]), sql`exists (select 1 from ${agents} where ${agents.companyId} = ${budgetPolicies.companyId} and ${agents.lifecycleHolds} @> '["budget_unpriced"]'::jsonb)`),
  and(eq(budgetPolicies.scopeType, "team"), sql`exists (select 1 from ${budgetIncidents} where ${budgetIncidents.policyId} = ${budgetPolicies.id} and ${budgetIncidents.thresholdType} = 'hard' and ${budgetIncidents.status} = 'open')`),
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

function canUseSingleQueryBudgetRead(db: Db): boolean {
  const txFn = (db as { transaction?: unknown }).transaction;
  const hasMockTx = typeof txFn === "function" && "mock" in txFn;
  return (
    !is(db, PgTransaction) &&
    !hasMockTx &&
    !utilTypes.isProxy(db) &&
    typeof (db as { execute?: unknown })?.execute === "function"
  );
}

async function tryFastInvocationBlockRead(
  db: Db,
  companyId: string,
  agentId: string | null,
  context?: AdmissionContext,
): Promise<{ handled: true; block: Awaited<ReturnType<ReturnType<typeof budgetServiceInTransaction>["getInvocationBlock"]>> } | null> {
  if (!canUseSingleQueryBudgetRead(db)) return null;
  const projectId = context?.projectId ?? null;
  const rawRows = await db.execute<{
    company_found: boolean;
    company_name: string | null;
    company_status: string | null;
    company_pause_reason: string | null;
    company_paused_at: Date | string | null;
    agent_found: boolean;
    agent_company_id: string | null;
    agent_name: string | null;
    agent_status: string | null;
    agent_pause_reason: string | null;
    agent_lifecycle_holds: string[] | null;
    project_found: boolean;
    project_company_id: string | null;
    project_name: string | null;
    project_pause_reason: string | null;
    project_paused_at: Date | string | null;
    has_company_policy: boolean;
    has_agent_policy: boolean;
    has_project_policy: boolean;
    has_team_policy: boolean;
    has_enforced_policy: boolean;
  }>(sql`
    WITH company_row AS (
      SELECT c.id, c.name, c.status, c.pause_reason, c.paused_at
      FROM ${companies} AS c
      WHERE c.id = ${companyId}::uuid
    ),
    agent_row AS (
      SELECT a.id, a.company_id, a.name, a.status, a.pause_reason, a.lifecycle_holds
      FROM ${agents} AS a
      WHERE ${agentId !== null}
        AND a.id = ${agentId}::uuid
    ),
    project_row AS (
      SELECT p.id, p.company_id, p.name, p.pause_reason, p.paused_at
      FROM ${projects} AS p
      WHERE ${projectId !== null}
        AND p.id = ${projectId}::uuid
    )
    SELECT
      EXISTS (SELECT 1 FROM company_row) AS company_found,
      (SELECT name FROM company_row LIMIT 1) AS company_name,
      (SELECT status FROM company_row LIMIT 1) AS company_status,
      (SELECT pause_reason FROM company_row LIMIT 1) AS company_pause_reason,
      (SELECT paused_at FROM company_row LIMIT 1) AS company_paused_at,
      EXISTS (SELECT 1 FROM agent_row) AS agent_found,
      (SELECT company_id::text FROM agent_row LIMIT 1) AS agent_company_id,
      (SELECT name FROM agent_row LIMIT 1) AS agent_name,
      (SELECT status FROM agent_row LIMIT 1) AS agent_status,
      (SELECT pause_reason FROM agent_row LIMIT 1) AS agent_pause_reason,
      (SELECT lifecycle_holds FROM agent_row LIMIT 1) AS agent_lifecycle_holds,
      EXISTS (SELECT 1 FROM project_row) AS project_found,
      (SELECT company_id::text FROM project_row LIMIT 1) AS project_company_id,
      (SELECT name FROM project_row LIMIT 1) AS project_name,
      (SELECT pause_reason FROM project_row LIMIT 1) AS project_pause_reason,
      (SELECT paused_at FROM project_row LIMIT 1) AS project_paused_at,
      EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.scope_type = 'company'
          AND bp.scope_id = ${companyId}::uuid
      ) AS has_company_policy,
      CASE WHEN ${agentId !== null} THEN EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.scope_type = 'agent'
          AND bp.scope_id = ${agentId}::uuid
      ) ELSE false END AS has_agent_policy,
      CASE WHEN ${projectId !== null} THEN EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.scope_type = 'project'
          AND bp.scope_id = ${projectId}::uuid
      ) ELSE false END AS has_project_policy,
      EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.scope_type = 'team'
      ) AS has_team_policy,
      EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.is_active = true
          AND bp.hard_stop_enabled = true
          AND bp.amount > 0
          AND (
            (bp.scope_type = 'company' AND bp.scope_id = ${companyId}::uuid)
            OR (${agentId !== null} AND bp.scope_type = 'agent' AND bp.scope_id = ${agentId}::uuid)
            OR (${projectId !== null} AND bp.scope_type = 'project' AND bp.scope_id = ${projectId}::uuid)
            OR bp.scope_type = 'team'
          )
      ) AS has_enforced_policy
  `);
  const rows = Array.isArray(rawRows) ? rawRows : ((rawRows as { rows?: typeof rawRows }).rows ?? []);
  const row = rows[0];
  if (!row || !row.company_found) throw notFound("Company not found");
  if (agentId !== null) {
    if (!row.agent_found) throw missingBudgetScope("agent");
    if (row.agent_company_id !== companyId) throw notFound("Budget scope not found");
  }
  if (projectId !== null) {
    if (!row.project_found) throw missingBudgetScope("project");
    if (row.project_company_id !== companyId) throw notFound("Budget scope not found");
  }
  if (row.has_enforced_policy || row.has_team_policy) {
    return null;
  }
  const companyPause = scopePauseBlock(
    "company",
    companyId,
    companyScopeRecord({
      companyId,
      name: row.company_name ?? "",
      status: row.company_status ?? "active",
      pauseReason: row.company_pause_reason,
      pausedAt: row.company_paused_at ? new Date(row.company_paused_at) : null,
    }),
    Boolean(row.has_company_policy),
  );
  if (companyPause) return { handled: true, block: companyPause };
  if (agentId !== null) {
    const agentPause = scopePauseBlock(
      "agent",
      agentId,
      agentScopeRecord({
        companyId,
        name: row.agent_name ?? "",
        status: row.agent_status ?? "idle",
        pauseReason: row.agent_pause_reason,
        lifecycleHolds: Array.isArray(row.agent_lifecycle_holds) ? row.agent_lifecycle_holds : [],
      }),
      Boolean(row.has_agent_policy),
    );
    if (agentPause) return { handled: true, block: agentPause };
  }
  if (projectId !== null) {
    const projectPause = scopePauseBlock(
      "project",
      projectId,
      projectScopeRecord({
        companyId,
        name: row.project_name ?? "",
        pauseReason: row.project_pause_reason,
        pausedAt: row.project_paused_at ? new Date(row.project_paused_at) : null,
      }),
      Boolean(row.has_project_policy),
    );
    if (projectPause) return { handled: true, block: projectPause };
  }
  return { handled: true, block: null };
}

async function tryFastNoAttemptedRunsPolicy(
  db: Db,
  companyId: string,
): Promise<boolean> {
  if (!canUseSingleQueryBudgetRead(db)) return false;
  const rawRows = await db.execute<{
    company_found: boolean;
    has_attempted_runs_policy: boolean;
  }>(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM ${companies} AS c
        WHERE c.id = ${companyId}::uuid
      ) AS company_found,
      EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.is_active = true
          AND bp.metric = 'attempted_runs'
          AND bp.amount > 0
      ) AS has_attempted_runs_policy
  `);
  const rows = Array.isArray(rawRows)
    ? rawRows
    : ((rawRows as { rows?: Array<{ company_found: boolean; has_attempted_runs_policy: boolean }> } | null | undefined)?.rows ?? []);
  const row = rows[0];
  if (!row?.company_found) throw notFound("Company not found");
  return !row.has_attempted_runs_policy;
}

async function tryFastNoAttemptedRunsOrExistingAttempt(
  db: Db,
  companyId: string,
  heartbeatRunId: string | null,
): Promise<boolean> {
  if (!canUseSingleQueryBudgetRead(db)) return false;
  const rawRows = await db.execute<{
    company_found: boolean;
    has_existing_attempt: boolean;
    has_attempted_runs_policy: boolean;
  }>(sql`
    SELECT
      EXISTS (
        SELECT 1 FROM ${companies} AS c
        WHERE c.id = ${companyId}::uuid
      ) AS company_found,
      CASE WHEN ${heartbeatRunId !== null} THEN EXISTS (
        SELECT 1 FROM ${budgetRunAttempts} AS bra
        WHERE bra.company_id = ${companyId}::uuid
          AND bra.heartbeat_run_id = ${heartbeatRunId}::uuid
      ) ELSE false END AS has_existing_attempt,
      EXISTS (
        SELECT 1 FROM ${budgetPolicies} AS bp
        WHERE bp.company_id = ${companyId}::uuid
          AND bp.is_active = true
          AND bp.metric = 'attempted_runs'
          AND bp.amount > 0
      ) AS has_attempted_runs_policy
  `);
  const rows = Array.isArray(rawRows)
    ? rawRows
    : ((rawRows as { rows?: Array<{ company_found: boolean; has_existing_attempt: boolean; has_attempted_runs_policy: boolean }> } | null | undefined)?.rows ?? []);
  const row = rows[0];
  if (!row?.company_found) throw notFound("Company not found");
  return !row.has_existing_attempt && !row.has_attempted_runs_policy;
}

export function budgetService(db: Db, _hooks: BudgetServiceHooks = {}) {
  ensureCostSpendReadCacheHooks(db);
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
    overview: (companyId: string, scopeFilter?: { scopeType: BudgetScopeType; scopeId: string }) =>
      budgetServiceInTransaction(db).overview(companyId, scopeFilter),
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
            SELECT count(*)::int
            FROM ${agents} AS ag
            WHERE ag.company_id = ${companyId}
              AND ag.status = 'paused'
              AND (ag.pause_reason = 'budget_unpriced' OR EXISTS (
                SELECT 1 FROM ${budgetPolicies} AS bp
                WHERE bp.company_id = ag.company_id
                  AND bp.scope_type = 'agent'
                  AND bp.scope_id = ag.id
              ))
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
      withBudgetSpan("budget.admission.inspect", async () => {
        const fast = await tryFastInvocationBlockRead(db, companyId, agentId, context);
        if (fast) return fast.block;
        return withAccountingReadSnapshot(db, companyId,
          tx => budgetServiceInTransaction(tx).getInvocationBlock(companyId, agentId, context));
      }),
    recordRunAttempt: async (companyId: string, input: RunAttemptRecordInput) => {
      if (await tryFastNoAttemptedRunsPolicy(db, companyId)) {
        return { allowed: true as const, block: null };
      }
      return withAccountingTransaction(db, companyId, async (tx, publications) =>
        budgetServiceInTransaction(tx, publications, { evaluate: true, now: new Date() }).recordRunAttempt(companyId, input),
      );
    },
    markRunAttemptPreLeaseFailed: async (companyId: string, input: Omit<RunAttemptRecordInput, "outcome">) => {
      if (await tryFastNoAttemptedRunsOrExistingAttempt(db, companyId, input.heartbeatRunId ?? null)) {
        return;
      }
      return withAccountingTransaction(db, companyId, async (tx, publications) =>
        budgetServiceInTransaction(tx, publications, { evaluate: true, now: new Date() }).markRunAttemptPreLeaseFailed(companyId, input),
      );
    },
    resolveIncident: async (companyId: string, incidentId: string, input: BudgetIncidentResolutionInput, actorUserId: string,
      actorSource?: string | null, options: { activityDetails?: Record<string, unknown> } = {}) => {
      const [scope] = await db.select({ scopeType: budgetIncidents.scopeType, scopeId: budgetIncidents.scopeId }).from(budgetIncidents)
        .where(and(eq(budgetIncidents.id, incidentId), eq(budgetIncidents.companyId, companyId)));
      if (!scope) throw notFound("Budget incident not found");
      return mutate(companyId, service => service.resolveIncident(companyId, incidentId, input, actorUserId, actorSource, options), scope);
    },
  };
}
