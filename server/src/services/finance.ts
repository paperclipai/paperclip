import { and, desc, eq, getTableColumns, gte, lte, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, costEvents, financeEvents, goals, heartbeatRuns, issues, projects } from "@paperclipai/db";
import { notFound, unprocessable, conflict } from "../errors.js";

import { resolveCostDateRange, type CostDateRange as FinanceDateRange } from "./cost-date-range.js";
import { createFinanceEventSchema, normalizeCents, subtractCents, type MoneyInput } from "@paperclipai/shared";
import { receiptFingerprint } from "./receipt-fingerprint.js";
import { withAccountingTransaction } from "./accounting-transaction.js";
import { logActivity, type LogActivityInput, type ActivityPublication } from "./activity-log.js";
export type { CostDateRange as FinanceDateRange } from "./cost-date-range.js";

async function assertBelongsToCompany(
  db: Db,
  table: any,
  id: string,
  companyId: string,
  label: string,
) {
  const row = await db
    .select()
    .from(table)
    .where(eq(table.id, id))
    .then((rows) => rows[0] ?? null);

  if (!row) throw notFound(`${label} not found`);
  if ((row as unknown as { companyId: string }).companyId !== companyId) {
    throw unprocessable(`${label} does not belong to company`);
  }
}

function rangeConditions(companyId: string, range?: FinanceDateRange) {
  range = resolveCostDateRange(range);
  const conditions: ReturnType<typeof eq>[] = [eq(financeEvents.companyId, companyId)];
  if (range?.from) conditions.push(gte(financeEvents.occurredAt, range.from));
  if (range?.to) conditions.push(lte(financeEvents.occurredAt, range.to));
  return conditions;
}

export async function createFinanceEventInTransaction(tx: Db, publications: ActivityPublication[], companyId: string, data: Omit<typeof financeEvents.$inferInsert, "companyId" | "receiptHash" | "amountCents"> & { amountCents: MoneyInput }, actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">) {
      const db = tx;
      const parsed = createFinanceEventSchema.safeParse({ ...data, occurredAt: data.occurredAt.toISOString() });
      if (!parsed.success) throw unprocessable("Invalid finance receipt", parsed.error.flatten());
      const values = { ...parsed.data, amountCents: normalizeCents(parsed.data.amountCents), occurredAt: new Date(parsed.data.occurredAt) };
      const receiptHash = receiptFingerprint(values);
      let legacyHash: string | null = null;
      try { if (normalizeCents(Number(values.amountCents)) === values.amountCents) legacyHash = receiptFingerprint({ ...values, amountCents: Number(values.amountCents) }); } catch { /* Decimal exceeds the legacy number range. */ }
      if (values.idempotencyKey) {
        const [existing] = await db.select().from(financeEvents).where(and(eq(financeEvents.companyId, companyId), eq(financeEvents.idempotencyKey, values.idempotencyKey)));
        if (existing) {
          if (existing.receiptHash !== receiptHash && existing.receiptHash !== legacyHash) throw conflict("Idempotency key already used for a different finance receipt");
          const [exact] = await db.select({ amount: sql<string>`${financeEvents.amountCents}::text` }).from(financeEvents).where(eq(financeEvents.id, existing.id));
          return { ...existing, amountCentsExact: normalizeCents(exact.amount) };
        }
      }
      if (data.agentId) await assertBelongsToCompany(db, agents, data.agentId, companyId, "Agent");
      if (data.issueId) await assertBelongsToCompany(db, issues, data.issueId, companyId, "Issue");
      if (data.projectId) await assertBelongsToCompany(db, projects, data.projectId, companyId, "Project");
      if (data.goalId) await assertBelongsToCompany(db, goals, data.goalId, companyId, "Goal");
      if (data.heartbeatRunId) await assertBelongsToCompany(db, heartbeatRuns, data.heartbeatRunId, companyId, "Heartbeat run");
      if (data.costEventId) await assertBelongsToCompany(db, costEvents, data.costEventId, companyId, "Cost event");

      const event = await db
        .insert(financeEvents)
        .values({
          ...values, amountCents: sql`${values.amountCents}::numeric`, companyId, receiptHash, id: data.id,
        })
        .returning()
        .then((rows) => rows[0]);

      await logActivity(db, {
        companyId, actorType: actor?.actorType ?? "system", actorId: actor?.actorId ?? "finance_accounting", agentId: actor?.agentId,
        action: "finance_event.reported", entityType: "finance_event", entityId: event.id,
        details: { amountCents: event.amountCents, amountCentsExact: values.amountCents, currency: event.currency, biller: event.biller, eventKind: event.eventKind, direction: event.direction },
      }, publications);
      bumpAccountingWriteGeneration(companyId);
      return { ...event, amountCentsExact: values.amountCents };
}

const inflightAccountingReads = new WeakMap<object, Map<string, Promise<unknown>>>();
const accountingWriteGenerations = new Map<string, number>();

export function bumpAccountingWriteGeneration(companyId: string): void {
  const next = (accountingWriteGenerations.get(companyId) ?? 0) + 1;
  if (accountingWriteGenerations.size >= 4096 && !accountingWriteGenerations.has(companyId)) {
    const oldestKey = accountingWriteGenerations.keys().next().value;
    if (oldestKey !== undefined) accountingWriteGenerations.delete(oldestKey);
  }
  accountingWriteGenerations.set(companyId, next);
}

export function coalesceInflightAccountingRead<T>(
  db: Db,
  companyId: string,
  key: string,
  load: () => Promise<T>,
): Promise<T> {
  let bucket = inflightAccountingReads.get(db);
  if (!bucket) {
    bucket = new Map<string, Promise<unknown>>();
    inflightAccountingReads.set(db, bucket);
  }
  const generation = accountingWriteGenerations.get(companyId) ?? 0;
  const scopedKey = `${companyId}:g${generation}:${key}`;
  const existing = bucket.get(scopedKey) as Promise<T> | undefined;
  if (existing) return existing;
  const promise = load().finally(() => {
    if (bucket.get(scopedKey) === promise) bucket.delete(scopedKey);
  });
  bucket.set(scopedKey, promise);
  return promise;
}

export function accountingWindowKey(
  method: string,
  rawRange: FinanceDateRange | undefined,
  resolved: FinanceDateRange,
): string {
  const fromToken = resolved.from?.toISOString() ?? "all";
  const toToken = rawRange ? (resolved.to?.toISOString() ?? "open") : "mtd";
  return `${method}:${fromToken}:${toToken}`;
}

export function financeService(db: Db) {
  const debitExpr = sql<string>`coalesce(sum(case when ${financeEvents.direction} = 'debit' and ${financeEvents.metadataJson}->>'source' is distinct from 'provider_cost_report' then ${financeEvents.amountCents} else 0 end), 0)`;
  const creditExpr = sql<string>`coalesce(sum(case when ${financeEvents.direction} = 'credit' and ${financeEvents.metadataJson}->>'source' is distinct from 'provider_cost_report' then ${financeEvents.amountCents} else 0 end), 0)`;
  const estimatedDebitExpr = sql<string>`coalesce(sum(case when ${financeEvents.direction} = 'debit' and ${financeEvents.estimated} = true and ${financeEvents.metadataJson}->>'source' is distinct from 'provider_cost_report' then ${financeEvents.amountCents} else 0 end), 0)`;

  type FinanceBillerRow = {
    currency: string;
    biller: string;
    debitCents: number;
    debitCentsExact: string;
    creditCents: number;
    creditCentsExact: string;
    estimatedDebitCents: number;
    estimatedDebitCentsExact: string;
    eventCount: number;
    kindCount: number;
    netCents: number;
    netCentsExact: string;
  };

  type FinanceKindRow = {
    currency: string;
    eventKind: string;
    debitCents: number;
    debitCentsExact: string;
    creditCents: number;
    creditCentsExact: string;
    estimatedDebitCents: number;
    estimatedDebitCentsExact: string;
    eventCount: number;
    billerCount: number;
    netCents: number;
    netCentsExact: string;
  };

  async function loadBreakdown(companyId: string, rawRange?: FinanceDateRange) {
    const resolved = resolveCostDateRange(rawRange);
    return coalesceInflightAccountingRead(db, companyId, accountingWindowKey("finance:breakdown", rawRange, resolved), async () => {
      const eventFrom = resolved.from
        ? sql`and ${financeEvents.occurredAt} >= ${resolved.from.toISOString()}::timestamptz`
        : sql``;
      const eventTo = resolved.to
        ? sql`and ${financeEvents.occurredAt} <= ${resolved.to.toISOString()}::timestamptz`
        : sql``;
      const rows = await db.execute<{
        byBiller: FinanceBillerRow[];
        byKind: FinanceKindRow[];
      }>(sql`
        with base as materialized (
          select
            ${financeEvents.currency} as currency,
            ${financeEvents.biller} as biller,
            ${financeEvents.eventKind} as event_kind,
            coalesce(sum(case when ${financeEvents.direction} = 'debit' then ${financeEvents.amountCents} else 0 end), 0) as debit_num,
            coalesce(sum(case when ${financeEvents.direction} = 'credit' then ${financeEvents.amountCents} else 0 end), 0) as credit_num,
            coalesce(sum(case when ${financeEvents.direction} = 'debit' and ${financeEvents.estimated} = true then ${financeEvents.amountCents} else 0 end), 0) as est_debit_num,
            count(*)::int as event_count
          from ${financeEvents}
          where ${financeEvents.companyId} = ${companyId}
            ${eventFrom}
            ${eventTo}
            and ${financeEvents.metadataJson}->>'source' is distinct from 'provider_cost_report'
          group by ${financeEvents.currency}, ${financeEvents.biller}, ${financeEvents.eventKind}
        ),
        biller_rows as (
          select
            currency,
            biller,
            sum(debit_num)::double precision as "debitCents",
            sum(debit_num)::text as "debitCentsExact",
            sum(credit_num)::double precision as "creditCents",
            sum(credit_num)::text as "creditCentsExact",
            sum(est_debit_num)::double precision as "estimatedDebitCents",
            sum(est_debit_num)::text as "estimatedDebitCentsExact",
            sum(event_count)::int as "eventCount",
            count(distinct event_kind)::int as "kindCount",
            (sum(debit_num) - sum(credit_num))::double precision as "netCents",
            (sum(debit_num) - sum(credit_num))::text as "netCentsExact"
          from base
          group by biller, currency
        ),
        kind_rows as (
          select
            currency,
            event_kind as "eventKind",
            sum(debit_num)::double precision as "debitCents",
            sum(debit_num)::text as "debitCentsExact",
            sum(credit_num)::double precision as "creditCents",
            sum(credit_num)::text as "creditCentsExact",
            sum(est_debit_num)::double precision as "estimatedDebitCents",
            sum(est_debit_num)::text as "estimatedDebitCentsExact",
            sum(event_count)::int as "eventCount",
            count(distinct biller)::int as "billerCount",
            (sum(debit_num) - sum(credit_num))::double precision as "netCents",
            (sum(debit_num) - sum(credit_num))::text as "netCentsExact"
          from base
          group by event_kind, currency
        )
        select
          coalesce((select json_agg(row_to_json(b) order by b."netCents" desc, b.biller asc) from biller_rows b), '[]'::json) as "byBiller",
          coalesce((select json_agg(row_to_json(k) order by k."netCents" desc, k."eventKind" asc) from kind_rows k), '[]'::json) as "byKind"
      `);
      const row = Array.from(rows)[0];
      return {
        byBiller: row?.byBiller ?? [],
        byKind: row?.byKind ?? [],
      };
    });
  }

  return {
    createEvent: async (companyId: string, data: Omit<typeof financeEvents.$inferInsert, "companyId" | "receiptHash" | "amountCents"> & { amountCents: MoneyInput }, actor?: Pick<LogActivityInput, "actorType" | "actorId" | "agentId">) => {
      const created = await withAccountingTransaction(db, companyId, (tx, publications) => createFinanceEventInTransaction(tx, publications, companyId, data, actor));
      bumpAccountingWriteGeneration(companyId);
      return created;
    },

    summary: async (companyId: string, range?: FinanceDateRange) => {
      const resolved = resolveCostDateRange(range);
      return coalesceInflightAccountingRead(db, companyId, accountingWindowKey("finance:summary", range, resolved), async () => {
        const conditions = rangeConditions(companyId, resolved);
        const rows = await db
          .select({
            currency: financeEvents.currency,
            providerReportedCentsExact: sql<string>`coalesce(sum(case when ${financeEvents.metadataJson}->>'source' = 'provider_cost_report' then case when ${financeEvents.direction} = 'credit' then -${financeEvents.amountCents} else ${financeEvents.amountCents} end else 0 end), 0)::text`,
            debitCents: sql<number>`${debitExpr}::double precision`,
            debitCentsExact: sql<string>`${debitExpr}::text`,
            creditCents: sql<number>`${creditExpr}::double precision`,
            creditCentsExact: sql<string>`${creditExpr}::text`,
            estimatedDebitCents: sql<number>`${estimatedDebitExpr}::double precision`,
            estimatedDebitCentsExact: sql<string>`${estimatedDebitExpr}::text`,
            eventCount: sql<number>`count(*)::int`,
          })
          .from(financeEvents)
          .where(and(...conditions))
          .groupBy(financeEvents.currency)
          .orderBy(financeEvents.currency);
        const row = rows.find((row) => row.currency === "USD");

        return {
          companyId,
          currency: "USD" as const,
          providerReportedCentsExact: normalizeCents(row?.providerReportedCentsExact ?? 0),
          providerReportedCents: Number(row?.providerReportedCentsExact ?? 0),
          currencies: rows.map((row) => ({ ...row, netCents: Number(subtractCents(row.debitCentsExact, row.creditCentsExact)), netCentsExact: subtractCents(row.debitCentsExact, row.creditCentsExact) })),
          debitCents: Number(row?.debitCents ?? 0),
          creditCents: Number(row?.creditCents ?? 0),
          netCents: Number(subtractCents(row?.debitCentsExact ?? 0, row?.creditCentsExact ?? 0)),
          netCentsExact: subtractCents(row?.debitCentsExact ?? 0, row?.creditCentsExact ?? 0),
          debitCentsExact: normalizeCents(row?.debitCentsExact ?? 0),
          creditCentsExact: normalizeCents(row?.creditCentsExact ?? 0),
          estimatedDebitCentsExact: normalizeCents(row?.estimatedDebitCentsExact ?? 0),
          estimatedDebitCents: Number(row?.estimatedDebitCents ?? 0),
          eventCount: Number(row?.eventCount ?? 0),
        };
      });
    },

    byBiller: async (companyId: string, range?: FinanceDateRange) => {
      return (await loadBreakdown(companyId, range)).byBiller;
    },

    byKind: async (companyId: string, range?: FinanceDateRange) => {
      return (await loadBreakdown(companyId, range)).byKind;
    },

    list: async (companyId: string, range?: FinanceDateRange, limit: number = 100) => {
      const resolved = resolveCostDateRange(range);
      return coalesceInflightAccountingRead(db, companyId, `${accountingWindowKey("finance:list", range, resolved)}:${limit}`, async () => {
        const conditions = rangeConditions(companyId, resolved);
        return db
          .select({ ...getTableColumns(financeEvents), amountCentsExact: sql<string>`${financeEvents.amountCents}::text` })
          .from(financeEvents)
          .where(and(...conditions))
          .orderBy(desc(financeEvents.occurredAt), desc(financeEvents.createdAt))
          .limit(limit);
      });
    },
  };
}
