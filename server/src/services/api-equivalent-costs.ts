import { sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import type { ApiEquivalent } from "@paperclipai/shared";
import { inUuidArray } from "../database-id-filter.js";
import type { CostDateRange } from "./cost-date-range.js";
import { priceAtListPrice } from "./model-list-prices.js";

type Row = {
  group_key: string | null;
  model: string;
  source: "reported" | "table" | "ledger";
  cost_cents: string | number;
  reported_cents: string | number;
  input_tokens: string | number;
  cached_input_tokens: string | number;
  cache_write_tokens: string | number;
  output_tokens: string | number;
  unknown_events: string | number;
};

const DECIMAL_PATTERN = "^[+]?([0-9]{1,15}([.][0-9]{0,15})?|[.][0-9]{1,15})([eE][+-]?[0-9]{1,2})?$";

export function emptyApiEquivalent(): ApiEquivalent {
  return { cents: 0, reportedCents: 0, listPriceCents: 0, unpricedTokens: 0, unpricedEvents: 0, unpricedModels: [] };
}

function add(target: ApiEquivalent, row: Row) {
  const num = (value: string | number) => Number(value) || 0;
  if (row.source === "ledger") {
    target.cents += num(row.cost_cents);
    return;
  }
  if (row.source === "reported") {
    target.cents += num(row.reported_cents);
    target.reportedCents += num(row.reported_cents);
    return;
  }
  const input = num(row.input_tokens);
  const tokens = {
    inputTokens: input,
    cachedInputTokens: num(row.cached_input_tokens),
    cacheWriteTokens: Math.min(num(row.cache_write_tokens), input),
    outputTokens: num(row.output_tokens),
  };
  const total = tokens.inputTokens + tokens.cachedInputTokens + tokens.outputTokens;
  target.unpricedEvents += num(row.unknown_events);
  if (total === 0) return;
  const cents = priceAtListPrice(row.model, tokens);
  if (cents === null) {
    target.unpricedTokens += total;
    if (!target.unpricedModels.includes(row.model)) target.unpricedModels.push(row.model);
    return;
  }
  target.cents += cents;
  target.listPriceCents += cents;
}

type Grouping = { key: SQL; ctes?: (window: SQL) => SQL; joins?: SQL; where?: SQL };

export function apiEquivalentByAgent(db: Db, companyId: string, range?: CostDateRange): Promise<Map<string | null, ApiEquivalent>> {
  return apiEquivalentGrouped(db, companyId, range, { key: sql`e.agent_id` });
}

/**
 * Groups by the same project byProject uses: the event's project, or, for an
 * event without a receipt hash, the one project its run touched.
 */
export function apiEquivalentByProject(db: Db, companyId: string, range?: CostDateRange): Promise<Map<string | null, ApiEquivalent>> {
  return apiEquivalentGrouped(db, companyId, range, {
    key: sql`coalesce(e.project_id, rpl.project_id)`,
    // Look up only the runs in the window that need it, and read no activity when there are none.
    ctes: (window) => sql`legacy_run_ids as materialized (
      select distinct e.heartbeat_run_id as run_id
      from cost_events e
      where ${window} and e.project_id is null and e.receipt_hash is null and e.heartbeat_run_id is not null
    ),
    run_issue_links as materialized (
      select distinct lr.run_id, a.entity_id::uuid as issue_id
      from legacy_run_ids lr
      join activity_log a on a.company_id = ${companyId} and a.entity_type = 'issue' and a.run_id = lr.run_id
        and a.entity_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      where exists (select 1 from legacy_run_ids)
    ),
    run_project_links as (
      select ril.run_id, min(i.project_id::text)::uuid as project_id
      from run_issue_links ril
      join issues i on i.id = ril.issue_id and i.company_id = ${companyId} and i.project_id is not null
      where exists (select 1 from legacy_run_ids)
      group by ril.run_id
      having count(distinct i.project_id) = 1
    ),`,
    joins: sql`left join run_project_links rpl
        on e.project_id is null and e.receipt_hash is null and rpl.run_id = e.heartbeat_run_id`,
  });
}

/** Totals the events whose task is one of `issueIds`. */
export async function apiEquivalentForIssues(db: Db, companyId: string, issueIds: readonly string[]): Promise<ApiEquivalent> {
  const grouped = await apiEquivalentGrouped(db, companyId, undefined, {
    key: sql`null::text`,
    where: sql`and ${inUuidArray(sql`e.issue_id`, issueIds)}`,
  });
  return sumApiEquivalents(grouped.values());
}

async function apiEquivalentGrouped(db: Db, companyId: string, range: CostDateRange | undefined, grouping: Grouping): Promise<Map<string | null, ApiEquivalent>> {
  const from = range?.from ? sql`and e.occurred_at >= ${range.from.toISOString()}::timestamptz` : sql``;
  const to = range?.to ? sql`and e.occurred_at <= ${range.to.toISOString()}::timestamptz` : sql``;
  const window = sql`e.company_id = ${companyId} ${from} ${to}`;
  const usd = (value: SQL) => sql`case when length(trim(${value})) <= 40 and trim(${value}) ~ ${DECIMAL_PATTERN} then trim(${value})::numeric end`;
  const rows = await db.execute<Row>(sql`
    with ${grouping.ctes?.(window) ?? sql``} ev as (
      select ${grouping.key} as group_key, e.model, e.billing_type, e.cost_status, e.cost_cents, e.heartbeat_run_id,
        e.idempotency_key = ('heartbeat:' || e.heartbeat_run_id::text || ':final') as final_receipt,
        e.idempotency_key like ('heartbeat:' || e.heartbeat_run_id::text || ':model:%') as model_receipt,
        case when e.receipt_hash is null and e.provider = 'openai' and e.model not like 'openai/_%'
          then greatest(0, e.input_tokens - e.cached_input_tokens) else e.input_tokens end as input_tokens,
        e.cached_input_tokens, e.output_tokens
      from cost_events e
      ${grouping.joins ?? sql``}
      where ${window} ${grouping.where ?? sql``}
    ),
    priced as (
      select ev.*,
        coalesce(${usd(sql`r.usage_json->>'cacheAdjustedCostUsd'`)}, ${usd(sql`r.usage_json->>'costUsdExact'`)},
          ${usd(sql`r.usage_json->>'costUsd'`)}) as run_amount,
        (select ${usd(sql`part->>'costUsd'`)} from jsonb_array_elements(
            case when jsonb_typeof(r.usage_json->'usageByModel') = 'array' then r.usage_json->'usageByModel' else '[]'::jsonb end) part
          where part->>'model' = ev.model limit 1) as part_amount,
        case when ev.final_receipt and (r.usage_json->>'cacheWriteTokens') ~ '^[0-9]{1,15}$'
          then (r.usage_json->>'cacheWriteTokens')::numeric else 0 end as cache_write_tokens,
        ev.cost_status = 'unpriced' or coalesce(r.usage_json->>'accountingClosureTimedOut', '') = 'true' as unknown_usage
      from ev
      left join heartbeat_runs r on r.id = ev.heartbeat_run_id and r.company_id = ${companyId}
    ),
    sourced as (
      select *,
        case
          when billing_type not in ('subscription_included', 'subscription_overage') then
            case when cost_status = 'unpriced' then 'table' else 'ledger' end
          when final_receipt and run_amount > 0 then 'reported'
          when model_receipt and part_amount > 0 then 'reported'
          else 'table'
        end as source,
        case when final_receipt then run_amount when model_receipt then part_amount end as reported_amount
      from priced
    )
    select group_key, model, source,
      coalesce(sum(cost_cents), 0)::text as cost_cents,
      coalesce(sum(case when source = 'reported' then reported_amount * 100 else 0 end), 0)::text as reported_cents,
      coalesce(sum(input_tokens), 0)::text as input_tokens,
      coalesce(sum(cached_input_tokens), 0)::text as cached_input_tokens,
      coalesce(sum(cache_write_tokens), 0)::text as cache_write_tokens,
      coalesce(sum(output_tokens), 0)::text as output_tokens,
      count(*) filter (where unknown_usage and input_tokens + cached_input_tokens + output_tokens = 0)::int as unknown_events
    from sourced
    group by group_key, model, source`);
  const result = new Map<string | null, ApiEquivalent>();
  for (const row of rows as unknown as Row[]) {
    const entry = result.get(row.group_key) ?? emptyApiEquivalent();
    add(entry, row);
    result.set(row.group_key, entry);
  }
  return result;
}

export function sumApiEquivalents(values: Iterable<ApiEquivalent>): ApiEquivalent {
  const total = emptyApiEquivalent();
  for (const value of values) {
    total.cents += value.cents;
    total.reportedCents += value.reportedCents;
    total.listPriceCents += value.listPriceCents;
    total.unpricedTokens += value.unpricedTokens;
    total.unpricedEvents += value.unpricedEvents;
    for (const model of value.unpricedModels) if (!total.unpricedModels.includes(model)) total.unpricedModels.push(model);
  }
  return total;
}
