import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  companies,
  createDb,
  issueComments,
  issues,
} from "@paperclipai/db";
import { beforeAll, expect, it } from "vitest";
import { selectPriorityCandidatePage } from "../services/issue-updated-candidates.js";
import { issueService } from "../services/issues.js";
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("issue priority candidates scale and key-walk bounds", () => {
  const ctx = useEmbeddedPostgres("issue-priority-candidates-scale-");

  beforeAll(async () => {
    // Seed realistic multi-tenant company cardinality so generic prepared plans
    // do not see a degenerate single-tenant `ndistinct(company_id) = 1` table.
    const tenantIds = Array.from({ length: 6 }, () => randomUUID());
    await ctx.db.insert(companies).values(
      tenantIds.map((id, idx) => ({
        id,
        name: `Background Tenant ${idx}`,
        issuePrefix: `BG${idx}${id.slice(0, 3).toUpperCase()}`,
      })),
    );
    await ctx.db.execute(sql`
      INSERT INTO issues (id, company_id, title, status, priority, scope, visibility, created_by_user_id)
      SELECT gen_random_uuid(), t.tenant_id, 'Tenant #' || g,
        CASE WHEN g % 3 = 0 THEN 'blocked' ELSE 'todo' END,
        CASE g % 4 WHEN 0 THEN 'critical' WHEN 1 THEN 'high' WHEN 2 THEN 'medium' ELSE 'low' END,
        'board', 'open', 'bg-user'
      FROM unnest(${sql.param(tenantIds)}::uuid[]) AS t(tenant_id)
      CROSS JOIN generate_series(1, 600) AS g
    `);
  });

  it("bounds sparse upper priority buckets without walking the full company updated index on 16k+ issues", async () => {
    const companyId = randomUUID();
    const userId = `prio-large-sparse-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Large Sparse Upper Bucket Co",
      issuePrefix: `LS${companyId.slice(0, 5).toUpperCase()}`,
    });

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, description, status, priority, scope, visibility,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'Large #' || g,
        repeat('d', 400),
        CASE
          WHEN g BETWEEN 3306 AND 5505 THEN 'blocked'
          ELSE 'done'
        END,
        CASE
          WHEN g <= 5 THEN 'critical'
          WHEN g BETWEEN 6 AND 3305 THEN 'high'
          WHEN g BETWEEN 3306 AND 3311 THEN 'high'
          WHEN g % 2 = 0 THEN 'medium'
          ELSE 'low'
        END,
        'board',
        'open',
        ${userId},
        TIMESTAMP WITH TIME ZONE '2026-09-01T00:00:00Z' + (g * interval '1 minute'),
        CASE
          WHEN g BETWEEN 6 AND 3305 THEN TIMESTAMP WITH TIME ZONE '2026-09-01T00:00:00Z' + (g * interval '1 minute')
          ELSE TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute')
        END
      FROM generate_series(1, 16000) AS g
    `);

    const [boostedBlockedMedium] = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId} AND ${issues.status} = 'blocked' AND ${issues.priority} = 'medium'`)
      .orderBy(issues.updatedAt)
      .limit(1);
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: boostedBlockedMedium!.id,
      authorUserId: userId,
      authorType: "user",
      body: "boost blocked medium task",
      createdAt: new Date("2026-11-01T00:00:00Z"),
    });
    await ctx.db.execute(sql`
      WITH noisy_low AS MATERIALIZED (
        SELECT array_agg(id::text) AS ids
        FROM (
          SELECT id FROM issues
          WHERE company_id = ${companyId}::uuid AND status = 'done' AND priority = 'low'
          ORDER BY updated_at DESC LIMIT 150
        ) s
      )
      INSERT INTO activity_log (id, company_id, entity_type, entity_id, actor_type, actor_id, action, created_at)
      SELECT gen_random_uuid(), ${companyId}::uuid, 'issue', n.ids[1 + (g % 150)], 'system', 'system', 'issue.updated',
        TIMESTAMP WITH TIME ZONE '2026-10-15T00:00:00Z' + (g * interval '10 seconds')
      FROM noisy_low n, generate_series(1, 30000) AS g
    `);
    await ctx.db.execute(sql`ANALYZE issues, issue_comments, activity_log`);

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const readCondition = sql<boolean>`true`;
      const svc = issueService(planDb);
      const blockedOracle = await svc.list(companyId, {
        readCondition,
        status: "blocked",
        listProjection: "index",
        includeRoutineExecutions: true,
      });

      const blockedCaptured = await captureClientQueries(planDb, () =>
        selectPriorityCandidatePage(planDb, {
          companyId,
          baseConditions: [
            sql`${issues.companyId} = ${companyId}`,
            sql`${issues.status} = 'blocked'`,
          ],
          limit: 50,
          offset: 0,
        }),
      );
      expect(blockedCaptured.result.map((r) => r.id)).toEqual(blockedOracle.slice(0, 50).map((r) => r.id));
      expect(blockedCaptured.result.map((r) => r.id)).toContain(boostedBlockedMedium!.id);

      const blockedSeedQ = blockedCaptured.queries.find((q) => q.query.includes("seed_top"))!;
      const blockedGenericTree = await explainGenericPlanTree(planDb, blockedSeedQ);
      const blockedGenericBuffers =
        Number(blockedGenericTree["Shared Hit Blocks"] ?? 0) +
        Number(blockedGenericTree["Shared Read Blocks"] ?? 0);
      // Sparse critical (0 rows) and high (6 rows) buckets must not walk all 16k company issues (~9,000+ buffers).
      expect(blockedGenericBuffers).toBeLessThan(2_500);

      const unfilteredOracle = await svc.list(companyId, {
        readCondition,
        listProjection: "index",
        includeRoutineExecutions: true,
      });
      const unfilteredCaptured = await captureClientQueries(planDb, () =>
        selectPriorityCandidatePage(planDb, {
          companyId,
          baseConditions: [sql`${issues.companyId} = ${companyId}`],
          limit: 50,
          offset: 0,
        }),
      );
      expect(unfilteredCaptured.result.map((r) => r.id)).toEqual(unfilteredOracle.slice(0, 50).map((r) => r.id));
      const unfilteredCandidateQs = unfilteredCaptured.queries.filter(
        (q) => q.query.includes("seed_top") || q.query.includes("recent_log_issues"),
      );
      let unfilteredTotalBuffers = 0;
      for (const q of unfilteredCandidateQs) {
        const tree = await explainGenericPlanTree(planDb, q);
        unfilteredTotalBuffers +=
          Number(tree["Shared Hit Blocks"] ?? 0) + Number(tree["Shared Read Blocks"] ?? 0);
      }
      // Unfiltered limit=50 must neither scan all 16k issues backward for critical nor scan 30k unrelated low-priority logs (~15,000+ buffers before fix).
      expect(unfilteredTotalBuffers).toBeLessThan(5_000);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  }, 120_000);

  it("bounds dense critical buckets and caps historical key walks when recent activity is small", async () => {
    const denseCompanyId = randomUUID();
    const histCompanyId = randomUUID();
    const userId = `prio-bounds-${randomUUID()}`;
    await ctx.db.insert(companies).values([
      { id: denseCompanyId, name: "Dense Critical Co", issuePrefix: "DNSC" },
      { id: histCompanyId, name: "Historical Keys Co", issuePrefix: "HSTC" },
    ]);

    await ctx.db.execute(sql`
      INSERT INTO issues (id, company_id, title, status, priority, scope, visibility, created_by_user_id, created_at, updated_at)
      SELECT gen_random_uuid(), ${denseCompanyId}::uuid, 'Dense #' || g, 'todo',
        CASE WHEN g <= 2500 THEN 'critical' ELSE 'low' END,
        'board', 'open', ${userId},
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute'),
        CASE
          WHEN g <= 2500 THEN TIMESTAMP WITH TIME ZONE '2026-10-10T00:00:00Z' + (g * interval '1 minute')
          ELSE TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute')
        END
      FROM generate_series(1, 5000) AS g
    `);

    await ctx.db.execute(sql`
      INSERT INTO issues (id, company_id, title, status, priority, scope, visibility, created_by_user_id, created_at, updated_at)
      SELECT gen_random_uuid(), ${histCompanyId}::uuid, 'Hist #' || g, 'todo',
        CASE WHEN g <= 3500 THEN 'high' ELSE 'low' END,
        'board', 'open', ${userId},
        TIMESTAMP WITH TIME ZONE '2026-09-01T00:00:00Z' + (g * interval '1 minute'),
        TIMESTAMP WITH TIME ZONE '2026-09-01T00:00:00Z' + (g * interval '1 minute')
      FROM generate_series(1, 4000) AS g
    `);

    // 3,500 distinct historical logged tasks BEFORE t_cutoff, plus 520 recent logs after t_cutoff (including 1 old high task).
    await ctx.db.execute(sql`
      INSERT INTO activity_log (id, company_id, entity_type, entity_id, actor_type, actor_id, action, created_at)
      SELECT gen_random_uuid(), ${histCompanyId}::uuid, 'issue', i.id::text, 'system', 'system', 'issue.updated',
        TIMESTAMP WITH TIME ZONE '2026-08-15T00:00:00Z'
      FROM (SELECT id FROM issues WHERE company_id = ${histCompanyId}::uuid LIMIT 3500) i
    `);
    const [boostedHistHigh] = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${histCompanyId} AND ${issues.priority} = 'high'`)
      .orderBy(issues.updatedAt)
      .limit(1);
    const [noisyHistLow] = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${histCompanyId} AND ${issues.priority} = 'low'`)
      .limit(1);
    await ctx.db.execute(sql`
      INSERT INTO activity_log (id, company_id, entity_type, entity_id, actor_type, actor_id, action, created_at)
      SELECT gen_random_uuid(), ${histCompanyId}::uuid, 'issue',
        CASE WHEN g = 520 THEN ${boostedHistHigh!.id}::text ELSE ${noisyHistLow!.id}::text END,
        'system', 'system', 'issue.updated',
        TIMESTAMP WITH TIME ZONE '2026-11-01T00:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 520) AS g
    `);
    await ctx.db.execute(sql`ANALYZE issues, issue_comments, activity_log`);

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = sql<boolean>`true`;

      const denseOracle = await svc.list(denseCompanyId, {
        readCondition,
        listProjection: "index",
        includeRoutineExecutions: true,
      });
      const denseCaptured = await captureClientQueries(planDb, () =>
        selectPriorityCandidatePage(planDb, {
          companyId: denseCompanyId,
          baseConditions: [sql`${issues.companyId} = ${denseCompanyId}`],
          limit: 50,
          offset: 0,
        }),
      );
      expect(denseCaptured.result.map((r) => r.id)).toEqual(denseOracle.slice(0, 50).map((r) => r.id));
      const denseSeedTree = await explainGenericPlanTree(
        planDb,
        denseCaptured.queries.find((q) => q.query.includes("seed_top"))!,
      );
      const denseBuffers =
        Number(denseSeedTree["Shared Hit Blocks"] ?? 0) + Number(denseSeedTree["Shared Read Blocks"] ?? 0);
      expect(denseBuffers).toBeLessThan(650);

      // 1) Small recent burst (520 recent rows > 500 priority cap, <= 1,500 delta direct cap) across 3,500 historical keys:
      // bounded_log_scan finishes directly without starting the recursive key walk (< 1,500 buffers).
      const histOracle = await svc.list(histCompanyId, {
        readCondition,
        listProjection: "index",
        includeRoutineExecutions: true,
      });
      const histCaptured = await captureClientQueries(planDb, () =>
        selectPriorityCandidatePage(planDb, {
          companyId: histCompanyId,
          baseConditions: [sql`${issues.companyId} = ${histCompanyId}`],
          limit: 50,
          offset: 0,
        }),
      );
      expect(histCaptured.result.map((r) => r.id)).toEqual(histOracle.slice(0, 50).map((r) => r.id));
      expect(histCaptured.result[0]?.id).toBe(boostedHistHigh!.id);
      const histDeltaQ = histCaptured.queries.find((q) => q.query.includes("recent_log_issues"))!;
      expect(histDeltaQ).toBeDefined();
      const histDeltaTree = await explainGenericPlanTree(planDb, histDeltaQ);
      const histDeltaBuffers =
        Number(histDeltaTree["Shared Hit Blocks"] ?? 0) + Number(histDeltaTree["Shared Read Blocks"] ?? 0);
      expect(histDeltaBuffers).toBeLessThan(1_500);

      // 2) Larger recent burst (1,600 recent rows > 1,500 delta direct cap) across 3,500 historical keys:
      // 1-probe key discovery stops at 301 steps and falls back to the 1,600-row timestamp scan (< 4,800 buffers vs ~17,000+ if all 3,500 keys were walked).
      await ctx.db.execute(sql`
        INSERT INTO activity_log (id, company_id, entity_type, entity_id, actor_type, actor_id, action, created_at)
        SELECT gen_random_uuid(), ${histCompanyId}::uuid, 'issue', ${noisyHistLow!.id}::text, 'system', 'system', 'issue.updated',
          TIMESTAMP WITH TIME ZONE '2026-11-01T00:10:00Z' + (g * interval '1 second')
        FROM generate_series(1, 1080) AS g
      `);
      const histBurstCaptured = await captureClientQueries(planDb, () =>
        selectPriorityCandidatePage(planDb, {
          companyId: histCompanyId,
          baseConditions: [sql`${issues.companyId} = ${histCompanyId}`],
          limit: 50,
          offset: 0,
        }),
      );
      expect(histBurstCaptured.result[0]?.id).toBe(boostedHistHigh!.id);
      const histBurstDeltaTree = await explainGenericPlanTree(
        planDb,
        histBurstCaptured.queries.find((q) => q.query.includes("recent_log_issues"))!,
      );
      const histBurstBuffers =
        Number(histBurstDeltaTree["Shared Hit Blocks"] ?? 0) + Number(histBurstDeltaTree["Shared Read Blocks"] ?? 0);
      expect(histBurstBuffers).toBeLessThan(4_800);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  }, 120_000);
});
