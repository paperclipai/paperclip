import { addCents, normalizeCents, usdToUnits, unitsToCents, type BudgetAttemptBreakdown } from "@paperclipai/shared";
import { and, eq, gte, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { agents, budgetPolicies, budgetReservations, budgetRunAttempts, browserUseRuns, browserUseSessions, costEvents, heartbeatRuns, issues, projects, teamMembers, type Db } from "@paperclipai/db";
import { withBudgetSpan } from "./budget-tracing.js";
import {
  buildBlockingUnpricedCostEventSql,
  buildTeamAgentsCteBodySql,
  buildTeamGroupLedgerSubquery,
  buildTeamGroupRunCapSubquery,
  type TeamWindowPolicyEntry,
} from "./budget-team-scope-sql.js";
import {
  isCacheableCostSpendDbHandle,
  readCachedBudgetLedgerSpends,
  type BudgetLedgerSpendRequest,
  type CachedBudgetLedgerSpend,
} from "./cost-spend-read-cache.js";
import { compileSqlTemplate, executeUnsafeSql, getUnsafeSqlClient, type CompiledSqlTemplate } from "./prepared-statements.js";

export interface BudgetExposure {
  ledgerCents: string;
  liveObservedCents: string;
  effectiveHeldCents: string;
  pendingTerminalRunCount: number;
  unpricedEventCount: number;
  /** Unconfirmed POSTs or unfinished uncapped browser work, separate from ledger data quality. */
  unknownBrowserRunCount: number;
  attemptBreakdown?: BudgetAttemptBreakdown;
  oldestAttemptExpiresAt?: Date | null;
}

export type SpendPolicy = Pick<typeof budgetPolicies.$inferSelect, "companyId" | "scopeType" | "scopeId" | "windowKind" | "metric">;
export type ObservedSpend = BudgetExposure & {
  windowStart: Date; windowEnd: Date; total: number; totalExact: string;
  /** Terminal runs whose accounting is unfinished. Display only: each one
   * contributes its bounded estimate to exposure and never gates admission. */
  pendingRunCount: number;
};

const ROLLING_WINDOW_MS: Record<string, number> = {
  rolling_24h: 24 * 60 * 60 * 1000,
  rolling_72h: 72 * 60 * 60 * 1000,
  rolling_7d: 7 * 24 * 60 * 60 * 1000,
};

export function rollingWindowDurationMs(kind: string): number | null {
  return ROLLING_WINDOW_MS[kind] ?? null;
}

export function budgetWindow(kind: string, now = new Date()) {
  const rollingMs = rollingWindowDurationMs(kind);
  if (rollingMs !== null) {
    return {
      start: new Date(now.getTime() - rollingMs),
      end: new Date(now.getTime()),
    };
  }
  return kind === "lifetime" ? { start: new Date(0), end: new Date(Date.UTC(9999, 0, 1)) }
    : { start: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)), end: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)) };
}

/** Only normalized per-run prices are exposure. An incomplete receipt can
 * contain a known partial price while still being unpriced for settlement. */
export function knownRunCostCents(usage: Record<string, unknown>): string | null {
  if (usage.billingType === "subscription_included" || usage.billingType === "subscription") return "0";
  if (usage.usageSource === "session_cumulative" || usage.usageBasis === "session_cumulative") return null;
  for (const value of [usage.cacheAdjustedCostUsd, usage.costUsdExact, usage.costUsd]) {
    if ((typeof value !== "number" || !Number.isFinite(value) || value < 0) && typeof value !== "string") continue;
    try {
      const amount = usdToUnits(value);
      if (amount >= 0n) return unitsToCents(amount);
    } catch { /* An older malformed field cannot erase a reliable later field. */ }
  }
  return null;
}

/** SQL compatibility for active runs written before the exposure projection.
 * Numeric text is bounded and checked before casting legacy JSON fields. */
function normalizedNumericCents(value: SQL, usd = false) {
  const scale = usd ? sql.raw("1000000000") : sql.raw("10000000");
  return sql`case when length(${value}) <= 160 and ${value} ~ '^[+]?[0-9]+([.][0-9]+)?([eE][+-]?[0-9]{1,3})?$'
    then case when abs(coalesce(substring(${value} from '[eE]([+-]?[0-9]+)$'), '0')::int) <= 100
      then case when round((${value})::numeric * ${scale}) <= 999999999999999999999999::numeric
        then round((${value})::numeric * ${scale}) / 10000000::numeric else null end
      else null end else null end`;
}

const usage = heartbeatRuns.usageJson;
const projected = normalizedNumericCents(sql`${usage}->'budgetExposure'->>'costCents'`);
const hasProjection = sql`jsonb_typeof(${usage}->'budgetExposure') = 'object'
  and jsonb_typeof(${usage}->'budgetExposure'->'sourceId') = 'string'
  and jsonb_typeof(${usage}->'budgetExposure'->'sequence') = 'number'`;
const legacy = sql`case when coalesce(${usage}->>'usageSource', 'per_run') <> 'session_cumulative'
  and coalesce(${usage}->>'usageBasis', 'per_run') <> 'session_cumulative' then
  coalesce(${normalizedNumericCents(sql`${usage}->>'cacheAdjustedCostUsd'`, true)},
  ${normalizedNumericCents(sql`${usage}->>'costUsdExact'`, true)}, ${normalizedNumericCents(sql`${usage}->>'costUsd'`, true)}) else null end`;
// The projection already separates attempts and cumulative/session counters.
// Raw compatibility fields are a fallback, never stronger monetary evidence.
// A canonical unknown projection must remain unknown, not inherit an unsafe
// cumulative aggregate retained only for old accounting compatibility.
const liveCost = sql`case when ${heartbeatRuns.costAccountedAt} is null and ${heartbeatRuns.id} is not null
  and coalesce(${usage}->>'billingType', '') not in ('subscription_included', 'subscription')
  then case when ${hasProjection} then coalesce(${projected}, 0)
    else coalesce(${projected}, ${legacy}, 0) end else 0 end`;

type BillableTemplateEntry = {
  policy: SpendPolicy;
  window: { start: Date; end: Date };
};

type LedgerTemplateBindCtx = {
  entries: readonly BudgetLedgerSpendRequest[];
};

type BillableBindCtx = {
  entries: readonly BillableTemplateEntry[];
  nowIso: string;
};

type RunCapBindCtx = {
  entries: readonly BillableTemplateEntry[];
  excludeRunId: string | null;
};

const MAX_COMPILED_BUDGET_TEMPLATES = 128;
const MAX_TEMPLATED_POLICIES_PER_BATCH = 16;
const billableTemplates = new Map<string, CompiledSqlTemplate<BillableBindCtx>>();
const ledgerOnlyTemplates = new Map<string, CompiledSqlTemplate<LedgerTemplateBindCtx>>();
const nonLedgerBillableTemplates = new Map<string, CompiledSqlTemplate<BillableBindCtx>>();
const runCapTemplates = new Map<string, CompiledSqlTemplate<RunCapBindCtx>>();

function sentinelUuid(tag: number, index: number): string {
  const tagHex = tag.toString(16).padStart(4, "0");
  const idxHex = index.toString(16).padStart(12, "0");
  return `00000000-0000-4000-${tagHex}-${idxHex}`;
}

function sentinelDate(offsetSec: number): Date {
  return new Date(1_900_000_000_000 + offsetSec * 1_000);
}

function assignPolicyScopeGroups(
  entries: ReadonlyArray<{ policy: Pick<SpendPolicy, "companyId" | "scopeType" | "scopeId"> }>,
): {
  companyGroups: number[];
  scopeGroups: number[];
  firstPosByCompanyGroup: number[];
  firstPosByScopeGroup: number[];
} {
  const companyGroupById = new Map<string, number>();
  const scopeGroupByKey = new Map<string, number>();
  const companyGroups = new Array<number>(entries.length);
  const scopeGroups = new Array<number>(entries.length);
  const firstPosByCompanyGroup: number[] = [];
  const firstPosByScopeGroup: number[] = [];

  for (let pos = 0; pos < entries.length; pos += 1) {
    const { companyId, scopeType, scopeId } = entries[pos]!.policy;
    let cGroup = companyGroupById.get(companyId);
    if (cGroup === undefined) {
      cGroup = companyGroupById.size;
      companyGroupById.set(companyId, cGroup);
      firstPosByCompanyGroup.push(pos);
    }
    const scopeKey = `${companyId}:${scopeType}:${scopeId}`;
    let sGroup = scopeGroupByKey.get(scopeKey);
    if (sGroup === undefined) {
      sGroup = scopeGroupByKey.size;
      scopeGroupByKey.set(scopeKey, sGroup);
      firstPosByScopeGroup.push(pos);
    }
    companyGroups[pos] = cGroup;
    scopeGroups[pos] = sGroup;
  }
  return { companyGroups, scopeGroups, firstPosByCompanyGroup, firstPosByScopeGroup };
}

function scopeCovers(
  a: Pick<SpendPolicy, "companyId" | "scopeType" | "scopeId">,
  b: Pick<SpendPolicy, "companyId" | "scopeType" | "scopeId">,
): boolean {
  if (a.companyId !== b.companyId) return false;
  if (a.scopeType === "company") return true;
  return a.scopeType === b.scopeType && a.scopeId === b.scopeId;
}

function ledgerScopeCovers(
  a: Pick<SpendPolicy, "companyId" | "scopeType" | "scopeId">,
  b: Pick<SpendPolicy, "companyId" | "scopeType" | "scopeId">,
): boolean {
  if (a.companyId !== b.companyId) return false;
  // Team ledger aggregates execute in isolated per-team subqueries (`team_ledger_k`)
  // rather than `ledger_base`, so a company-scope policy never covers a team
  // policy's scan bounds; only another window on the same team can subsume it.
  if (a.scopeType === "team" || b.scopeType === "team") {
    return a.scopeType === "team" && b.scopeType === "team" && a.scopeId === b.scopeId;
  }
  if (a.scopeType === "company") return true;
  return a.scopeType === b.scopeType && a.scopeId === b.scopeId;
}

function ledgerCovers(a: BudgetLedgerSpendRequest, b: BudgetLedgerSpendRequest): boolean {
  if (!ledgerScopeCovers(a.policy, b.policy)) return false;
  if (a.policy.windowKind === "lifetime") return true;
  if (b.policy.windowKind === "lifetime") return false;
  return (
    a.window.start.getTime() <= b.window.start.getTime() &&
    a.window.end.getTime() >= b.window.end.getTime()
  );
}

/**
 * Returns a mask of policies whose `WHERE` predicates are not subsumed by
 * another policy in the same batch. Per-policy `FILTER (WHERE ...)` clauses
 * remain exact; removing subsumed `OR` branches lets PostgreSQL plan a single
 * clean predicate instead of redundant `BitmapOr` / seq-scan branches.
 */
function selectNonSubsumedLedgerMask(items: readonly BudgetLedgerSpendRequest[]): boolean[] {
  const mask = new Array<boolean>(items.length).fill(true);
  for (let i = 0; i < items.length; i += 1) {
    const candidate = items[i]!;
    for (let j = 0; j < items.length; j += 1) {
      if (i === j) continue;
      const other = items[j]!;
      if (!ledgerCovers(other, candidate)) continue;
      const mutuallyCovers = ledgerCovers(candidate, other);
      if (!mutuallyCovers || j < i) {
        mask[i] = false;
        break;
      }
    }
  }
  return mask;
}

function selectNonSubsumedScopeMask(items: ReadonlyArray<{ policy: SpendPolicy }>): boolean[] {
  const mask = new Array<boolean>(items.length).fill(true);
  for (let i = 0; i < items.length; i += 1) {
    const candidate = items[i]!.policy;
    for (let j = 0; j < items.length; j += 1) {
      if (i === j) continue;
      const other = items[j]!.policy;
      if (!scopeCovers(other, candidate)) continue;
      const mutuallyCovers = scopeCovers(candidate, other);
      if (!mutuallyCovers || j < i) {
        mask[i] = false;
        break;
      }
    }
  }
  return mask;
}

function aliasSqlColumns(values: Record<string, SQL>) {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.as(key)]));
}

function teamScopeMatchSql(
  companyId: string,
  teamId: string,
  agentIdExpr: SQL,
  projectIdExpr: SQL,
  projectIdIsText = false,
): SQL {
  const projectIdMatchSql = projectIdIsText
    ? sql`p.id = (case when (${projectIdExpr}) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then (${projectIdExpr})::uuid else null end)`
    : sql`p.id = ${projectIdExpr}`;
  return sql`(
    (${agentIdExpr} is not null and (
      exists (
        select 1 from ${teamMembers} tm
        where tm.company_id = ${companyId}
          and tm.team_id = ${teamId}
          and tm.subject_type = 'agent'
          and tm.subject_id = ${agentIdExpr}::text
      )
      or exists (
        select 1 from ${agents} a
        where a.company_id = ${companyId}
          and a.id = ${agentIdExpr}
          and a.owner_team_id = ${teamId}
      )
    ))
    or (${projectIdExpr} is not null and exists (
      select 1 from ${projects} p
      where p.company_id = ${companyId}
        and ${projectIdMatchSql}
        and p.owner_team_id = ${teamId}
    ))
  )`;
}

function buildLedgerSubquery(
  db: Db,
  items: ReadonlyArray<BudgetLedgerSpendRequest & { index: number }>,
  ledgerMask?: readonly boolean[],
) {
  const ledgerColumns: Record<string, SQL> = {};
  const ledgerPredicates: SQL[] = [];
  const teamGroups = new Map<string, { companyId: string; teamId: string; policies: TeamWindowPolicyEntry[] }>();
  let hasNonTeamPolicy = false;

  for (let pos = 0; pos < items.length; pos += 1) {
    const { policy, index, window } = items[pos]!;
    const { start, end } = window;
    if (policy.scopeType === "team") {
      const groupKey = `${policy.companyId}:${policy.scopeId}`;
      let group = teamGroups.get(groupKey);
      if (!group) {
        group = { companyId: policy.companyId, teamId: policy.scopeId, policies: [] };
        teamGroups.set(groupKey, group);
      }
      group.policies.push({
        index,
        windowKind: policy.windowKind,
        start,
        end,
        includeInBounds: !ledgerMask || Boolean(ledgerMask[pos]),
      });
      continue;
    }
    hasNonTeamPolicy = true;
    const hasTimeBounds = policy.windowKind !== "lifetime";
    const ledger = and(
      eq(costEvents.companyId, policy.companyId),
      policy.scopeType === "agent" ? eq(costEvents.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? eq(costEvents.projectId, policy.scopeId) : undefined,
      hasTimeBounds ? and(gte(costEvents.occurredAt, start), lt(costEvents.occurredAt, end)) : undefined,
    )!;
    if (!ledgerMask || ledgerMask[pos]) {
      ledgerPredicates.push(ledger);
    }
    ledgerColumns[`total${index}`] = sql`coalesce(sum(${costEvents.costCents}) filter (where ${ledger}), 0)::text`;
    const finalCharge = sql`${costEvents.idempotencyKey} = 'heartbeat:' || ${costEvents.heartbeatRunId}::text || ':final'`;
    const exemptFromUnpricedBlock = sql`((${finalCharge}
        and exists (select 1 from ${heartbeatRuns} lost_receipt_run where lost_receipt_run.id = ${costEvents.heartbeatRunId}
          and lost_receipt_run.company_id = ${costEvents.companyId}
          and (lost_receipt_run.usage_json->>'accountingReceiptUnavailable' = 'true'
            or lost_receipt_run.usage_json->>'accountingClosureTimedOut' = 'true'
            or lost_receipt_run.usage_json->>'accountingCaptureFailed' = 'true'
            or coalesce(lost_receipt_run.usage_json->'pricingProvenance'->>'evidence', '') like '%lost on restore%')))
      or ${costEvents.costCents} > 0
      or (${costEvents.billingType} in ('metered_api', 'api', 'subscription') and ${costEvents.inputTokens} = 0 and ${costEvents.cachedInputTokens} = 0
        and ${costEvents.outputTokens} = 0))`;
    ledgerColumns[`unpriced${index}`] = sql`count(*) filter (where ${ledger} and ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included'
      and not ${exemptFromUnpricedBlock})::int`;
  }

  if (teamGroups.size === 0) {
    return db.select(aliasSqlColumns(ledgerColumns)).from(costEvents).where(or(...ledgerPredicates));
  }

  const relations: SQL[] = [];
  if (hasNonTeamPolicy) {
    const baseSubquery = db.select(aliasSqlColumns(ledgerColumns)).from(costEvents).where(or(...ledgerPredicates));
    relations.push(sql`(${baseSubquery}) as ledger_base`);
  }
  let groupIndex = 0;
  for (const group of teamGroups.values()) {
    const subquery = buildTeamGroupLedgerSubquery({
      groupIndex,
      companyId: group.companyId,
      teamId: group.teamId,
      policies: group.policies,
    });
    relations.push(sql`(${subquery}) as ${sql.raw(`team_ledger_${groupIndex}`)}`);
    groupIndex += 1;
  }
  return sql`select * from ${sql.join(relations, sql` cross join `)}`;
}

function browserExposureSql() {
  // Hosted browser work is a separate paid operation from its parent run.
  // Its durable hold survives unknown POST outcomes and monthly rollover.
  const browserHold = sql`${browserUseRuns.result}->'paperclipBudgetHold'`;
  const hasBrowserHold = sql`coalesce(jsonb_typeof(${browserHold}) = 'object'
    and ${browserHold}->>'invocationId' = ${browserUseRuns.invocationId}::text, false)`;
  // Earlier browser rows did not persist a cap/dispatch projection. Their
  // unfinished work remains unknown until a terminal receipt is accounted.
  const legacyBrowserPending = sql`not ${hasBrowserHold} and ${browserUseRuns.eventsDrained} = 0
    and (${browserUseRuns.providerRunId} is not null or ${browserUseRuns.status} in ('creating', 'unknown', 'queued', 'dispatching', 'running'))`;
  const browserIndexPredicate = sql`((coalesce(jsonb_typeof(${browserUseRuns.result}->'paperclipBudgetHold') = 'object', false) AND (${browserUseRuns.result}->'paperclipBudgetHold'->>'state') = 'held') OR (${browserUseRuns.eventsDrained} = 0 AND (${browserUseRuns.providerRunId} IS NOT NULL OR ${browserUseRuns.status} IN ('creating', 'unknown', 'queued', 'dispatching', 'running'))))`;
  const browserProjectIdExpr = sql`case when ${hasBrowserHold} then ${browserHold}->>'projectId' else ${issues.projectId}::text end`;
  // A successful uncapped POST still has no bounded monetary exposure until
  // terminal accounting. Introducing a budget cannot treat that work as free.
  // Older holds had no explicit flag: zero meant an uncapped dispatch. New
  // capped zero holds are distinct, and unstarted reservations are not spend.
  const uncapped = sql`case when ${browserHold}->>'uncapped' = 'false' then false
    when ${browserHold}->>'uncapped' = 'true' then true
    else coalesce(${normalizedNumericCents(sql`${browserHold}->>'amountCents'`)}, 0) = 0 end`;
  const dispatched = sql`(${browserUseRuns.providerRunId} is not null or ${browserHold}->>'dispatchCommittedAt' is not null)`;
  const unknown = sql`((${legacyBrowserPending}) or ${browserHold}->>'billingUnknown' = 'true' or (${uncapped} and ${dispatched}))`;
  return { browserHold, hasBrowserHold, legacyBrowserPending, browserIndexPredicate, browserProjectIdExpr, unknown };
}

function buildNonLedgerSubqueries(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number; window: { start: Date; end: Date } }>,
  nowIso: string,
  scopeMask?: readonly boolean[],
) {
  const heldColumns: Record<string, SQL> = {};
  const runColumns: Record<string, SQL> = {};
  const browserColumns: Record<string, SQL> = {};
  const heldPredicates: SQL[] = [];
  const runPredicates: SQL[] = [];
  const browserPredicates: SQL[] = [];
  for (let pos = 0; pos < billable.length; pos += 1) {
    const { policy, index, window } = billable[pos]!;
    const { start, end } = window;
    const includeInWhere = !scopeMask || scopeMask[pos];
    const held = and(eq(budgetReservations.companyId, policy.companyId), sql`${budgetReservations.state} = 'held'`,
      policy.scopeType === "agent" ? eq(budgetReservations.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? eq(budgetReservations.projectId, policy.scopeId) : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${budgetReservations.agentId}`, sql`${budgetReservations.projectId}`, false)
        : undefined)!;
    const { browserHold, hasBrowserHold, legacyBrowserPending, browserIndexPredicate, browserProjectIdExpr, unknown } = browserExposureSql();
    const browser = and(eq(browserUseRuns.companyId, policy.companyId), eq(browserUseSessions.companyId, policy.companyId),
      browserIndexPredicate,
      sql`((${hasBrowserHold} and ${browserHold}->>'state' = 'held') or (${legacyBrowserPending}))`,
      policy.scopeType === "agent" ? eq(browserUseSessions.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? sql`${browserProjectIdExpr} = ${policy.scopeId}` : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${browserUseSessions.agentId}`, browserProjectIdExpr, true)
        : undefined)!;
    if (includeInWhere) {
      browserPredicates.push(browser);
    }
    browserColumns[`held${index}`] = sql`coalesce(sum(${normalizedNumericCents(sql`${browserHold}->>'amountCents'`)}) filter (where ${browser}), 0)::text`;
    browserColumns[`unknown${index}`] = sql`count(*) filter (where ${browser} and ${unknown})::int`;
    const inWindow = policy.windowKind === "calendar_month_utc"
      ? sql`coalesce(${heartbeatRuns.finishedAt}, ${nowIso}::timestamptz) >= ${start.toISOString()}::timestamptz
        and coalesce(${heartbeatRuns.finishedAt}, ${nowIso}::timestamptz) < ${end.toISOString()}::timestamptz` : sql`true`;
    const lateReceiptDebt = sql`(${usage}->>'accountingLateReceiptPending') = 'true'`;
    const run = and(eq(heartbeatRuns.companyId, policy.companyId), or(sql`${heartbeatRuns.costAccountingPending} = true`, lateReceiptDebt),
      policy.scopeType === "agent" ? eq(heartbeatRuns.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? sql`${usage}->'ledgerScope'->>'projectId' = ${policy.scopeId}` : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${heartbeatRuns.agentId}`, sql`${usage}->'ledgerScope'->>'projectId'`, true)
        : undefined)!;
    const terminal = and(run, inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "cancelled", "interrupted"]), or(inWindow, lateReceiptDebt))!;
    // Keep correlated subqueries in nested SQL chunks. Drizzle strips column
    // qualifiers from a single-table selection's direct column chunks.
    const hasReservation = sql`exists (select 1 from ${budgetReservations}
      where ${budgetReservations.companyId} = ${heartbeatRuns.companyId}
        and ${budgetReservations.runId} = ${heartbeatRuns.id} and ${budgetReservations.state} = 'held')`;
    if (includeInWhere) {
      heldPredicates.push(held);
      runPredicates.push(run);
    }
    runColumns[`live${index}`] = sql`coalesce(sum(${liveCost}) filter (where ${run} and ${inWindow}), 0)::text`;
    runColumns[`unreserved${index}`] = sql`coalesce(sum(${liveCost}) filter (where ${run} and not ${hasReservation}), 0)::text`;
    // Reservations carry over UTC windows. A reservation and its running
    // observation describe one operation, so count their maximum, not both.
    heldColumns[`held${index}`] = sql`coalesce(sum(greatest(${budgetReservations.amountCents}, ${liveCost})) filter (where ${held}), 0)::text`;
    runColumns[`pending${index}`] = sql`count(*) filter (where ${terminal})::int`;
  }
  const heldQuery = db.select(aliasSqlColumns(heldColumns)).from(budgetReservations)
    .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, budgetReservations.runId), eq(heartbeatRuns.companyId, budgetReservations.companyId)))
    .where(or(...heldPredicates));
  const runsQuery = db.select(aliasSqlColumns(runColumns)).from(heartbeatRuns).where(or(...runPredicates));
  const browserQuery = db.select(aliasSqlColumns(browserColumns)).from(browserUseRuns)
    .innerJoin(browserUseSessions, and(eq(browserUseSessions.id, browserUseRuns.sessionId), eq(browserUseSessions.companyId, browserUseRuns.companyId)))
    .leftJoin(issues, and(eq(issues.id, browserUseSessions.issueId), eq(issues.companyId, browserUseSessions.companyId)))
    .where(or(...browserPredicates));
  return { heldQuery, runsQuery, browserQuery };
}

function buildBillableDrizzleSql(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number; window: { start: Date; end: Date } }>,
  nowIso: string,
  ledgerMask?: readonly boolean[],
  scopeMask?: readonly boolean[],
): SQL {
  const ledgerQuery = buildLedgerSubquery(db, billable, ledgerMask);
  const { heldQuery, runsQuery, browserQuery } = buildNonLedgerSubqueries(db, billable, nowIso, scopeMask);
  return sql`
    select row_to_json(ledger) as ledger, row_to_json(held) as held,
      row_to_json(runs) as runs, row_to_json(browser) as browser
    from (${ledgerQuery}) ledger cross join (${heldQuery}) held
      cross join (${runsQuery}) runs cross join (${browserQuery}) browser`;
}

function buildLedgerOnlyDrizzleSql(
  db: Db,
  items: ReadonlyArray<BudgetLedgerSpendRequest & { index: number }>,
  ledgerMask?: readonly boolean[],
): SQL {
  const ledgerQuery = buildLedgerSubquery(db, items, ledgerMask);
  return sql`select row_to_json(ledger) as ledger from (${ledgerQuery}) ledger`;
}

function buildNonLedgerBillableDrizzleSql(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number; window: { start: Date; end: Date } }>,
  nowIso: string,
  scopeMask?: readonly boolean[],
): SQL {
  const { heldQuery, runsQuery, browserQuery } = buildNonLedgerSubqueries(db, billable, nowIso, scopeMask);
  return sql`
    select row_to_json(held) as held, row_to_json(runs) as runs, row_to_json(browser) as browser
    from (${heldQuery}) held cross join (${runsQuery}) runs cross join (${browserQuery}) browser`;
}

function getCompiledBillableTemplate(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number }>,
  ledgerMask: readonly boolean[],
  scopeMask: readonly boolean[],
): CompiledSqlTemplate<BillableBindCtx> | null {
  if (billable.length > MAX_TEMPLATED_POLICIES_PER_BATCH) return null;
  const groups = assignPolicyScopeGroups(billable);
  const shapeKey = billable
    .map(
      ({ policy, index }, pos) =>
        `${index}:${policy.scopeType}:c${groups.companyGroups[pos]}:s${groups.scopeGroups[pos]}:${policy.windowKind === "lifetime" ? "L" : policy.windowKind === "calendar_month_utc" ? "M" : "R"}:${ledgerMask[pos] ? 1 : 0}:${scopeMask[pos] ? 1 : 0}`,
    )
    .join("|");
  const existing = billableTemplates.get(shapeKey);
  if (existing) return existing;

  const sentinelResolvers = new Map<unknown, (ctx: BillableBindCtx) => unknown>();
  const nowSentinelIso = sentinelDate(999_999).toISOString();
  sentinelResolvers.set(nowSentinelIso, (ctx) => ctx.nowIso);

  const sentinelItems = billable.map(({ policy, index }, pos) => {
    const cGroup = groups.companyGroups[pos]!;
    const sGroup = groups.scopeGroups[pos]!;
    const companySourcePos = groups.firstPosByCompanyGroup[cGroup]!;
    const scopeSourcePos = groups.firstPosByScopeGroup[sGroup]!;
    const companySentinel = sentinelUuid(1, cGroup);
    const scopeSentinel = sentinelUuid(2, sGroup);
    const startSentinel = sentinelDate(pos * 2 + 1);
    const endSentinel = sentinelDate(pos * 2 + 2);
    sentinelResolvers.set(companySentinel, (ctx) => ctx.entries[companySourcePos]!.policy.companyId);
    sentinelResolvers.set(scopeSentinel, (ctx) => ctx.entries[scopeSourcePos]!.policy.scopeId);
    sentinelResolvers.set(startSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.start.toISOString());
    sentinelResolvers.set(endSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.end.toISOString());
    return {
      policy: { ...policy, companyId: companySentinel, scopeId: scopeSentinel },
      index,
      window: { start: startSentinel, end: endSentinel },
    };
  });

  const template = compileSqlTemplate<BillableBindCtx>(
    buildBillableDrizzleSql(db, sentinelItems, nowSentinelIso, ledgerMask, scopeMask),
    (param) => sentinelResolvers.get(param) ?? null,
  );
  if (billableTemplates.size >= MAX_COMPILED_BUDGET_TEMPLATES) {
    const oldest = billableTemplates.keys().next().value;
    if (oldest !== undefined) billableTemplates.delete(oldest);
  }
  billableTemplates.set(shapeKey, template);
  return template;
}

function getCompiledLedgerOnlyTemplate(
  db: Db,
  items: readonly BudgetLedgerSpendRequest[],
  ledgerMask: readonly boolean[],
): CompiledSqlTemplate<LedgerTemplateBindCtx> | null {
  if (items.length > MAX_TEMPLATED_POLICIES_PER_BATCH) return null;
  const groups = assignPolicyScopeGroups(items);
  const shapeKey = items
    .map(
      ({ policy }, pos) =>
        `${pos}:${policy.scopeType}:c${groups.companyGroups[pos]}:s${groups.scopeGroups[pos]}:${policy.windowKind === "lifetime" ? "L" : policy.windowKind === "calendar_month_utc" ? "M" : "R"}:${ledgerMask[pos] ? 1 : 0}`,
    )
    .join("|");
  const existing = ledgerOnlyTemplates.get(shapeKey);
  if (existing) return existing;

  const sentinelResolvers = new Map<unknown, (ctx: LedgerTemplateBindCtx) => unknown>();
  const sentinelItems = items.map(({ policy }, pos) => {
    const cGroup = groups.companyGroups[pos]!;
    const sGroup = groups.scopeGroups[pos]!;
    const companySourcePos = groups.firstPosByCompanyGroup[cGroup]!;
    const scopeSourcePos = groups.firstPosByScopeGroup[sGroup]!;
    const companySentinel = sentinelUuid(5, cGroup);
    const scopeSentinel = sentinelUuid(6, sGroup);
    const startSentinel = sentinelDate(pos * 2 + 200);
    const endSentinel = sentinelDate(pos * 2 + 201);
    sentinelResolvers.set(companySentinel, (ctx) => ctx.entries[companySourcePos]!.policy.companyId);
    sentinelResolvers.set(scopeSentinel, (ctx) => ctx.entries[scopeSourcePos]!.policy.scopeId);
    sentinelResolvers.set(startSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.start.toISOString());
    sentinelResolvers.set(endSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.end.toISOString());
    return {
      policy: { ...policy, companyId: companySentinel, scopeId: scopeSentinel },
      index: pos,
      window: { start: startSentinel, end: endSentinel },
    };
  });

  const template = compileSqlTemplate<LedgerTemplateBindCtx>(
    buildLedgerOnlyDrizzleSql(db, sentinelItems, ledgerMask),
    (param) => sentinelResolvers.get(param) ?? null,
  );
  if (ledgerOnlyTemplates.size >= MAX_COMPILED_BUDGET_TEMPLATES) {
    const oldest = ledgerOnlyTemplates.keys().next().value;
    if (oldest !== undefined) ledgerOnlyTemplates.delete(oldest);
  }
  ledgerOnlyTemplates.set(shapeKey, template);
  return template;
}

function getCompiledNonLedgerBillableTemplate(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number }>,
  scopeMask: readonly boolean[],
): CompiledSqlTemplate<BillableBindCtx> | null {
  if (billable.length > MAX_TEMPLATED_POLICIES_PER_BATCH) return null;
  const groups = assignPolicyScopeGroups(billable);
  const shapeKey = billable
    .map(
      ({ policy, index }, pos) =>
        `${index}:${policy.scopeType}:c${groups.companyGroups[pos]}:s${groups.scopeGroups[pos]}:${policy.windowKind === "lifetime" ? "L" : policy.windowKind === "calendar_month_utc" ? "M" : "R"}:${scopeMask[pos] ? 1 : 0}`,
    )
    .join("|");
  const existing = nonLedgerBillableTemplates.get(shapeKey);
  if (existing) return existing;

  const sentinelResolvers = new Map<unknown, (ctx: BillableBindCtx) => unknown>();
  const nowSentinelIso = sentinelDate(999_998).toISOString();
  sentinelResolvers.set(nowSentinelIso, (ctx) => ctx.nowIso);

  const sentinelItems = billable.map(({ policy, index }, pos) => {
    const cGroup = groups.companyGroups[pos]!;
    const sGroup = groups.scopeGroups[pos]!;
    const companySourcePos = groups.firstPosByCompanyGroup[cGroup]!;
    const scopeSourcePos = groups.firstPosByScopeGroup[sGroup]!;
    const companySentinel = sentinelUuid(7, cGroup);
    const scopeSentinel = sentinelUuid(8, sGroup);
    const startSentinel = sentinelDate(pos * 2 + 300);
    const endSentinel = sentinelDate(pos * 2 + 301);
    sentinelResolvers.set(companySentinel, (ctx) => ctx.entries[companySourcePos]!.policy.companyId);
    sentinelResolvers.set(scopeSentinel, (ctx) => ctx.entries[scopeSourcePos]!.policy.scopeId);
    sentinelResolvers.set(startSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.start.toISOString());
    sentinelResolvers.set(endSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.end.toISOString());
    return {
      policy: { ...policy, companyId: companySentinel, scopeId: scopeSentinel },
      index,
      window: { start: startSentinel, end: endSentinel },
    };
  });

  const template = compileSqlTemplate<BillableBindCtx>(
    buildNonLedgerBillableDrizzleSql(db, sentinelItems, nowSentinelIso, scopeMask),
    (param) => sentinelResolvers.get(param) ?? null,
  );
  if (nonLedgerBillableTemplates.size >= MAX_COMPILED_BUDGET_TEMPLATES) {
    const oldest = nonLedgerBillableTemplates.keys().next().value;
    if (oldest !== undefined) nonLedgerBillableTemplates.delete(oldest);
  }
  nonLedgerBillableTemplates.set(shapeKey, template);
  return template;
}

function buildRunCapDrizzleSql(
  db: Db,
  runCapPolicies: ReadonlyArray<{ policy: SpendPolicy; index: number; window: { start: Date; end: Date } }>,
  excludeRunId: string | null,
): SQL {
  const attemptColumns: Record<string, SQL> = {};
  const attemptPredicates: SQL[] = [];
  const teamGroups = new Map<string, { companyId: string; teamId: string; policies: TeamWindowPolicyEntry[] }>();
  let hasNonTeamPolicy = false;

  for (const { policy, index, window } of runCapPolicies) {
    const { start, end } = window;
    if (policy.scopeType === "team") {
      const groupKey = `${policy.companyId}:${policy.scopeId}`;
      let group = teamGroups.get(groupKey);
      if (!group) {
        group = { companyId: policy.companyId, teamId: policy.scopeId, policies: [] };
        teamGroups.set(groupKey, group);
      }
      group.policies.push({ index, windowKind: policy.windowKind, start, end, includeInBounds: true });
      continue;
    }
    hasNonTeamPolicy = true;
    const hasTimeBounds = policy.windowKind !== "lifetime";
    const predicate = and(
      eq(budgetRunAttempts.companyId, policy.companyId),
      ne(budgetRunAttempts.outcome, "blocked"),
      excludeRunId
        ? sql`(${budgetRunAttempts.heartbeatRunId} is null or ${budgetRunAttempts.heartbeatRunId} <> ${excludeRunId}::uuid)`
        : undefined,
      policy.scopeType === "agent" ? eq(budgetRunAttempts.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? eq(budgetRunAttempts.projectId, policy.scopeId) : undefined,
      hasTimeBounds
        ? and(gte(budgetRunAttempts.attemptedAt, start), sql`${budgetRunAttempts.attemptedAt} <= ${end.toISOString()}::timestamptz`)
        : undefined,
    )!;
    attemptPredicates.push(predicate);
    attemptColumns[`count${index}`] = sql`count(*) filter (where ${predicate})::int`;
    attemptColumns[`manual${index}`] = sql`count(*) filter (where ${predicate} and ${budgetRunAttempts.outcome} <> 'pre_lease_failed' and ${budgetRunAttempts.triggerKind} = 'manual')::int`;
    attemptColumns[`scheduled${index}`] = sql`count(*) filter (where ${predicate} and ${budgetRunAttempts.outcome} <> 'pre_lease_failed' and ${budgetRunAttempts.triggerKind} = 'scheduled')::int`;
    attemptColumns[`delegated${index}`] = sql`count(*) filter (where ${predicate} and ${budgetRunAttempts.outcome} <> 'pre_lease_failed' and ${budgetRunAttempts.triggerKind} = 'delegated')::int`;
    attemptColumns[`webhook${index}`] = sql`count(*) filter (where ${predicate} and ${budgetRunAttempts.outcome} <> 'pre_lease_failed' and ${budgetRunAttempts.triggerKind} = 'webhook')::int`;
    attemptColumns[`retried${index}`] = sql`count(*) filter (where ${predicate} and ${budgetRunAttempts.outcome} <> 'pre_lease_failed' and ${budgetRunAttempts.triggerKind} = 'retried')::int`;
    attemptColumns[`preLeaseFailed${index}`] = sql`count(*) filter (where ${predicate} and (${budgetRunAttempts.outcome} = 'pre_lease_failed' or ${budgetRunAttempts.triggerKind} = 'pre_lease_failed'))::int`;
    attemptColumns[`oldest${index}`] = sql`min(${budgetRunAttempts.attemptedAt}) filter (where ${predicate})`;
  }

  if (teamGroups.size === 0) {
    const attemptQuery = db.select(aliasSqlColumns(attemptColumns)).from(budgetRunAttempts).where(or(...attemptPredicates));
    return sql`select row_to_json(attempts) as attempts from (${attemptQuery}) attempts`;
  }

  const relations: SQL[] = [];
  if (hasNonTeamPolicy) {
    const baseQuery = db.select(aliasSqlColumns(attemptColumns)).from(budgetRunAttempts).where(or(...attemptPredicates));
    relations.push(sql`(${baseQuery}) as attempts_base`);
  }
  let groupIndex = 0;
  for (const group of teamGroups.values()) {
    const subquery = buildTeamGroupRunCapSubquery({
      groupIndex,
      companyId: group.companyId,
      teamId: group.teamId,
      policies: group.policies,
      excludeRunId,
    });
    relations.push(sql`(${subquery}) as ${sql.raw(`team_attempts_${groupIndex}`)}`);
    groupIndex += 1;
  }
  return sql`select row_to_json(attempts) as attempts from (select * from ${sql.join(relations, sql` cross join `)}) attempts`;
}

function getCompiledRunCapTemplate(
  db: Db,
  runCapPolicies: ReadonlyArray<{ policy: SpendPolicy; index: number }>,
  hasExcludeRunId: boolean,
): CompiledSqlTemplate<RunCapBindCtx> | null {
  if (runCapPolicies.length > MAX_TEMPLATED_POLICIES_PER_BATCH) return null;
  const groups = assignPolicyScopeGroups(runCapPolicies);
  const shapeKey =
    `${hasExcludeRunId ? "ex" : "all"}|` +
    runCapPolicies
      .map(
        ({ policy, index }, pos) =>
          `${index}:${policy.scopeType}:c${groups.companyGroups[pos]}:s${groups.scopeGroups[pos]}:${policy.windowKind === "lifetime" ? "L" : "B"}`,
      )
      .join("|");
  const existing = runCapTemplates.get(shapeKey);
  if (existing) return existing;

  const sentinelResolvers = new Map<unknown, (ctx: RunCapBindCtx) => unknown>();
  const excludeSentinel = hasExcludeRunId ? sentinelUuid(9, 0) : null;
  if (excludeSentinel) {
    sentinelResolvers.set(excludeSentinel, (ctx) => ctx.excludeRunId);
  }
  const sentinelItems = runCapPolicies.map(({ policy, index }, pos) => {
    const cGroup = groups.companyGroups[pos]!;
    const sGroup = groups.scopeGroups[pos]!;
    const companySourcePos = groups.firstPosByCompanyGroup[cGroup]!;
    const scopeSourcePos = groups.firstPosByScopeGroup[sGroup]!;
    const companySentinel = sentinelUuid(3, cGroup);
    const scopeSentinel = sentinelUuid(4, sGroup);
    const startSentinel = sentinelDate(pos * 2 + 100);
    const endSentinel = sentinelDate(pos * 2 + 101);
    sentinelResolvers.set(companySentinel, (ctx) => ctx.entries[companySourcePos]!.policy.companyId);
    sentinelResolvers.set(scopeSentinel, (ctx) => ctx.entries[scopeSourcePos]!.policy.scopeId);
    sentinelResolvers.set(startSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.start.toISOString());
    sentinelResolvers.set(endSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.end.toISOString());
    return {
      policy: { ...policy, companyId: companySentinel, scopeId: scopeSentinel },
      index,
      window: { start: startSentinel, end: endSentinel },
    };
  });

  const template = compileSqlTemplate<RunCapBindCtx>(
    buildRunCapDrizzleSql(db, sentinelItems, excludeSentinel),
    (param) => sentinelResolvers.get(param) ?? null,
  );
  if (runCapTemplates.size >= MAX_COMPILED_BUDGET_TEMPLATES) {
    const oldest = runCapTemplates.keys().next().value;
    if (oldest !== undefined) runCapTemplates.delete(oldest);
  }
  runCapTemplates.set(shapeKey, template);
  return template;
}

/** Batched ledger, held-operation and unfinished-run aggregates. Never scans
 * agents or receipt history; each policy retains its own scope and window. */
async function readObservedSpends(
  db: Db,
  policies: SpendPolicy[],
  now: Date,
  options: { excludeRunId?: string | null } = {},
): Promise<ObservedSpend[]> {
  if (policies.length === 0) return [];
  // Deduplicate identical (company, scope, window, metric) policies so SQL
  // never computes redundant FILTER aggregates for duplicate inputs.
  const uniqueIndexByKey = new Map<string, number>();
  const uniquePolicies: SpendPolicy[] = [];
  const policyToUniqueIndex = new Array<number>(policies.length);
  for (let i = 0; i < policies.length; i += 1) {
    const policy = policies[i]!;
    const key = `${policy.companyId}:${policy.scopeType}:${policy.scopeId}:${policy.windowKind}:${policy.metric}`;
    let uniqueIndex = uniqueIndexByKey.get(key);
    if (uniqueIndex === undefined) {
      uniqueIndex = uniquePolicies.length;
      uniqueIndexByKey.set(key, uniqueIndex);
      uniquePolicies.push(policy);
    }
    policyToUniqueIndex[i] = uniqueIndex;
  }

  const windows = uniquePolicies.map(policy => budgetWindow(policy.windowKind, now));
  const billable = uniquePolicies
    .map((policy, index) => ({ policy, index, window: windows[index]! }))
    .filter(({ policy }) => policy.metric === "billed_cents");
  const runCapPolicies = uniquePolicies
    .map((policy, index) => ({ policy, index, window: windows[index]! }))
    .filter(({ policy }) => policy.metric === "attempted_runs");

  const unsafeClient = getUnsafeSqlClient(db);
  const nowIso = now.toISOString();

  // A single statement preserves hold-to-ledger atomicity inside transactions.
  // For non-transactional root Db reads, serve `cost_events` ledger aggregates
  // through the write-invalidated spend cache so repeated reads avoid scanning
  // `cost_events`, while keeping `held`, `runs`, and `browser` live from DB.
  let ledger: Record<string, string> = {}, held: Record<string, string> = {}, runs: Record<string, string> = {}, browser: Record<string, string> = {};
  if (billable.length) {
    const scopeMask = selectNonSubsumedScopeMask(billable);
    if (isCacheableCostSpendDbHandle(db)) {
      type LedgerOnlyRow = { ledger: Record<string, string> };
      type NonLedgerBillableRow = {
        held: Record<string, string>;
        runs: Record<string, string>;
        browser: Record<string, string>;
      };
      const fetchLedgerOnly = async (
        missing: readonly BudgetLedgerSpendRequest[],
      ): Promise<CachedBudgetLedgerSpend[]> => {
        const missingLedgerMask = selectNonSubsumedLedgerMask(missing);
        const template = unsafeClient ? getCompiledLedgerOnlyTemplate(db, missing, missingLedgerMask) : null;
        const [ledgerRow] = template && unsafeClient
          ? await executeUnsafeSql<LedgerOnlyRow>(unsafeClient, template.sql, template.bind({ entries: missing }))
          : await db.execute<LedgerOnlyRow>(
              buildLedgerOnlyDrizzleSql(
                db,
                missing.map((entry, pos) => ({ ...entry, index: pos })),
                missingLedgerMask,
              ),
            );
        const ledgerValues = ledgerRow?.ledger ?? {};
        return missing.map((_, pos) => ({
          ledgerCents: normalizeCents(String(ledgerValues[`total${pos}`] ?? 0)),
          unpricedEventCount: Number(ledgerValues[`unpriced${pos}`] ?? 0),
        }));
      };
      const nonLedgerTemplate = unsafeClient ? getCompiledNonLedgerBillableTemplate(db, billable, scopeMask) : null;
      const [ledgerSpends, [nonLedgerRow]] = await Promise.all([
        readCachedBudgetLedgerSpends(db, billable, fetchLedgerOnly),
        nonLedgerTemplate && unsafeClient
          ? executeUnsafeSql<NonLedgerBillableRow>(unsafeClient, nonLedgerTemplate.sql, nonLedgerTemplate.bind({ entries: billable, nowIso }))
          : db.execute<NonLedgerBillableRow>(buildNonLedgerBillableDrizzleSql(db, billable, nowIso, scopeMask)),
      ]);
      for (let pos = 0; pos < billable.length; pos += 1) {
        const { index } = billable[pos]!;
        const spend = ledgerSpends[pos]!;
        ledger[`total${index}`] = spend.ledgerCents;
        ledger[`unpriced${index}`] = String(spend.unpricedEventCount);
      }
      ({ held, runs, browser } = nonLedgerRow);
    } else {
      type BillableRow = {
        ledger: Record<string, string>;
        held: Record<string, string>;
        runs: Record<string, string>;
        browser: Record<string, string>;
      };
      const ledgerMask = selectNonSubsumedLedgerMask(billable);
      const template = unsafeClient ? getCompiledBillableTemplate(db, billable, ledgerMask, scopeMask) : null;
      const [row] = template && unsafeClient
        ? await executeUnsafeSql<BillableRow>(unsafeClient, template.sql, template.bind({ entries: billable, nowIso }))
        : await db.execute<BillableRow>(buildBillableDrizzleSql(db, billable, nowIso, ledgerMask, scopeMask));
      ({ ledger, held, runs, browser } = row);
    }
  }
  let attempts: Record<string, string | null> = {};
  if (runCapPolicies.length) {
    type AttemptRow = { attempts: Record<string, string | null> };
    const excludeRunId = options.excludeRunId ?? null;
    const template = unsafeClient ? getCompiledRunCapTemplate(db, runCapPolicies, Boolean(excludeRunId)) : null;
    const [attemptRow] = template && unsafeClient
      ? await executeUnsafeSql<AttemptRow>(unsafeClient, template.sql, template.bind({ entries: runCapPolicies, excludeRunId }))
      : await db.execute<AttemptRow>(buildRunCapDrizzleSql(db, runCapPolicies, excludeRunId));
    attempts = attemptRow?.attempts ?? {};
  }
  const uniqueResults: ObservedSpend[] = uniquePolicies.map((policy, index) => {
    if (policy.metric === "attempted_runs") {
      const count = Number(attempts[`count${index}`] ?? 0);
      const totalExact = normalizeCents(String(count));
      const oldestRaw = attempts[`oldest${index}`];
      const rollingMs = rollingWindowDurationMs(policy.windowKind);
      const oldestAttemptExpiresAt =
        oldestRaw && rollingMs !== null ? new Date(new Date(oldestRaw).getTime() + rollingMs) : null;
      return {
        windowStart: windows[index]!.start,
        windowEnd: windows[index]!.end,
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
          manual: Number(attempts[`manual${index}`] ?? 0),
          scheduled: Number(attempts[`scheduled${index}`] ?? 0),
          delegated: Number(attempts[`delegated${index}`] ?? 0),
          webhook: Number(attempts[`webhook${index}`] ?? 0),
          retried: Number(attempts[`retried${index}`] ?? 0),
          preLeaseFailed: Number(attempts[`preLeaseFailed${index}`] ?? 0),
        },
        oldestAttemptExpiresAt,
      };
    }
    const ledgerCents = normalizeCents(String(ledger[`total${index}`] ?? 0));
    const liveObservedCents = normalizeCents(String(runs[`live${index}`] ?? 0));
    const totalExact = addCents(ledgerCents, liveObservedCents);
    const pendingRunCount = Number(runs[`pending${index}`] ?? 0);
    return { windowStart: windows[index]!.start, windowEnd: windows[index]!.end,
      ledgerCents, liveObservedCents, effectiveHeldCents: addCents(String(held[`held${index}`] ?? 0), String(runs[`unreserved${index}`] ?? 0), String(browser[`held${index}`] ?? 0)),
      total: Number(totalExact), totalExact, pendingRunCount, pendingTerminalRunCount: pendingRunCount,
      unpricedEventCount: Number(ledger[`unpriced${index}`] ?? 0), unknownBrowserRunCount: Number(browser[`unknown${index}`] ?? 0) };
  });
  return policyToUniqueIndex.map((uniqueIndex) => uniqueResults[uniqueIndex]!);
}

export async function computeObservedSpend(db: Db, policy: SpendPolicy, now = new Date()) {
  return (await computeObservedSpends(db, [policy], now))[0];
}

export function computeObservedSpends(
  db: Db,
  policies: SpendPolicy[],
  now = new Date(),
  maxPoliciesPerStatement = 128,
  options: { excludeRunId?: string | null } = {},
): Promise<ObservedSpend[]> {
  return withBudgetSpan("budget.exposure.evaluate", async () => {
    // Each policy contributes several aggregate columns. Bound statement width
    // below PostgreSQL's target-list limit. Multi-scope evaluators/reports own
    // a repeatable-read transaction; individual admission batches fit one SQL.
    const batchSize = Math.min(128, Math.max(1, Math.floor(maxPoliciesPerStatement) || 1));
    const result: ObservedSpend[] = [];
    for (let offset = 0; offset < policies.length; offset += batchSize)
      result.push(...await readObservedSpends(db, policies.slice(offset, offset + batchSize), now, options));
    return result;
  }, { "budget.policy_count": policies.length });
}

export type UnpricedUsageSource = { agentId: string | null; model: string | null };

export async function listUnpricedUsageSources(db: Db, policies: readonly SpendPolicy[], now = new Date()): Promise<UnpricedUsageSource[][]> {
  const result: UnpricedUsageSource[][] = policies.map(() => []);
  const billed = [...policies.entries()].filter(([, policy]) => policy.metric === "billed_cents");
  if (billed.length === 0) return result;
  const { hasBrowserHold, browserHold, legacyBrowserPending, browserIndexPredicate, browserProjectIdExpr, unknown } = browserExposureSql();
  const eventSelects = billed.map(([index, policy]) => {
    const { start, end } = budgetWindow(policy.windowKind, now);
    const inWindow = policy.windowKind === "lifetime" ? sql``
      : sql`and ce.occurred_at >= ${start.toISOString()}::timestamptz and ce.occurred_at < ${end.toISOString()}::timestamptz`;
    const eventScope = policy.scopeType === "agent" ? sql`and ce.agent_id = ${policy.scopeId}::uuid`
      : policy.scopeType === "project" ? sql`and ce.project_id = ${policy.scopeId}::uuid`
      : policy.scopeType === "team" ? sql`and (
          ce.agent_id in (${buildTeamAgentsCteBodySql(policy.companyId, policy.scopeId)})
          or ce.project_id in (select p.id from ${projects} p
            where p.company_id = ${policy.companyId}::uuid and p.owner_team_id = ${policy.scopeId}::uuid))`
      : sql``;
    return sql`(select distinct ${index}::int as policy_index, ce.agent_id, ce.model from ${costEvents} ce
      where ce.company_id = ${policy.companyId}::uuid ${inWindow} ${eventScope} and ${buildBlockingUnpricedCostEventSql()})`;
  });
  const browserSelects = billed.map(([index, policy]) => {
    const scope = and(eq(browserUseRuns.companyId, policy.companyId), browserIndexPredicate,
      sql`((${hasBrowserHold} and ${browserHold}->>'state' = 'held') or (${legacyBrowserPending}))`, unknown,
      policy.scopeType === "agent" ? eq(browserUseSessions.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? sql`${browserProjectIdExpr} = ${policy.scopeId}` : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${browserUseSessions.agentId}`, browserProjectIdExpr, true)
        : undefined);
    return sql`(select distinct ${index}::int as policy_index, ${browserUseSessions.agentId} as agent_id, null::text as model
      from ${browserUseRuns}
      inner join ${browserUseSessions} on ${browserUseSessions.id} = ${browserUseRuns.sessionId} and ${browserUseSessions.companyId} = ${browserUseRuns.companyId}
      left join ${issues} on ${issues.id} = ${browserUseSessions.issueId} and ${issues.companyId} = ${browserUseSessions.companyId}
      where ${scope})`;
  });
  const rows = await db.execute<{ policy_index: number; agent_id: string | null; model: string | null }>(
    sql.join([...eventSelects, ...browserSelects], sql` union all `));
  for (const row of rows) result[row.policy_index]!.push({ agentId: row.agent_id, model: row.model });
  return result;
}
