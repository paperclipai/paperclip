import { sql } from "drizzle-orm";
import { aiSubscriptions, aiSubscriptionPrices, aiSubscriptionConnections, companies, connectionGrants, connectionGrantMembers, agents, authUsers, companyMemberships, costEvents, type Db } from "@paperclipai/db";
import { addCents, monthlySubscriptionCents, type SubscriptionCostReport, type SubscriptionPrice, type SubscriptionUsage } from "@paperclipai/shared";
import { notFound } from "../errors.js";
import { ordinaryInputTokens } from "./costs.js";
import { resolveCostDateRange, type CostDateRange } from "./cost-date-range.js";
import { canEditSubscription, canonicalSubscriptionId, type SubscriptionActor } from "./subscriptions.js";
import { usageKnown } from "./token-usage-provenance.js";

export function emptySubscriptionUsage(): SubscriptionUsage {
  return { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, usageKnown: true, costCents: "0.0000000", eventCount: 0, estimatedEventCount: 0, unpricedEventCount: 0 };
}

function addUsage(target: SubscriptionUsage, source: SubscriptionUsage) {
  target.costCents = addCents(target.costCents, source.costCents);
  for (const key of ["inputTokens", "cachedInputTokens", "outputTokens", "eventCount", "estimatedEventCount", "unpricedEventCount"] as const) target[key] += Number(source[key]);
  target.usageKnown = target.usageKnown !== false && source.usageKnown !== false;
}

type RawPricePayload = {
  revision: number;
  plan: string;
  amountCents: string | null;
  currency: string;
  cadence: typeof aiSubscriptionPrices.$inferSelect["cadence"];
  status: typeof aiSubscriptionPrices.$inferSelect["status"];
  source: typeof aiSubscriptionPrices.$inferSelect["source"];
  sourceUrl: string | null;
  effectiveAt: string;
};

type RawVisibleAccountPayload = {
  id: string;
  provider: string;
  identityVerified: boolean;
  name: string;
  ownerUserIds: string[];
  shared: boolean;
  detectedPlan: string | null;
  observedAt: string | null;
  lastCheckedAt: string | null;
  refreshStatus: typeof aiSubscriptions.$inferSelect["refreshStatus"];
  price: RawPricePayload | null;
};

function priceDto(price: RawPricePayload): SubscriptionPrice {
  return { revision: Number(price.revision), plan: price.plan, amountCents: price.amountCents,
    monthlyCents: price.amountCents == null ? null : monthlySubscriptionCents(price.amountCents, price.cadence),
    currency: price.currency, cadence: price.cadence, status: price.status, source: price.source,
    sourceUrl: price.sourceUrl, effectiveAt: new Date(price.effectiveAt).toISOString() };
}

export async function subscriptionCostReport(db: Db, companyId: string, actor: SubscriptionActor, range?: CostDateRange): Promise<SubscriptionCostReport> {
  const period = resolveCostDateRange(range);
  const eventFrom = period?.from
    ? sql`AND ${costEvents.occurredAt} >= ${period.from.toISOString()}::timestamptz`
    : sql``;
  const eventTo = period?.to
    ? sql`AND ${costEvents.occurredAt} <= ${period.to.toISOString()}::timestamptz`
    : sql``;

  // Single-statement MVCC snapshot: scan ai_subscriptions once (evaluating visibility
  // and preserving merged-into links), and pre-aggregate cost_events by
  // (subscription_id, billing_type, agent_id) before LEFT JOIN agents.
  // Company cost-read permission covers aggregate run usage, not another
  // member's private subscription fee. Billing editors retain visibility
  // after disconnection; other readers need an authorized shared audience.
  const snapshotRows = await db.execute<{
    company_exists: boolean;
    accounts: RawVisibleAccountPayload[];
    links: Array<{ id: string; mergedIntoId: string | null }>;
    owners: Array<{ id: string; name: string }>;
    groups: Array<{
      subscriptionId: string | null;
      billingType: string;
      agentId: string | null;
      agentName: string | null;
      inputTokens: number;
      cachedInputTokens: number;
      outputTokens: number;
      usageKnown: boolean;
      costCents: string;
      eventCount: number;
      estimatedEventCount: number;
      unpricedEventCount: number;
    }>;
  }>(sql`
    WITH actor_authorized_subscriptions AS (
      SELECT DISTINCT sc.subscription_id
      FROM ${aiSubscriptionConnections} AS sc
      INNER JOIN ${connectionGrants} AS cg
        ON cg.id = sc.grant_id
        AND cg.company_id = ${companyId}
        AND cg.kind = 'organization'
        AND cg.status = 'active'
      LEFT JOIN LATERAL (
        SELECT
          count(*) > 0 AS has_members,
          coalesce(bool_or(cgm.subject_type = 'user' AND cgm.subject_id = ${actor.userId}), false) AS has_actor
        FROM ${connectionGrantMembers} AS cgm
        WHERE cgm.grant_id = cg.id
          AND cgm.company_id = ${companyId}
      ) AS gm ON true
      WHERE sc.company_id = ${companyId}
        AND (NOT gm.has_members OR gm.has_actor)
    ),
    all_subscriptions AS MATERIALIZED (
      SELECT
        s.id,
        s.company_id,
        s.provider,
        s.identity_verified,
        s.name,
        s.owner_user_ids,
        s.shared,
        s.detected_plan,
        s.observed_at,
        s.last_checked_at,
        s.refresh_status,
        s.merged_into_id,
        s.revision,
        (
          s.merged_into_id IS NULL
          AND (
            ${actor.userId} = ANY(s.owner_user_ids)
            ${actor.canManage ? sql`OR s.shared = true` : sql``}
            OR aas.subscription_id IS NOT NULL
          )
        ) AS is_visible
      FROM ${aiSubscriptions} AS s
      LEFT JOIN actor_authorized_subscriptions AS aas
        ON aas.subscription_id = s.id
      WHERE s.company_id = ${companyId}
    ),
    visible_accounts AS MATERIALIZED (
      SELECT
        s.id,
        s.provider,
        s.identity_verified,
        s.name,
        s.owner_user_ids,
        s.shared,
        s.detected_plan,
        s.observed_at,
        s.last_checked_at,
        s.refresh_status,
        CASE WHEN p.id IS NOT NULL THEN json_build_object(
          'revision', p.revision,
          'plan', p.plan,
          'amountCents', p.amount_cents::text,
          'currency', p.currency,
          'cadence', p.cadence,
          'status', p.status,
          'source', p.source,
          'sourceUrl', p.source_url,
          'effectiveAt', p.effective_at
        ) ELSE NULL END AS price_json
      FROM all_subscriptions AS s
      LEFT JOIN ${aiSubscriptionPrices} AS p
        ON p.company_id = s.company_id
        AND p.subscription_id = s.id
        AND p.revision = s.revision
      WHERE s.is_visible
    ),
    visible_owner_ids AS (
      SELECT DISTINCT va.owner_user_ids[1] AS user_id
      FROM visible_accounts AS va
      WHERE NOT va.shared
        AND cardinality(va.owner_user_ids) = 1
    ),
    owner_rows AS (
      SELECT au.id, au.name
      FROM visible_owner_ids AS voi
      INNER JOIN ${companyMemberships} AS cm
        ON cm.company_id = ${companyId}
        AND cm.principal_type = 'user'
        AND cm.principal_id = voi.user_id
      INNER JOIN ${authUsers} AS au
        ON au.id = cm.principal_id
    ),
    has_visible_accounts AS (
      SELECT EXISTS (SELECT 1 FROM visible_accounts) AS any_visible
    ),
    raw_event_groups AS (
      SELECT
        CASE
          WHEN ${costEvents.billingType} IN ('subscription_included', 'subscription_overage')
          THEN ${costEvents.subscriptionId}
          ELSE NULL
        END AS subscription_id,
        ${costEvents.billingType} AS billing_type,
        CASE
          WHEN (SELECT any_visible FROM has_visible_accounts)
            AND ${costEvents.billingType} IN ('subscription_included', 'subscription_overage')
            AND ${costEvents.subscriptionId} IS NOT NULL
          THEN ${costEvents.agentId}
          ELSE NULL
        END AS agent_id,
        coalesce(sum(${ordinaryInputTokens}), 0)::double precision AS "inputTokens",
        coalesce(sum(${costEvents.cachedInputTokens}), 0)::double precision AS "cachedInputTokens",
        coalesce(sum(${costEvents.outputTokens}), 0)::double precision AS "outputTokens",
        ${usageKnown} AS "usageKnown",
        coalesce(sum(${costEvents.costCents}), 0)::text AS "costCents",
        count(*)::int AS "eventCount",
        count(*) FILTER (WHERE ${costEvents.costStatus} = 'estimated')::int AS "estimatedEventCount",
        count(*) FILTER (
          WHERE ${costEvents.costStatus} = 'unpriced'
            AND ${costEvents.billingType} <> 'subscription_included'
        )::int AS "unpricedEventCount"
      FROM ${costEvents}
      WHERE ${costEvents.companyId} = ${companyId}
        ${eventFrom}
        ${eventTo}
      GROUP BY 1, 2, 3
    ),
    named_event_groups AS (
      SELECT
        reg.subscription_id AS "subscriptionId",
        reg.billing_type AS "billingType",
        reg.agent_id AS "agentId",
        ag.name AS "agentName",
        reg."inputTokens",
        reg."cachedInputTokens",
        reg."outputTokens",
        reg."usageKnown",
        reg."costCents",
        reg."eventCount",
        reg."estimatedEventCount",
        reg."unpricedEventCount"
      FROM raw_event_groups AS reg
      LEFT JOIN ${agents} AS ag
        ON reg.agent_id IS NOT NULL
        AND ag.id = reg.agent_id
        AND ag.company_id = ${companyId}
    )
    SELECT
      EXISTS (SELECT 1 FROM ${companies} WHERE ${companies.id} = ${companyId}) AS company_exists,
      coalesce((
        SELECT json_agg(json_build_object(
          'id', va.id,
          'provider', va.provider,
          'identityVerified', va.identity_verified,
          'name', va.name,
          'ownerUserIds', va.owner_user_ids,
          'shared', va.shared,
          'detectedPlan', va.detected_plan,
          'observedAt', va.observed_at,
          'lastCheckedAt', va.last_checked_at,
          'refreshStatus', va.refresh_status,
          'price', va.price_json
        ))
        FROM visible_accounts AS va
      ), '[]'::json) AS accounts,
      coalesce((
        SELECT json_agg(json_build_object('id', s.id, 'mergedIntoId', s.merged_into_id))
        FROM all_subscriptions AS s
      ), '[]'::json) AS links,
      coalesce((SELECT json_agg(row_to_json(ow)) FROM owner_rows AS ow), '[]'::json) AS owners,
      coalesce((SELECT json_agg(row_to_json(neg)) FROM named_event_groups AS neg), '[]'::json) AS groups
  `);

  const snapshot = Array.from(snapshotRows)[0];
  if (!snapshot?.company_exists) throw notFound("Company not found");

  const report: SubscriptionCostReport = { canRefresh: !actor.readOnly, asOf: new Date().toISOString(), accounts: [], monthlyTotals: [],
    activeCount: 0, unknownPriceCount: 0, unidentifiedAccountCount: 0,
    api: emptySubscriptionUsage(), subscription: emptySubscriptionUsage(), unknown: emptySubscriptionUsage(), unattributedSubscription: emptySubscriptionUsage() };
  const ownerNames = new Map((snapshot.owners ?? []).map(owner => [owner.id, owner.name]));
  for (const account of snapshot.accounts ?? []) {
    if (!account.price) throw new Error("Subscription price history is incomplete");
    const price = priceDto(account.price);
    const ownerUserId = !account.shared && account.ownerUserIds.length === 1 ? account.ownerUserIds[0] : null;
    report.accounts.push({ id: account.id, provider: account.provider,
      name: account.ownerUserIds.length > 0 && (account.shared || !account.ownerUserIds.includes(actor.userId)) ? `${account.provider} subscription` : account.name,
      ownerUserId, ownerName: ownerNames.get(ownerUserId ?? "") ?? null, shared: account.shared,
      identityVerified: account.identityVerified, detectedPlan: account.detectedPlan,
      observedAt: account.observedAt ? new Date(account.observedAt).toISOString() : null,
      lastCheckedAt: account.lastCheckedAt ? new Date(account.lastCheckedAt).toISOString() : null,
      refreshStatus: account.refreshStatus, canEdit: canEditSubscription(account, actor), price,
      usage: emptySubscriptionUsage(), agents: [] });
    if (price.status !== "active") continue;
    report.activeCount++;
    if (!account.identityVerified) report.unidentifiedAccountCount++;
    if (price.monthlyCents == null) { report.unknownPriceCount++; continue; }
    let total = report.monthlyTotals.find(row => row.currency === price.currency);
    if (!total) report.monthlyTotals.push(total = { currency: price.currency, amountCents: "0.0000000", estimatedCount: 0 });
    total.amountCents = addCents(total.amountCents, price.monthlyCents);
    if (price.source !== "user") total.estimatedCount++;
  }
  const byId = new Map(report.accounts.map(account => [account.id, account]));
  const links = snapshot.links ?? [];
  const aliases = new Map(links.map(account => [account.id, account.mergedIntoId]));
  const canonicalIds = new Map(links.map(account => [account.id, canonicalSubscriptionId(account.id, aliases)]));
  for (const group of snapshot.groups ?? []) {
    const isSubscription = group.billingType === "subscription_included" || group.billingType === "subscription_overage";
    addUsage(group.billingType === "metered_api" ? report.api : isSubscription ? report.subscription : report.unknown, group);
    if (!isSubscription) continue;
    const canonicalId = group.subscriptionId ? canonicalIds.get(group.subscriptionId) : undefined;
    const account = canonicalId ? byId.get(canonicalId) : undefined;
    if (canonicalId && !account) continue; // Known private account; not missing attribution.
    if (!account) { addUsage(report.unattributedSubscription, group); continue; }
    addUsage(account.usage, group);
    if (group.agentId && !account.agents.some(agent => agent.id === group.agentId)) account.agents.push({ id: group.agentId, name: group.agentName ?? "Agent" });
  }
  report.accounts.sort((a, b) => (a.ownerName ?? "Shared").localeCompare(b.ownerName ?? "Shared") || a.name.localeCompare(b.name));
  report.monthlyTotals.sort((a, b) => a.currency.localeCompare(b.currency));
  return report;
}
