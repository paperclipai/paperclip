import { receiptFingerprint } from "./receipt-fingerprint.js";
import { agentAvatarUrl, resolveAgentAppearance, createCostEventSchema, createServiceCostEventSchema, normalizeCents, isUuidLike, type MoneyInput, type CostByUserReport } from "@paperclipai/shared";
import { and, desc, eq, gte, lt, lte, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "@paperclipai/db";
import { activityLog, agents, authUsers, companies, companyMemberships, costEvents, heartbeatRuns, issues, projects, goals, aiSubscriptions } from "@paperclipai/db";
import { notFound, unprocessable, conflict } from "../errors.js";
import type { BudgetServiceHooks } from "./budgets.js";
import { logActivity, type LogActivityInput, type ActivityPublication } from "./activity-log.js";
import { withOperationAccountingTransaction } from "./accounting-transaction.js";
import { queueBudgetEvaluation } from "./budget-evaluation-work.js";
import { visibleIssueCondition } from "./issue-visibility.js";

import { resolveCostDateRange, type CostDateRange } from "./cost-date-range.js";
export type { CostDateRange } from "./cost-date-range.js";

const METERED_BILLING_TYPE = "metered_api";
const SUBSCRIPTION_BILLING_TYPES = ["subscription_included", "subscription_overage"] as const;
const inflightCostReads = new WeakMap<object, Map<string, Promise<unknown>>>();

function coalesceInflightCostRead<T>(db: Db, key: string, load: () => Promise<T>): Promise<T> {
  const bucket = inflightCostReads.get(db) ?? new Map<string, Promise<unknown>>();
  if (!inflightCostReads.has(db)) inflightCostReads.set(db, bucket);
  const existing = bucket.get(key) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = load().finally(() => {
    if (bucket.get(key) === promise) bucket.delete(key);
  });
  bucket.set(key, promise);
  return promise;
}

function costWindowKey(method: string, companyId: string, rawRange: CostDateRange | undefined, resolved: CostDateRange): string {
  const fromToken = resolved.from?.toISOString() ?? "all";
  const toToken = rawRange ? (resolved.to?.toISOString() ?? "open") : "mtd";
  return `${method}:${companyId}:${fromToken}:${toToken}`;
}

// Pre-receipt Codex events stored cache reads inside input; Pi/OpenCode used
// provider-qualified model IDs and already excluded cache reads. Normalize each
// historical row before aggregation so mixed old/new groups share the current
// exclusive-input contract. Preserve the original ledger and monetary amounts.
export const ordinaryInputTokens = sql<number>`case
  when ${costEvents.receiptHash} is null and ${costEvents.provider} = 'openai'
    and ${costEvents.model} not like 'openai/_%'
    then greatest(0, ${costEvents.inputTokens} - ${costEvents.cachedInputTokens})
  else ${costEvents.inputTokens} end`;

function sumAsNumber(column: typeof costEvents.costCents | typeof costEvents.inputTokens | typeof costEvents.cachedInputTokens | typeof costEvents.outputTokens | ReturnType<typeof sql>) {
  return sql<number>`coalesce(sum(${column}), 0)::double precision`;
}

function currentUtcMonthWindow(now = new Date()) {
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth();
  return {
    start: new Date(Date.UTC(year, month, 1, 0, 0, 0, 0)),
    end: new Date(Date.UTC(year, month + 1, 1, 0, 0, 0, 0)),
  };
}

export async function getMonthlySpendTotal(
  db: Db,
  scope: { companyId: string; agentId?: string | null },
) {
  const { start, end } = currentUtcMonthWindow();
  const conditions = [
    eq(costEvents.companyId, scope.companyId),
    gte(costEvents.occurredAt, start),
    lt(costEvents.occurredAt, end),
  ];
  if (scope.agentId) {
    conditions.push(eq(costEvents.agentId, scope.agentId));
  }
  const [row] = await db
    .select({
      total: sumAsNumber(costEvents.costCents),
    })
    .from(costEvents)
    .where(and(...conditions));
  return Number(row?.total ?? 0);
}

export async function createCostEventInTransaction(db: Db, companyId: string, data: Omit<typeof costEvents.$inferInsert, "companyId" | "receiptHash" | "costCents"> & { costCents: MoneyInput }, publications: ActivityPublication[] = [], actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">,
  options: { deferBudgetEvaluation?: boolean } = {}) {
  const parsed = ((data.usageKind === "decision" || data.usageKind === "fast_response" || data.usageKind === "prompt_injection" || data.usageKind === "responsibility_summary") ? createServiceCostEventSchema : createCostEventSchema).safeParse({ ...data, occurredAt: data.occurredAt.toISOString() });
  if (!parsed.success) throw unprocessable("Invalid cost receipt", parsed.error.flatten());
  const values = {
    ...parsed.data,
    issueId: parsed.data.issueId ?? null,
    projectId: parsed.data.projectId ?? null,
    goalId: parsed.data.goalId ?? null,
    heartbeatRunId: parsed.data.heartbeatRunId ?? null,
    billingCode: parsed.data.billingCode ?? null,
    idempotencyKey: parsed.data.idempotencyKey ?? null,
    costCents: normalizeCents(parsed.data.costCents),
    occurredAt: new Date(parsed.data.occurredAt),
  };
  const receiptHash = receiptFingerprint(values);
  // Older receipts hashed the numeric API value. Retain replay compatibility
  // only when the decimal value survives that representation exactly.
  let legacyHash: string | null = null;
  try {
    if (normalizeCents(Number(values.costCents)) === values.costCents) legacyHash = receiptFingerprint({ ...values, costCents: Number(values.costCents) });
  } catch { /* The legacy number may round beyond the decimal storage limit. */ }
  if (values.idempotencyKey) {
    const [existing] = await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.idempotencyKey, values.idempotencyKey),
    ));
    if (existing) {
      if (existing.receiptHash !== receiptHash && existing.receiptHash !== legacyHash) throw conflict("Idempotency key already used for a different cost receipt");
      const [exact] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text` }).from(costEvents).where(eq(costEvents.id, existing.id));
      return { ...existing, costCentsExact: normalizeCents(exact.costCents) };
    }
  }
  const links = [
    [agents, values.agentId, "Agent"], [issues, values.issueId, "Issue"],
    [projects, values.projectId, "Project"], [goals, values.goalId, "Goal"],
    [heartbeatRuns, values.heartbeatRunId, "Heartbeat run"],
  ] as const;
  for (const [table, id, label] of links) {
    if (!id) continue;
    const [row] = await db.select({ companyId: table.companyId }).from(table).where(eq(table.id, id));
    if (!row) throw notFound(`${label} not found`);
    if (row.companyId !== companyId) throw unprocessable(`${label} does not belong to company`);
  }
  let subscriptionId: string | null = null;
  if (values.heartbeatRunId) {
    const [run] = await db.select({ agentId: heartbeatRuns.agentId, context: heartbeatRuns.contextSnapshot }).from(heartbeatRuns).where(eq(heartbeatRuns.id, values.heartbeatRunId));
    if (run.agentId !== values.agentId) throw unprocessable("Heartbeat run does not belong to agent");
    const attribution = run.context?.aiConnection as { subscriptionId?: unknown; provider?: unknown } | undefined;
    if (SUBSCRIPTION_BILLING_TYPES.includes(values.billingType as typeof SUBSCRIPTION_BILLING_TYPES[number]) && attribution?.provider === values.provider && typeof attribution.subscriptionId === "string" && isUuidLike(attribution.subscriptionId)) {
      const [account] = await db.select({ id: aiSubscriptions.id }).from(aiSubscriptions).where(and(eq(aiSubscriptions.id, attribution.subscriptionId), eq(aiSubscriptions.companyId, companyId), eq(aiSubscriptions.provider, values.provider)));
      subscriptionId = account?.id ?? null;
    }
  }
  // Server-derived attribution stays outside the immutable receipt fingerprint;
  // replaying a receipt must not depend on later account metadata changes.
  const [inserted] = await db.insert(costEvents).values({ ...values, subscriptionId, costCents: sql`${values.costCents}::numeric`, reportedCostCents: values.costCents, id: data.id, companyId, receiptHash })
    .onConflictDoNothing().returning();
  if (!inserted) {
    const [winner] = values.idempotencyKey ? await db.select().from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.idempotencyKey, values.idempotencyKey))) : [];
    if (!winner) throw Object.assign(new Error("Concurrent cost receipt requires a fresh snapshot"), { code: "40001" });
    if (winner.receiptHash !== receiptHash && winner.receiptHash !== legacyHash)
      throw conflict("Idempotency key already used for a different cost receipt");
    const [exact] = await db.select({ costCents: sql<string>`${costEvents.costCents}::text` }).from(costEvents).where(eq(costEvents.id, winner.id));
    return { ...winner, costCentsExact: normalizeCents(exact.costCents) };
  }
  const event = inserted;
  if (!options.deferBudgetEvaluation) await queueBudgetEvaluation(db, { companyId, agentId: event.agentId, projectId: event.projectId });
  await logActivity(db, {
    companyId, actorType: actor?.actorType ?? "system", actorId: actor?.actorId ?? "cost_accounting", agentId: actor?.agentId ?? event.agentId,
    ...((event.usageKind === "decision" || event.usageKind === "fast_response" || event.usageKind === "prompt_injection" || event.usageKind === "responsibility_summary") ? { responsibleUserIdOverride: event.responsibleUserId } : {}),
    runId: event.heartbeatRunId, action: "cost.reported", entityType: "cost_event", entityId: event.id,
    details: { costCents: event.costCents, costCentsExact: values.costCents, model: event.model, costStatus: event.costStatus },
  }, publications);
  return { ...event, costCentsExact: values.costCents };
}

export function costService(db: Db, _budgetHooks: BudgetServiceHooks = {}) {
  return {
    createEvent: async (companyId: string, data: Omit<typeof costEvents.$inferInsert, "companyId" | "receiptHash" | "costCents"> & { costCents: MoneyInput }, actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">) => {
      if (data.idempotencyKey?.startsWith("heartbeat:")) throw unprocessable("The heartbeat idempotency namespace is reserved for run receipts");
      const event = await withOperationAccountingTransaction(db, companyId, (tx, publications) => createCostEventInTransaction(tx, companyId, data, publications, actor));
      inflightCostReads.get(db)?.clear();
      return event;
    },

    summary: async (companyId: string, range?: CostDateRange) => {
      const resolvedRange = resolveCostDateRange(range);
      return coalesceInflightCostRead(db, costWindowKey("summary", companyId, range, resolvedRange), async () => {
        const eventFrom = resolvedRange?.from
          ? sql`and ${costEvents.occurredAt} >= ${resolvedRange.from.toISOString()}::timestamptz`
          : sql``;
        const eventTo = resolvedRange?.to
          ? sql`and ${costEvents.occurredAt} <= ${resolvedRange.to.toISOString()}::timestamptz`
          : sql``;
        const runFrom = resolvedRange?.from
          ? sql`and coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) >= ${resolvedRange.from.toISOString()}::timestamptz`
          : sql``;
        const runTo = resolvedRange?.to
          ? sql`and coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) <= ${resolvedRange.to.toISOString()}::timestamptz`
          : sql``;

        const rows = await db.execute<{
          budgetMonthlyCents: number;
          eventCount: number;
          estimatedEventCount: number;
          unknownBillingEventCount: number;
          unpricedEventCount: number;
          total: number;
          totalExact: string;
          pendingRunCount: number;
        }>(sql`
          with company_row as (
            select ${companies.budgetMonthlyCents} as budget_monthly_cents
            from ${companies}
            where ${companies.id} = ${companyId}
          ),
          event_totals as (
            select
              count(*)::int as event_count,
              count(*) filter (where ${costEvents.costStatus} = 'estimated')::int as estimated_event_count,
              count(*) filter (where ${costEvents.billingType} = 'unknown')::int as unknown_billing_event_count,
              count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int as unpriced_event_count,
              coalesce(sum(${costEvents.costCents}), 0) as total_numeric
            from ${costEvents}
            where ${costEvents.companyId} = ${companyId}
              ${eventFrom}
              ${eventTo}
          ),
          pending_runs as (
            select count(*)::int as pending_run_count
            from ${heartbeatRuns}
            where ${heartbeatRuns.companyId} = ${companyId}
              and ${heartbeatRuns.costAccountingPending} = true
              and ${heartbeatRuns.status} in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted')
              ${runFrom}
              ${runTo}
          )
          select
            c.budget_monthly_cents as "budgetMonthlyCents",
            e.event_count as "eventCount",
            e.estimated_event_count as "estimatedEventCount",
            e.unknown_billing_event_count as "unknownBillingEventCount",
            e.unpriced_event_count as "unpricedEventCount",
            e.total_numeric::double precision as "total",
            e.total_numeric::text as "totalExact",
            p.pending_run_count as "pendingRunCount"
          from company_row c
          cross join event_totals e
          cross join pending_runs p
        `);

        const row = Array.from(rows)[0];
        if (!row) throw notFound("Company not found");

        const eventCount = Number(row.eventCount);
        const unpricedEventCount = Number(row.unpricedEventCount);
        const unknownBillingEventCount = Number(row.unknownBillingEventCount);
        const estimatedEventCount = Number(row.estimatedEventCount);
        const pendingRunCount = Number(row.pendingRunCount);
        const budgetCents = Number(row.budgetMonthlyCents);
        const spendCents = Number(row.total);
        const utilization =
          budgetCents > 0
            ? (spendCents / budgetCents) * 100
            : 0;

        return {
          companyId,
          eventCount,
          unpricedEventCount,
          unknownBillingEventCount,
          estimatedEventCount,
          pendingRunCount,
          pricingComplete: unpricedEventCount === 0 && pendingRunCount === 0,
          spendCents,
          spendCentsExact: normalizeCents(row.totalExact),
          budgetCents,
          utilizationPercent: Number(utilization.toFixed(2)),
        };
      });
    },

    issueTreeSummary: async (
      companyId: string,
      issueId: string,
      options: { excludeRoot?: boolean } = {},
    ) => {
      // Callers must resolve and authorize a visible root issue before invoking this.
      // The route does that so zero counts are not mistaken for a missing root.
      const childIssues = alias(issues, "child");

      // The seed of the recursive CTE: when excludeRoot is true, start from
      // the direct children so the root issue itself is not counted.
      const cteSeed = options.excludeRoot
        ? sql`
            SELECT ${issues.id}
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.parentId} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `
        : sql`
            SELECT ${issues.id}
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `;

      const cteSeedText = options.excludeRoot
        ? sql`
            SELECT (${issues.id})::text AS id
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.parentId} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `
        : sql`
            SELECT (${issues.id})::text AS id
            FROM ${issues}
            WHERE ${issues.companyId} = ${companyId}
              AND ${issues.id} = ${issueId}
              AND ${issues.hiddenAt} IS NULL
              AND ${issues.harnessKind} IS NULL
          `;

      const issueTreeCondition = sql<boolean>`
        ${issues.id} IN (
          WITH RECURSIVE issue_tree(id) AS (
            ${cteSeed}
            UNION ALL
            SELECT ${childIssues.id}
            FROM ${issues} ${childIssues}
            JOIN issue_tree ON ${childIssues.parentId} = issue_tree.id
            WHERE ${childIssues.companyId} = ${companyId}
              AND ${childIssues.hiddenAt} IS NULL
              AND ${childIssues.harnessKind} IS NULL
          )
          SELECT id FROM issue_tree
        )
      `;

      const runSummarySql = sql`
        WITH RECURSIVE issue_tree(id) AS (
          ${cteSeedText}
          UNION ALL
          SELECT (${childIssues.id})::text
          FROM ${issues} ${childIssues}
          JOIN issue_tree ON (${childIssues.parentId})::text = issue_tree.id
          WHERE ${childIssues.companyId} = ${companyId}
            AND ${childIssues.hiddenAt} IS NULL
            AND ${childIssues.harnessKind} IS NULL
        )
        SELECT
          count(distinct ${heartbeatRuns.id})::int AS "runCount",
          coalesce(sum(extract(epoch from (coalesce(${heartbeatRuns.finishedAt}, now()) - ${heartbeatRuns.startedAt})) * 1000), 0)::double precision AS "runtimeMs"
        FROM ${heartbeatRuns}
        WHERE ${heartbeatRuns.companyId} = ${companyId}
          AND ${heartbeatRuns.startedAt} IS NOT NULL
          AND (
            ${heartbeatRuns.contextSnapshot} ->> 'issueId' IN (SELECT id FROM issue_tree)
            OR EXISTS (
              SELECT 1
              FROM ${activityLog}
              JOIN issue_tree ON ${activityLog.entityId} = issue_tree.id
              WHERE ${activityLog.companyId} = ${companyId}
                AND ${activityLog.entityType} = 'issue'
                AND ${activityLog.runId} = ${heartbeatRuns.id}
            )
          )
      `;

      // Run cost-event aggregation and run-duration aggregation in parallel.
      // They're separate queries because cost_events fan out per-event and
      // joining heartbeat_runs through them would double-count run durations.
      const [costRowResult, runRowResult] = await Promise.all([
        db
          .select({
            issueCount: sql<number>`count(distinct ${issues.id})::int`,
            costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
            inputTokens: sumAsNumber(ordinaryInputTokens),
            cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
            outputTokens: sumAsNumber(costEvents.outputTokens),
          })
          .from(issues)
          .leftJoin(
            costEvents,
            and(
              eq(costEvents.companyId, companyId),
              eq(costEvents.issueId, issues.id),
            ),
          )
          .where(
            and(
              eq(issues.companyId, companyId),
              visibleIssueCondition(),
              issueTreeCondition,
            ),
          ),
        db.execute(runSummarySql),
      ]);

      const costRow = costRowResult[0];
      const runRow = Array.isArray(runRowResult)
        ? (runRowResult[0] as { runCount?: number | string | null; runtimeMs?: number | string | null } | undefined)
        : undefined;

      return {
        issueId,
        issueCount: Number(costRow?.issueCount ?? 0),
        includeDescendants: true,
        costCents: Number(costRow?.costCents ?? 0),
        costCentsExact: normalizeCents(costRow?.costCentsExact ?? 0),
        inputTokens: Number(costRow?.inputTokens ?? 0),
        cachedInputTokens: Number(costRow?.cachedInputTokens ?? 0),
        outputTokens: Number(costRow?.outputTokens ?? 0),
        runCount: Number(runRow?.runCount ?? 0),
        runtimeMs: Number(runRow?.runtimeMs ?? 0),
      };
    },

    byUser: async (companyId: string, range?: CostDateRange): Promise<CostByUserReport> => {
      const bounds = resolveCostDateRange(range);
      return coalesceInflightCostRead(db, costWindowKey("byUser", companyId, range, bounds), async () => {
      const eventFrom = bounds.from
        ? sql`and ${costEvents.occurredAt} >= ${bounds.from.toISOString()}::timestamptz`
        : sql``;
      const eventTo = bounds.to
        ? sql`and ${costEvents.occurredAt} <= ${bounds.to.toISOString()}::timestamptz`
        : sql``;

      const snapshotRows = await db.execute<{
        company_exists: boolean;
        members: Array<{
          userId: string;
          status: string;
          userName: string | null;
          userImage: string | null;
        }>;
        totals: Array<{
          userId: string | null;
          eventCount: number;
          estimatedEventCount: number;
          unpricedEventCount: number;
          costCents: number;
          costCentsExact: string;
          inputTokens: number;
          cachedInputTokens: number;
          outputTokens: number;
          runCount: number;
        }>;
      }>(sql`
        WITH member_rows AS (
          SELECT
            cm.principal_id AS "userId",
            cm.status AS "status",
            au.name AS "userName",
            au.image AS "userImage"
          FROM ${companyMemberships} AS cm
          LEFT JOIN ${authUsers} AS au ON au.id = cm.principal_id
          WHERE cm.company_id = ${companyId}
            AND cm.principal_type = 'user'
            AND cm.principal_id <> 'local-board'
        ),
        event_groups AS MATERIALIZED (
          SELECT
            ${costEvents.heartbeatRunId} AS heartbeat_run_id,
            ${costEvents.agentId} AS agent_id,
            (${costEvents.usageKind} IN ('decision', 'fast_response', 'prompt_injection')) AS use_event_user,
            CASE
              WHEN ${costEvents.usageKind} IN ('decision', 'fast_response', 'prompt_injection')
              THEN ${costEvents.responsibleUserId}
            END AS event_user_id,
            count(*)::int AS event_count,
            count(*) FILTER (WHERE ${costEvents.costStatus} = 'estimated')::int AS estimated_event_count,
            count(*) FILTER (
              WHERE ${costEvents.costStatus} = 'unpriced'
                AND ${costEvents.billingType} <> 'subscription_included'
            )::int AS unpriced_event_count,
            coalesce(sum(${costEvents.costCents}), 0) AS cost_cents_numeric,
            coalesce(sum(${ordinaryInputTokens}), 0) AS input_tokens_numeric,
            coalesce(sum(${costEvents.cachedInputTokens}), 0) AS cached_input_tokens_numeric,
            coalesce(sum(${costEvents.outputTokens}), 0) AS output_tokens_numeric
          FROM ${costEvents}
          WHERE ${costEvents.companyId} = ${companyId}
            ${eventFrom}
            ${eventTo}
          GROUP BY
            ${costEvents.heartbeatRunId},
            ${costEvents.agentId},
            (${costEvents.usageKind} IN ('decision', 'fast_response', 'prompt_injection')),
            CASE
              WHEN ${costEvents.usageKind} IN ('decision', 'fast_response', 'prompt_injection')
              THEN ${costEvents.responsibleUserId}
            END
        ),
        user_totals AS (
          SELECT
            mr."userId" AS "userId",
            sum(eg.event_count)::int AS "eventCount",
            sum(eg.estimated_event_count)::int AS "estimatedEventCount",
            sum(eg.unpriced_event_count)::int AS "unpricedEventCount",
            coalesce(sum(eg.cost_cents_numeric), 0)::double precision AS "costCents",
            coalesce(sum(eg.cost_cents_numeric), 0)::text AS "costCentsExact",
            coalesce(sum(eg.input_tokens_numeric), 0)::double precision AS "inputTokens",
            coalesce(sum(eg.cached_input_tokens_numeric), 0)::double precision AS "cachedInputTokens",
            coalesce(sum(eg.output_tokens_numeric), 0)::double precision AS "outputTokens",
            count(distinct hr.id)::int AS "runCount",
            sum(eg.cost_cents_numeric) AS sort_cost
          FROM event_groups AS eg
          LEFT JOIN LATERAL (
            SELECT h.id, h.responsible_user_id
            FROM ${heartbeatRuns} AS h
            WHERE eg.heartbeat_run_id IS NOT NULL
              AND h.id = eg.heartbeat_run_id
              AND h.company_id = ${companyId}
              AND h.agent_id = eg.agent_id
            LIMIT 1
          ) AS hr ON true
          -- Never resolve names through a foreign-company run or membership. Retain
          -- former members' historical spend; missing attribution remains in the total.
          -- The synthetic Board principal is not a person. Any historical charges
          -- attached to it remain in Unattributed so the report still reconciles.
          LEFT JOIN member_rows AS mr
            ON mr."userId" = CASE
              WHEN eg.use_event_user THEN eg.event_user_id
              ELSE hr.responsible_user_id
            END
          GROUP BY mr."userId"
        )
        SELECT
          EXISTS (SELECT 1 FROM ${companies} WHERE ${companies.id} = ${companyId}) AS company_exists,
          coalesce((SELECT json_agg(row_to_json(mr)) FROM member_rows AS mr), '[]'::json) AS members,
          coalesce((
            SELECT json_agg(
              json_build_object(
                'userId', ut."userId",
                'eventCount', ut."eventCount",
                'estimatedEventCount', ut."estimatedEventCount",
                'unpricedEventCount', ut."unpricedEventCount",
                'costCents', ut."costCents",
                'costCentsExact', ut."costCentsExact",
                'inputTokens', ut."inputTokens",
                'cachedInputTokens', ut."cachedInputTokens",
                'outputTokens', ut."outputTokens",
                'runCount', ut."runCount"
              )
              ORDER BY ut.sort_cost DESC, ut."userId" ASC
            )
            FROM user_totals AS ut
          ), '[]'::json) AS totals
      `);

      const snapshot = Array.from(snapshotRows)[0];
      if (!snapshot?.company_exists) throw notFound("Company not found");

      const members = snapshot.members ?? [];
      const activeMembers = members.filter(member => member.status === "active");
      const activeUserCount = activeMembers.length;
      const totals = snapshot.totals ?? [];
      const directory = new Map(members.map(member => [member.userId, member]));
      const rows: CostByUserReport["rows"] = totals.map(row => ({
        userId: row.userId ?? null,
        userName: row.userId ? directory.get(row.userId)?.userName ?? "Former user" : null,
        userImage: row.userId ? directory.get(row.userId)?.userImage ?? null : null,
        eventCount: Number(row.eventCount),
        estimatedEventCount: Number(row.estimatedEventCount),
        unpricedEventCount: Number(row.unpricedEventCount),
        costCents: Number(row.costCents),
        costCentsExact: normalizeCents(row.costCentsExact),
        inputTokens: Number(row.inputTokens),
        cachedInputTokens: Number(row.cachedInputTokens),
        outputTokens: Number(row.outputTokens),
        runCount: Number(row.runCount),
      }));
      const represented = new Set(rows.map(row => row.userId));
      for (const member of activeMembers.sort((a, b) => (a.userName ?? a.userId).localeCompare(b.userName ?? b.userId))) {
        if (represented.has(member.userId)) continue;
        rows.push({
          userId: member.userId, userName: member.userName ?? "Unknown user", userImage: member.userImage,
          eventCount: 0, estimatedEventCount: 0, unpricedEventCount: 0,
          costCents: 0, costCentsExact: "0.0000000",
          inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, runCount: 0,
        });
      }
      return { activeUserCount, rows };
      });
    },

    byAgent: async (companyId: string, rawRange?: CostDateRange) => {
      const range = resolveCostDateRange(rawRange);
      return coalesceInflightCostRead(db, costWindowKey("byAgent", companyId, rawRange, range), async () => {
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const byRun = db
        .select({
          agentId: costEvents.agentId,
          heartbeatRunId: costEvents.heartbeatRunId,
          eventCount: sql<number>`count(*)`.as("event_count"),
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')`.as("estimated_event_count"),
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')`.as("unpriced_event_count"),
          costCentsNumeric: sql<string>`sum(${costEvents.costCents})`.as("cost_cents_numeric"),
          inputTokens: sql<number>`sum(${ordinaryInputTokens})`.as("input_tokens"),
          cachedInputTokens: sql<number>`sum(${costEvents.cachedInputTokens})`.as("cached_input_tokens"),
          outputTokens: sql<number>`sum(${costEvents.outputTokens})`.as("output_tokens"),
          hasApiRun: sql<boolean>`bool_or(${costEvents.billingType} = 'metered_api')`.as("has_api_run"),
          hasSubscriptionRun: sql<boolean>`bool_or(${costEvents.billingType} in ('subscription_included', 'subscription_overage'))`.as("has_subscription_run"),
          subscriptionCachedInputTokens: sql<number>`sum(${costEvents.cachedInputTokens}) filter (where ${costEvents.billingType} in ('subscription_included', 'subscription_overage'))`.as("subscription_cached_input_tokens"),
          subscriptionInputTokens: sql<number>`sum(${ordinaryInputTokens}) filter (where ${costEvents.billingType} in ('subscription_included', 'subscription_overage'))`.as("subscription_input_tokens"),
          subscriptionOutputTokens: sql<number>`sum(${costEvents.outputTokens}) filter (where ${costEvents.billingType} in ('subscription_included', 'subscription_overage'))`.as("subscription_output_tokens"),
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.agentId, costEvents.heartbeatRunId)
        .as("by_run");

      const agg = db
        .select({
          agentId: byRun.agentId,
          eventCount: sql<number>`sum(${byRun.eventCount})::int`.as("event_count"),
          estimatedEventCount: sql<number>`sum(${byRun.estimatedEventCount})::int`.as("estimated_event_count"),
          unpricedEventCount: sql<number>`sum(${byRun.unpricedEventCount})::int`.as("unpriced_event_count"),
          costCentsNumeric: sql<string>`coalesce(sum(${byRun.costCentsNumeric}), 0)`.as("cost_cents_numeric"),
          inputTokens: sql<number>`coalesce(sum(${byRun.inputTokens}), 0)::double precision`.as("input_tokens"),
          cachedInputTokens: sql<number>`coalesce(sum(${byRun.cachedInputTokens}), 0)::double precision`.as("cached_input_tokens"),
          outputTokens: sql<number>`coalesce(sum(${byRun.outputTokens}), 0)::double precision`.as("output_tokens"),
          apiRunCount: sql<number>`count(*) filter (where ${byRun.heartbeatRunId} is not null and ${byRun.hasApiRun})::int`.as("api_run_count"),
          subscriptionRunCount: sql<number>`count(*) filter (where ${byRun.heartbeatRunId} is not null and ${byRun.hasSubscriptionRun})::int`.as("subscription_run_count"),
          subscriptionCachedInputTokens: sql<number>`coalesce(sum(${byRun.subscriptionCachedInputTokens}), 0)::double precision`.as("subscription_cached_input_tokens"),
          subscriptionInputTokens: sql<number>`coalesce(sum(${byRun.subscriptionInputTokens}), 0)::double precision`.as("subscription_input_tokens"),
          subscriptionOutputTokens: sql<number>`coalesce(sum(${byRun.subscriptionOutputTokens}), 0)::double precision`.as("subscription_output_tokens"),
        })
        .from(byRun)
        .groupBy(byRun.agentId)
        .as("agg");

      const costCentsExpr = sql<number>`${agg.costCentsNumeric}::double precision`;

      const rows = await db
        .select({
          agentId: agg.agentId,
          agentName: agents.name,
          agentAppearance: agents.appearance,
          agentStatus: agents.status,
          eventCount: agg.eventCount,
          estimatedEventCount: agg.estimatedEventCount,
          unpricedEventCount: agg.unpricedEventCount,
          costCents: costCentsExpr,
          costCentsExact: sql<string>`${agg.costCentsNumeric}::text`,
          inputTokens: agg.inputTokens,
          cachedInputTokens: agg.cachedInputTokens,
          outputTokens: agg.outputTokens,
          apiRunCount: agg.apiRunCount,
          subscriptionRunCount: agg.subscriptionRunCount,
          subscriptionCachedInputTokens: agg.subscriptionCachedInputTokens,
          subscriptionInputTokens: agg.subscriptionInputTokens,
          subscriptionOutputTokens: agg.subscriptionOutputTokens,
        })
        .from(agg)
        .leftJoin(agents, eq(agg.agentId, agents.id))
        .orderBy(desc(costCentsExpr));

      return rows.map(row => {
        const appearance = row.agentId ? resolveAgentAppearance(row.agentAppearance, row.agentId) : null;
        return { ...row, agentAppearance: appearance, avatarUrl: appearance ? agentAvatarUrl(appearance, 512) : undefined };
      });
      });
    },

    byProvider: async (companyId: string, rawRange?: CostDateRange) => {
      const range = resolveCostDateRange(rawRange);
      return coalesceInflightCostRead(db, costWindowKey("byProvider", companyId, rawRange, range), async () => {
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      return db
        .select({
          provider: costEvents.provider,
          biller: costEvents.biller,
          billingType: costEvents.billingType,
          model: costEvents.model,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.provider, costEvents.biller, costEvents.billingType, costEvents.model)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
      });
    },

    byBiller: async (companyId: string, rawRange?: CostDateRange) => {
      const range = resolveCostDateRange(rawRange);
      return coalesceInflightCostRead(db, costWindowKey("byBiller", companyId, rawRange, range), async () => {
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      return db
        .select({
          biller: costEvents.biller,
          costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
          eventCount: sql<number>`count(*)::int`,
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
          inputTokens: sumAsNumber(ordinaryInputTokens),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
          outputTokens: sumAsNumber(costEvents.outputTokens),
          apiRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} = ${METERED_BILLING_TYPE} then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionRunCount:
            sql<number>`count(distinct case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.heartbeatRunId} end)::int`,
          subscriptionCachedInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.cachedInputTokens} else 0 end), 0)::double precision`,
          subscriptionInputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${ordinaryInputTokens} else 0 end), 0)::double precision`,
          subscriptionOutputTokens:
            sql<number>`coalesce(sum(case when ${costEvents.billingType} in (${sql.join(SUBSCRIPTION_BILLING_TYPES.map((value) => sql`${value}`), sql`, `)}) then ${costEvents.outputTokens} else 0 end), 0)::double precision`,
          providerCount: sql<number>`count(distinct ${costEvents.provider})::int`,
          modelCount: sql<number>`count(distinct ${costEvents.model})::int`,
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(costEvents.biller)
        .orderBy(desc(sumAsNumber(costEvents.costCents)));
      });
    },

    /**
     * aggregates cost_events by provider for each of three rolling windows:
     * last 5 hours, last 24 hours, last 7 days.
     * purely internal consumption data, no external rate-limit sources.
     */
    windowSpend: async (companyId: string) => coalesceInflightCostRead(db, `windowSpend:${companyId}`, async () => {
      const windows = [
        { label: "5h", hours: 5 },
        { label: "24h", hours: 24 },
        { label: "7d", hours: 168 },
      ] as const;

      const now = new Date();
      const results = await Promise.all(
        windows.map(async ({ label, hours }) => {
          const since = new Date(now.getTime() - hours * 60 * 60 * 1000);
          const rows = await db
            .select({
              provider: costEvents.provider,
              biller: sql<string>`case when count(distinct ${costEvents.biller}) = 1 then min(${costEvents.biller}) else 'mixed' end`,
              costCents: sumAsNumber(costEvents.costCents),
          costCentsExact: sql<string>`coalesce(sum(${costEvents.costCents}), 0)::text`,
              inputTokens: sumAsNumber(ordinaryInputTokens),
              cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens),
              outputTokens: sumAsNumber(costEvents.outputTokens),
            })
            .from(costEvents)
            .where(
              and(
                eq(costEvents.companyId, companyId),
                gte(costEvents.occurredAt, since),
                lte(costEvents.occurredAt, now),
              ),
            )
            .groupBy(costEvents.provider)
            .orderBy(desc(sumAsNumber(costEvents.costCents)));

          return rows.map((row) => ({
            provider: row.provider,
            biller: row.biller,
            window: label as string,
            windowHours: hours,
            costCents: row.costCents,
            costCentsExact: normalizeCents(row.costCentsExact),
            inputTokens: row.inputTokens,
            cachedInputTokens: row.cachedInputTokens,
            outputTokens: row.outputTokens,
          }));
        }),
      );

      return results.flat();
    }),

    byAgentModel: async (companyId: string, rawRange?: CostDateRange) => {
      const range = resolveCostDateRange(rawRange);
      return coalesceInflightCostRead(db, costWindowKey("byAgentModel", companyId, rawRange, range), async () => {
      const conditions: ReturnType<typeof eq>[] = [eq(costEvents.companyId, companyId)];
      if (range?.from) conditions.push(gte(costEvents.occurredAt, range.from));
      if (range?.to) conditions.push(lte(costEvents.occurredAt, range.to));

      const agg = db
        .select({
          agentId: costEvents.agentId,
          provider: costEvents.provider,
          biller: costEvents.biller,
          billingType: costEvents.billingType,
          model: costEvents.model,
          eventCount: sql<number>`count(*)::int`.as("event_count"),
          estimatedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`.as("estimated_event_count"),
          unpricedEventCount: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`.as("unpriced_event_count"),
          costCentsNumeric: sql<string>`coalesce(sum(${costEvents.costCents}), 0)`.as("cost_cents_numeric"),
          inputTokens: sumAsNumber(ordinaryInputTokens).as("input_tokens"),
          cachedInputTokens: sumAsNumber(costEvents.cachedInputTokens).as("cached_input_tokens"),
          outputTokens: sumAsNumber(costEvents.outputTokens).as("output_tokens"),
        })
        .from(costEvents)
        .where(and(...conditions))
        .groupBy(
          costEvents.agentId,
          costEvents.provider,
          costEvents.biller,
          costEvents.billingType,
          costEvents.model,
        )
        .as("agg");

      const rows = await db
        .select({
          agentId: agg.agentId,
          agentName: agents.name,
          agentAppearance: agents.appearance,
          provider: agg.provider,
          biller: agg.biller,
          billingType: agg.billingType,
          model: agg.model,
          eventCount: agg.eventCount,
          estimatedEventCount: agg.estimatedEventCount,
          unpricedEventCount: agg.unpricedEventCount,
          costCents: sql<number>`${agg.costCentsNumeric}::double precision`,
          costCentsExact: sql<string>`${agg.costCentsNumeric}::text`,
          inputTokens: agg.inputTokens,
          cachedInputTokens: agg.cachedInputTokens,
          outputTokens: agg.outputTokens,
        })
        .from(agg)
        .leftJoin(agents, eq(agg.agentId, agents.id))
        .orderBy(agg.provider, agg.biller, agg.billingType, agg.model);

      return rows.map(row => {
        const appearance = row.agentId ? resolveAgentAppearance(row.agentAppearance, row.agentId) : null;
        return { ...row, agentAppearance: appearance, avatarUrl: appearance ? agentAvatarUrl(appearance, 512) : undefined };
      });
      });
    },

    byProject: async (companyId: string, range?: CostDateRange) => {
      const resolvedRange = resolveCostDateRange(range);
      return coalesceInflightCostRead(db, costWindowKey("byProject", companyId, range, resolvedRange), async () => {
      const eventFrom = resolvedRange?.from
        ? sql`and ${costEvents.occurredAt} >= ${resolvedRange.from.toISOString()}::timestamptz`
        : sql``;
      const eventTo = resolvedRange?.to
        ? sql`and ${costEvents.occurredAt} <= ${resolvedRange.to.toISOString()}::timestamptz`
        : sql``;

      const rows = await db.execute<{
        projectId: string | null;
        projectName: string | null;
        eventCount: number;
        estimatedEventCount: number;
        unpricedEventCount: number;
        costCents: number;
        costCentsExact: string;
        inputTokens: number;
        cachedInputTokens: number;
        outputTokens: number;
      }>(sql`
        WITH window_events AS MATERIALIZED (
          SELECT
            ${costEvents.projectId} AS project_id,
            CASE
              WHEN ${costEvents.projectId} IS NULL AND ${costEvents.receiptHash} IS NULL
              THEN ${costEvents.heartbeatRunId}
            END AS legacy_run_id,
            count(*)::int AS event_count,
            count(*) FILTER (WHERE ${costEvents.costStatus} = 'estimated')::int AS estimated_event_count,
            count(*) FILTER (
              WHERE ${costEvents.costStatus} = 'unpriced'
                AND ${costEvents.billingType} <> 'subscription_included'
            )::int AS unpriced_event_count,
            coalesce(sum(${costEvents.costCents}), 0) AS cost_cents_numeric,
            coalesce(sum(${ordinaryInputTokens}), 0) AS input_tokens_numeric,
            coalesce(sum(${costEvents.cachedInputTokens}), 0) AS cached_input_tokens_numeric,
            coalesce(sum(${costEvents.outputTokens}), 0) AS output_tokens_numeric
          FROM ${costEvents}
          WHERE ${costEvents.companyId} = ${companyId}
            ${eventFrom}
            ${eventTo}
          GROUP BY
            ${costEvents.projectId},
            CASE
              WHEN ${costEvents.projectId} IS NULL AND ${costEvents.receiptHash} IS NULL
              THEN ${costEvents.heartbeatRunId}
            END
        ),
        legacy_run_ids AS MATERIALIZED (
          SELECT DISTINCT we.legacy_run_id
          FROM window_events AS we
          WHERE we.project_id IS NULL
            AND we.legacy_run_id IS NOT NULL
        ),
        run_project_links AS (
          SELECT
            lr.legacy_run_id AS run_id,
            linked.linked_project_id
          FROM legacy_run_ids AS lr
          CROSS JOIN LATERAL (
            SELECT min(i.project_id::text)::uuid AS linked_project_id
            FROM ${activityLog} AS al
            INNER JOIN LATERAL (
              SELECT iss.project_id
              FROM ${issues} AS iss
              WHERE iss.id = CASE
                  WHEN al.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  THEN al.entity_id::uuid
                END
                AND iss.company_id = ${companyId}
                AND iss.project_id IS NOT NULL
              LIMIT 1
            ) AS i ON true
            WHERE al.company_id = ${companyId}
              AND al.entity_type = 'issue'
              AND al.run_id = lr.legacy_run_id
            HAVING count(distinct i.project_id) = 1
          ) AS linked
        ),
        project_rollup AS (
          SELECT
            coalesce(we.project_id, rpl.linked_project_id) AS effective_project_id,
            sum(we.event_count)::int AS event_count,
            sum(we.estimated_event_count)::int AS estimated_event_count,
            sum(we.unpriced_event_count)::int AS unpriced_event_count,
            sum(we.cost_cents_numeric) AS cost_cents_numeric,
            sum(we.input_tokens_numeric) AS input_tokens_numeric,
            sum(we.cached_input_tokens_numeric) AS cached_input_tokens_numeric,
            sum(we.output_tokens_numeric) AS output_tokens_numeric
          FROM window_events AS we
          LEFT JOIN run_project_links AS rpl
            ON we.project_id IS NULL
            AND we.legacy_run_id = rpl.run_id
          GROUP BY coalesce(we.project_id, rpl.linked_project_id)
        )
        SELECT
          p.id AS "projectId",
          p.name AS "projectName",
          sum(pr.event_count)::int AS "eventCount",
          sum(pr.estimated_event_count)::int AS "estimatedEventCount",
          sum(pr.unpriced_event_count)::int AS "unpricedEventCount",
          coalesce(sum(pr.cost_cents_numeric), 0)::double precision AS "costCents",
          coalesce(sum(pr.cost_cents_numeric), 0::numeric(24, 7))::text AS "costCentsExact",
          coalesce(sum(pr.input_tokens_numeric), 0)::double precision AS "inputTokens",
          coalesce(sum(pr.cached_input_tokens_numeric), 0)::double precision AS "cachedInputTokens",
          coalesce(sum(pr.output_tokens_numeric), 0)::double precision AS "outputTokens"
        FROM project_rollup AS pr
        LEFT JOIN ${projects} AS p
          ON p.company_id = ${companyId}
          AND p.id = pr.effective_project_id
        GROUP BY p.id, p.name
        ORDER BY coalesce(sum(pr.cost_cents_numeric), 0)::double precision DESC
      `);

      return Array.from(rows).map((row) => ({
        projectId: row.projectId ?? null,
        projectName: row.projectName ?? null,
        eventCount: Number(row.eventCount),
        estimatedEventCount: Number(row.estimatedEventCount),
        unpricedEventCount: Number(row.unpricedEventCount),
        costCents: Number(row.costCents),
        costCentsExact: row.costCentsExact,
        inputTokens: Number(row.inputTokens),
        cachedInputTokens: Number(row.cachedInputTokens),
        outputTokens: Number(row.outputTokens),
      }));
      });
    },
  };
}
