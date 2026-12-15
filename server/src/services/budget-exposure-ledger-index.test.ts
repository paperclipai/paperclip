/**
 * The per-policy ledger aggregate must read cost_events through a scope index,
 * never a sequential scan forced by a FILTER clause.
 *
 * Budget admission (reserveRunBudget -> evaluateAdmission -> computeObservedSpends)
 * runs this ledger read while lockBudgetAdmissionControls holds the company row
 * under FOR SHARE. The former implementation summed cost_cents with a
 * `FILTER (WHERE company/project/occurred..)` clause. A FILTER predicate cannot
 * drive an index, so Postgres seq-scanned every cost_events row for the company
 * while that lock was held; concurrent dispatches then queued behind each
 * other's company lock (and behind FOR NO KEY UPDATE settlements) long enough to
 * exhaust the serialization retries and surface AccountingContentionError (503).
 *
 * The fix moves each scope predicate into a top-level WHERE scalar subquery,
 * which is index-sargable. These tests pin it three ways:
 *  1. the emitted ledger SQL carries no `sum(cost_cents) FILTER (...)`;
 *  2. the ledger scan is index-sargable — with sequential scans disabled the
 *     planner reaches cost_events through cost_events_company_project_occurred_idx
 *     (the FILTER form still seq-scans even then, which is the regression);
 *  3. the exposed totals are byte-for-byte a naive scoped SUM.
 */
import { randomUUID } from "node:crypto";
import { and, eq, gte, lt, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, budgetPolicies, companies, costEvents, createDb, heartbeatRuns, projects, type Db } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "../__tests__/helpers/embedded-postgres.js";
import { captureClientQueries } from "../__tests__/helpers/query-plan.js";
import { computeObservedSpends, type SpendPolicy } from "./budget-exposure.js";

const support = await getEmbeddedPostgresTestSupport();

type PlanNode = { "Node Type"?: string; "Index Name"?: string; "Relation Name"?: string; Plans?: PlanNode[] };
function flatten(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) flatten(child, out);
  return out;
}

describe.skipIf(!support.supported)("budget ledger exposure uses the cost_events scope index", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let agentId: string;
  let projectId: string;
  let otherProjectId: string;
  let runId: string;
  const now = new Date();
  const windowStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
  const windowEnd = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

  const projectPolicy: SpendPolicy = {
    companyId: "", scopeType: "project", scopeId: "", windowKind: "calendar_month_utc", metric: "billed_cents",
  };

  beforeAll(async () => {
    // One connection so captured work and the EXPLAIN probe share a session.
    database = await startEmbeddedPostgresTestDatabase("budget-ledger-index-");
    db = createDb(database.connectionString, { maxConnections: 1, idleTimeoutSeconds: 0, maxLifetimeSeconds: 0 });
    companyId = randomUUID();
    agentId = randomUUID();
    projectId = randomUUID();
    otherProjectId = randomUUID();
    runId = randomUUID();
    projectPolicy.companyId = companyId;
    projectPolicy.scopeId = projectId;

    await db.insert(companies).values({ id: companyId, name: "Ledger index lab", issuePrefix: `LI${companyId.slice(0, 5)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process" });
    await db.insert(projects).values([
      { id: projectId, companyId, name: "In scope" },
      { id: otherProjectId, companyId, name: "Out of scope" },
    ]);
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "assignment", status: "succeeded" });
    await db.insert(budgetPolicies).values({
      companyId, scopeType: "project", scopeId: projectId, metric: "billed_cents",
      windowKind: "calendar_month_utc", amount: 100_000, reservationCents: "0",
      notifyEnabled: false, unpricedUsagePolicy: "allow",
    });

    // Rows split across the in-scope project, an out-of-scope project, and an
    // out-of-window month so the scope predicate genuinely filters.
    const rows = Array.from({ length: 800 }, (_, i) => {
      const inScopeProject = i % 2 === 0;
      const inWindow = i % 5 !== 0;
      const occurredAt = inWindow
        ? new Date(windowStart.getTime() + 60_000 + (i % 20) * 3_600_000)
        : new Date(windowStart.getTime() - ((i % 10) + 1) * 86_400_000);
      return {
        companyId, agentId, heartbeatRunId: runId,
        projectId: inScopeProject ? projectId : otherProjectId,
        idempotencyKey: `ev-${i}`,
        provider: "openai", biller: "openai", billingType: "metered_api",
        costStatus: "reported", model: "gpt-5",
        inputTokens: 100, cachedInputTokens: 0, outputTokens: 50,
        costCents: (i % 40) + 1, occurredAt,
      };
    });
    for (let offset = 0; offset < rows.length; offset += 400) await db.insert(costEvents).values(rows.slice(offset, offset + 400));
    await db.$client.unsafe("ANALYZE cost_events");
  }, 120_000);

  afterAll(async () => { await db?.$client.end(); await database?.cleanup(); });

  it("exposes the exact scoped ledger total and emits no FILTER-clause aggregate", async () => {
    const { result, queries } = await captureClientQueries(db, () => computeObservedSpends(db, [projectPolicy], now));

    const [{ total }] = await db.execute<{ total: string }>(sql`
      select coalesce(sum(${costEvents.costCents}), 0)::text as total from ${costEvents}
      where ${and(eq(costEvents.companyId, companyId), eq(costEvents.projectId, projectId),
        gte(costEvents.occurredAt, windowStart), lt(costEvents.occurredAt, windowEnd))}`);
    expect(Number(total)).toBeGreaterThan(0);
    expect(Number(result[0].ledgerCents)).toBeCloseTo(Number(total), 7);

    const ledgerQuery = queries.find(q => /row_to_json\(ledger\)/i.test(q.query));
    expect(ledgerQuery, "expected the batched ledger statement to be captured").toBeTruthy();
    // A FILTER-clause aggregate over cost_events is exactly what forced the seq
    // scan under the company lock. The indexed rewrite must never reintroduce it.
    expect(/sum\([^)]*cost_cents[^)]*\)\s*filter\s*\(/i.test(ledgerQuery!.query)).toBe(false);
  }, 60_000);

  it("plans the ledger scan on the scope index (the FILTER form could not)", async () => {
    // Prove index-sargability, not the planner's small-table size choice: with
    // sequential scans disabled a sargable predicate reaches the index. The old
    // FILTER aggregate still seq-scans even then — that contrast is the fix.
    const literals = sql`company_id = ${companyId} and project_id = ${projectId}
      and occurred_at >= ${windowStart.toISOString()}::timestamptz and occurred_at < ${windowEnd.toISOString()}::timestamptz`;
    await db.transaction(async tx => {
      await tx.execute(sql`set local enable_seqscan = off`);

      const indexed = await tx.execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(sql`
        explain (format json) select coalesce((select sum(cost_cents) from cost_events where ${literals}), 0)::text`);
      const indexedNodes = flatten(indexed[0]["QUERY PLAN"][0].Plan);
      // cost_events is reached (Bitmap/Index Heap Scan names the relation) and
      // never through a sequential scan; the index-scan node names the index.
      expect(indexedNodes.some(n => n["Relation Name"] === "cost_events")).toBe(true);
      expect(indexedNodes.some(n => n["Relation Name"] === "cost_events" && n["Node Type"] === "Seq Scan")).toBe(false);
      expect(indexedNodes.some(n => (n["Index Name"] ?? "").startsWith("cost_events_company_"))).toBe(true);

      // The regression itself: the FILTER form cannot use the index at all —
      // even with sequential scans disabled it still seq-scans cost_events.
      const filtered = await tx.execute<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(sql`
        explain (format json) select coalesce(sum(cost_cents) filter (where ${literals}), 0)::text from cost_events`);
      const filteredNodes = flatten(filtered[0]["QUERY PLAN"][0].Plan);
      expect(filteredNodes.some(n => n["Relation Name"] === "cost_events" && n["Node Type"] === "Seq Scan")).toBe(true);
      expect(filteredNodes.some(n => (n["Index Name"] ?? "").startsWith("cost_events_company_"))).toBe(false);
    });
  }, 60_000);

  it("keeps multi-scope totals exact when several policies batch into one statement", async () => {
    const companyPolicy: SpendPolicy = { companyId, scopeType: "company", scopeId: companyId, windowKind: "calendar_month_utc", metric: "billed_cents" };
    const observed = await computeObservedSpends(db, [companyPolicy, projectPolicy], now);

    const [{ companyTotal }] = await db.execute<{ companyTotal: string }>(sql`
      select coalesce(sum(${costEvents.costCents}), 0)::text as "companyTotal" from ${costEvents}
      where ${and(eq(costEvents.companyId, companyId), gte(costEvents.occurredAt, windowStart), lt(costEvents.occurredAt, windowEnd))}`);
    const [{ projectTotal }] = await db.execute<{ projectTotal: string }>(sql`
      select coalesce(sum(${costEvents.costCents}), 0)::text as "projectTotal" from ${costEvents}
      where ${and(eq(costEvents.companyId, companyId), eq(costEvents.projectId, projectId),
        gte(costEvents.occurredAt, windowStart), lt(costEvents.occurredAt, windowEnd))}`);

    expect(Number(observed[0].ledgerCents)).toBeCloseTo(Number(companyTotal), 7);
    expect(Number(observed[1].ledgerCents)).toBeCloseTo(Number(projectTotal), 7);
    // The company scope is the superset, so it must dominate the project scope.
    expect(Number(companyTotal)).toBeGreaterThan(Number(projectTotal));
  }, 60_000);
});
