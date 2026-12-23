import { addCents, normalizeCents, usdToUnits, unitsToCents, type BudgetAttemptBreakdown } from "@paperclipai/shared";
import { and, eq, gte, inArray, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { agents, budgetPolicies, budgetReservations, budgetRunAttempts, browserUseRuns, browserUseSessions, costEvents, heartbeatRuns, issues, projects, teamMembers, type Db } from "@paperclipai/db";
import { withBudgetSpan } from "./budget-tracing.js";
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
  const scale = usd ? 1_000_000_000 : 10_000_000;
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
const runCapTemplates = new Map<string, CompiledSqlTemplate<RunCapBindCtx>>();

function sentinelUuid(tag: number, index: number): string {
  const tagHex = tag.toString(16).padStart(4, "0");
  const idxHex = index.toString(16).padStart(12, "0");
  return `00000000-0000-4000-${tagHex}-${idxHex}`;
}

function sentinelDate(offsetSec: number): Date {
  return new Date(1_900_000_000_000 + offsetSec * 1_000);
}

function teamScopeMatchSql(
  companyId: string,
  teamId: string,
  agentIdExpr: SQL,
  projectIdExpr: SQL,
): SQL {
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
        and p.id::text = ${projectIdExpr}::text
        and p.owner_team_id = ${teamId}
    ))
  )`;
}

function buildBillableDrizzleSql(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number; window: { start: Date; end: Date } }>,
  nowIso: string,
): SQL {
  const ledgerColumns: Record<string, SQL> = {}, heldColumns: Record<string, SQL> = {}, runColumns: Record<string, SQL> = {}, browserColumns: Record<string, SQL> = {};
  const ledgerPredicates: SQL[] = [], heldPredicates: SQL[] = [], runPredicates: SQL[] = [], browserPredicates: SQL[] = [];
  for (const { policy, index, window } of billable) {
    const { start, end } = window;
    const hasTimeBounds = policy.windowKind !== "lifetime";
    const ledger = and(eq(costEvents.companyId, policy.companyId),
      policy.scopeType === "agent" ? eq(costEvents.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? eq(costEvents.projectId, policy.scopeId) : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${costEvents.agentId}`, sql`${costEvents.projectId}`)
        : undefined,
      hasTimeBounds ? and(gte(costEvents.occurredAt, start), lt(costEvents.occurredAt, end)) : undefined)!;
    const held = and(eq(budgetReservations.companyId, policy.companyId), sql`${budgetReservations.state} = 'held'`,
      policy.scopeType === "agent" ? eq(budgetReservations.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? eq(budgetReservations.projectId, policy.scopeId) : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${budgetReservations.agentId}`, sql`${budgetReservations.projectId}`)
        : undefined)!;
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
    const browser = and(eq(browserUseRuns.companyId, policy.companyId), eq(browserUseSessions.companyId, policy.companyId),
      browserIndexPredicate,
      sql`((${hasBrowserHold} and ${browserHold}->>'state' = 'held') or (${legacyBrowserPending}))`,
      policy.scopeType === "agent" ? eq(browserUseSessions.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? sql`${browserProjectIdExpr} = ${policy.scopeId}` : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${browserUseSessions.agentId}`, browserProjectIdExpr)
        : undefined)!;
    browserPredicates.push(browser);
    browserColumns[`held${index}`] = sql`coalesce(sum(${normalizedNumericCents(sql`${browserHold}->>'amountCents'`)}) filter (where ${browser}), 0)::text`;
    // A successful uncapped POST still has no bounded monetary exposure until
    // terminal accounting. Introducing a budget cannot treat that work as free.
    // Older holds had no explicit flag: zero meant an uncapped dispatch. New
    // capped zero holds are distinct, and unstarted reservations are not spend.
    const uncapped = sql`case when ${browserHold}->>'uncapped' = 'false' then false
      when ${browserHold}->>'uncapped' = 'true' then true
      else coalesce(${normalizedNumericCents(sql`${browserHold}->>'amountCents'`)}, 0) = 0 end`;
    const dispatched = sql`(${browserUseRuns.providerRunId} is not null or ${browserHold}->>'dispatchCommittedAt' is not null)`;
    browserColumns[`unknown${index}`] = sql`count(*) filter (where ${browser} and
      ((${legacyBrowserPending}) or ${browserHold}->>'billingUnknown' = 'true' or (${uncapped} and ${dispatched})))::int`;
    const inWindow = policy.windowKind === "calendar_month_utc"
      ? sql`coalesce(${heartbeatRuns.finishedAt}, ${nowIso}::timestamptz) >= ${start.toISOString()}::timestamptz
        and coalesce(${heartbeatRuns.finishedAt}, ${nowIso}::timestamptz) < ${end.toISOString()}::timestamptz` : sql`true`;
    const lateReceiptDebt = sql`(${usage}->>'accountingLateReceiptPending') = 'true'`;
    const run = and(eq(heartbeatRuns.companyId, policy.companyId), or(sql`${heartbeatRuns.costAccountingPending} = true`, lateReceiptDebt),
      policy.scopeType === "agent" ? eq(heartbeatRuns.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? sql`${usage}->'ledgerScope'->>'projectId' = ${policy.scopeId}` : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${heartbeatRuns.agentId}`, sql`${usage}->'ledgerScope'->>'projectId'`)
        : undefined)!;
    const terminal = and(run, inArray(heartbeatRuns.status, ["succeeded", "failed", "timed_out", "cancelled", "interrupted"]), or(inWindow, lateReceiptDebt))!;
    // Keep correlated subqueries in nested SQL chunks. Drizzle strips column
    // qualifiers from a single-table selection's direct column chunks.
    const hasReservation = sql`exists (select 1 from ${budgetReservations}
      where ${budgetReservations.companyId} = ${heartbeatRuns.companyId}
        and ${budgetReservations.runId} = ${heartbeatRuns.id} and ${budgetReservations.state} = 'held')`;
    ledgerPredicates.push(ledger); heldPredicates.push(held); runPredicates.push(run);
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
    runColumns[`live${index}`] = sql`coalesce(sum(${liveCost}) filter (where ${run} and ${inWindow}), 0)::text`;
    runColumns[`unreserved${index}`] = sql`coalesce(sum(${liveCost}) filter (where ${run} and not ${hasReservation}), 0)::text`;
    // Reservations carry over UTC windows. A reservation and its running
    // observation describe one operation, so count their maximum, not both.
    heldColumns[`held${index}`] = sql`coalesce(sum(greatest(${budgetReservations.amountCents}, ${liveCost})) filter (where ${held}), 0)::text`;
    runColumns[`pending${index}`] = sql`count(*) filter (where ${terminal})::int`;
  }
  const columns = (values: Record<string, SQL>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.as(key)]));
  const ledgerQuery = db.select(columns(ledgerColumns)).from(costEvents).where(or(...ledgerPredicates));
  const heldQuery = db.select(columns(heldColumns)).from(budgetReservations)
    .leftJoin(heartbeatRuns, and(eq(heartbeatRuns.id, budgetReservations.runId), eq(heartbeatRuns.companyId, budgetReservations.companyId)))
    .where(or(...heldPredicates));
  const runsQuery = db.select(columns(runColumns)).from(heartbeatRuns).where(or(...runPredicates));
  const browserQuery = db.select(columns(browserColumns)).from(browserUseRuns)
    .innerJoin(browserUseSessions, and(eq(browserUseSessions.id, browserUseRuns.sessionId), eq(browserUseSessions.companyId, browserUseRuns.companyId)))
    .leftJoin(issues, and(eq(issues.id, browserUseSessions.issueId), eq(issues.companyId, browserUseSessions.companyId)))
    .where(or(...browserPredicates));
  return sql`
    select row_to_json(ledger) as ledger, row_to_json(held) as held,
      row_to_json(runs) as runs, row_to_json(browser) as browser
    from (${ledgerQuery}) ledger cross join (${heldQuery}) held
      cross join (${runsQuery}) runs cross join (${browserQuery}) browser`;
}

function getCompiledBillableTemplate(
  db: Db,
  billable: ReadonlyArray<{ policy: SpendPolicy; index: number }>,
): CompiledSqlTemplate<BillableBindCtx> | null {
  if (billable.length > MAX_TEMPLATED_POLICIES_PER_BATCH) return null;
  if (billable.some(({ policy }) => policy.scopeType === "team")) return null;
  const shapeKey = billable
    .map(({ policy, index }) => `${index}:${policy.scopeType}:${policy.windowKind === "lifetime" ? "L" : policy.windowKind === "calendar_month_utc" ? "M" : "R"}`)
    .join("|");
  const existing = billableTemplates.get(shapeKey);
  if (existing) return existing;

  const sentinelResolvers = new Map<unknown, (ctx: BillableBindCtx) => unknown>();
  const nowSentinelIso = sentinelDate(999_999).toISOString();
  sentinelResolvers.set(nowSentinelIso, (ctx) => ctx.nowIso);

  const sentinelItems = billable.map(({ policy, index }, pos) => {
    const companySentinel = sentinelUuid(1, pos);
    const scopeSentinel = sentinelUuid(2, pos);
    const startSentinel = sentinelDate(pos * 2 + 1);
    const endSentinel = sentinelDate(pos * 2 + 2);
    sentinelResolvers.set(companySentinel, (ctx) => ctx.entries[pos]!.policy.companyId);
    sentinelResolvers.set(scopeSentinel, (ctx) => ctx.entries[pos]!.policy.scopeId);
    sentinelResolvers.set(startSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.start.toISOString());
    sentinelResolvers.set(endSentinel.toISOString(), (ctx) => ctx.entries[pos]!.window.end.toISOString());
    return {
      policy: { ...policy, companyId: companySentinel, scopeId: scopeSentinel },
      index,
      window: { start: startSentinel, end: endSentinel },
    };
  });

  const template = compileSqlTemplate<BillableBindCtx>(
    buildBillableDrizzleSql(db, sentinelItems, nowSentinelIso),
    (param) => sentinelResolvers.get(param) ?? null,
  );
  if (billableTemplates.size >= MAX_COMPILED_BUDGET_TEMPLATES) {
    const oldest = billableTemplates.keys().next().value;
    if (oldest !== undefined) billableTemplates.delete(oldest);
  }
  billableTemplates.set(shapeKey, template);
  return template;
}

function buildRunCapDrizzleSql(
  db: Db,
  runCapPolicies: ReadonlyArray<{ policy: SpendPolicy; index: number; window: { start: Date; end: Date } }>,
  excludeRunId: string | null,
): SQL {
  const attemptColumns: Record<string, SQL> = {};
  const attemptPredicates: SQL[] = [];
  for (const { policy, index, window } of runCapPolicies) {
    const { start, end } = window;
    const hasTimeBounds = policy.windowKind !== "lifetime";
    const predicate = and(
      eq(budgetRunAttempts.companyId, policy.companyId),
      ne(budgetRunAttempts.outcome, "blocked"),
      excludeRunId
        ? sql`(${budgetRunAttempts.heartbeatRunId} is null or ${budgetRunAttempts.heartbeatRunId} <> ${excludeRunId}::uuid)`
        : undefined,
      policy.scopeType === "agent" ? eq(budgetRunAttempts.agentId, policy.scopeId) : undefined,
      policy.scopeType === "project" ? eq(budgetRunAttempts.projectId, policy.scopeId) : undefined,
      policy.scopeType === "team"
        ? teamScopeMatchSql(policy.companyId, policy.scopeId, sql`${budgetRunAttempts.agentId}`, sql`${budgetRunAttempts.projectId}`)
        : undefined,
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
  const columns = (values: Record<string, SQL>) => Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.as(key)]));
  const attemptQuery = db.select(columns(attemptColumns)).from(budgetRunAttempts).where(or(...attemptPredicates));
  return sql`select row_to_json(attempts) as attempts from (${attemptQuery}) attempts`;
}

function getCompiledRunCapTemplate(
  db: Db,
  runCapPolicies: ReadonlyArray<{ policy: SpendPolicy; index: number }>,
  hasExcludeRunId: boolean,
): CompiledSqlTemplate<RunCapBindCtx> | null {
  if (runCapPolicies.length > MAX_TEMPLATED_POLICIES_PER_BATCH) return null;
  if (runCapPolicies.some(({ policy }) => policy.scopeType === "team")) return null;
  const shapeKey = `${hasExcludeRunId ? "ex" : "all"}|` + runCapPolicies
    .map(({ policy, index }) => `${index}:${policy.scopeType}:${policy.windowKind === "lifetime" ? "L" : "B"}`)
    .join("|");
  const existing = runCapTemplates.get(shapeKey);
  if (existing) return existing;

  const sentinelResolvers = new Map<unknown, (ctx: RunCapBindCtx) => unknown>();
  const excludeSentinel = hasExcludeRunId ? sentinelUuid(9, 0) : null;
  if (excludeSentinel) {
    sentinelResolvers.set(excludeSentinel, (ctx) => ctx.excludeRunId);
  }
  const sentinelItems = runCapPolicies.map(({ policy, index }, pos) => {
    const companySentinel = sentinelUuid(3, pos);
    const scopeSentinel = sentinelUuid(4, pos);
    const startSentinel = sentinelDate(pos * 2 + 100);
    const endSentinel = sentinelDate(pos * 2 + 101);
    sentinelResolvers.set(companySentinel, (ctx) => ctx.entries[pos]!.policy.companyId);
    sentinelResolvers.set(scopeSentinel, (ctx) => ctx.entries[pos]!.policy.scopeId);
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

  // A single statement preserves hold-to-ledger atomicity even when a caller
  // owns an otherwise READ COMMITTED transaction. Alias dynamic columns before
  // JSON projection so the driver does not collapse repeated aggregate names.
  let ledger: Record<string, string> = {}, held: Record<string, string> = {}, runs: Record<string, string> = {}, browser: Record<string, string> = {};
  if (billable.length) {
    type BillableRow = {
      ledger: Record<string, string>;
      held: Record<string, string>;
      runs: Record<string, string>;
      browser: Record<string, string>;
    };
    const template = unsafeClient ? getCompiledBillableTemplate(db, billable) : null;
    const [row] = template && unsafeClient
      ? await executeUnsafeSql<BillableRow>(unsafeClient, template.sql, template.bind({ entries: billable, nowIso }))
      : await db.execute<BillableRow>(buildBillableDrizzleSql(db, billable, nowIso));
    ({ ledger, held, runs, browser } = row);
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
