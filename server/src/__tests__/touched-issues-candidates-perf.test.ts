import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { activityLog, companies, createDb, issueComments, issues } from "@paperclipai/db";
import { expect, it } from "vitest";
import { issueService } from "../services/issues.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

function countRowsRead(node: Record<string, unknown>, relation: string): number {
  const own =
    node["Relation Name"] === relation
      ? (Number(node["Actual Rows"] ?? 0) +
          Number(node["Rows Removed by Filter"] ?? 0) +
          Number(node["Rows Removed by Index Recheck"] ?? 0)) *
        Number(node["Actual Loops"] ?? 0)
      : 0;
  const children = (node["Plans"] as Array<Record<string, unknown>> | undefined) ?? [];
  return children.reduce((total, child) => total + countRowsRead(child, relation), own);
}

describeEmbeddedPostgres("touchedByUserId unfiltered participation candidates", () => {
  const ctx = useEmbeddedPostgres("touched-candidates-perf-");

  it("avoids issue_comments Seq Scan and activity_log bulk scan when remaining_eligible exceeds 3000 with exact parity", async () => {
    const companyId = randomUUID();
    const userId = `user-${randomUUID()}`;
    const otherUserId = `other-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Unfiltered Touched Co",
      issuePrefix: `U${companyId.slice(0, 6).toUpperCase()}`,
    });

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'Issue ' || g,
        CASE WHEN g % 10 < 8 THEN 'done' ELSE 'in_progress' END,
        CASE
          WHEN g <= 10 THEN 'critical'
          WHEN g <= 35 THEN 'high'
          WHEN g <= 3800 THEN 'medium'
          ELSE 'low'
        END,
        CASE WHEN g <= 3900 THEN ${userId} ELSE ${otherUserId} END,
        TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' + (g * INTERVAL '5 minutes'),
        TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' + (g * INTERVAL '5 minutes')
      FROM generate_series(1, 5000) AS g
    `);

    const [boostedByComment] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Old medium boosted by comment",
        status: "done",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2025-12-01T00:00:00Z"),
        updatedAt: new Date("2025-12-01T00:00:00Z"),
      })
      .returning();

    const [boostedByLog] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Old medium boosted by log",
        status: "done",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2025-12-01T00:01:00Z"),
        updatedAt: new Date("2025-12-01T00:01:00Z"),
      })
      .returning();

    await ctx.db.execute(sql`
      WITH numbered_issues AS (
        SELECT id, updated_at
        FROM issues
        WHERE company_id = ${companyId}::uuid
      )
      INSERT INTO issue_comments (id, company_id, issue_id, author_user_id, body, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ni.id,
        ${otherUserId},
        'comment ' || c,
        ni.updated_at + (c * INTERVAL '10 seconds'),
        ni.updated_at + (c * INTERVAL '10 seconds')
      FROM numbered_issues ni
      CROSS JOIN generate_series(1, 4) AS c
    `);

    await ctx.db.execute(sql`
      WITH numbered_issues AS (
        SELECT id, updated_at
        FROM issues
        WHERE company_id = ${companyId}::uuid
      )
      INSERT INTO activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, created_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'user',
        ${otherUserId},
        'issue.updated',
        'issue',
        ni.id::text,
        ni.updated_at + (a * INTERVAL '5 seconds')
      FROM numbered_issues ni
      CROSS JOIN generate_series(1, 5) AS a
    `);

    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: boostedByComment!.id,
      authorUserId: otherUserId,
      body: "late comment boost",
      createdAt: new Date("2026-06-01T00:00:00Z"),
      updatedAt: new Date("2026-06-01T00:00:00Z"),
    });

    await ctx.db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: otherUserId,
      action: "issue.updated",
      entityType: "issue",
      entityId: boostedByLog!.id,
      createdAt: new Date("2026-05-31T23:59:00Z"),
    });

    await ctx.db.execute(sql`ANALYZE issues`);
    await ctx.db.execute(sql`ANALYZE issue_comments`);
    await ctx.db.execute(sql`ANALYZE activity_log`);

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = sql<boolean>`true`;

      const defaultPriority = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          readCondition,
          touchedByUserId: userId,
          limit: 50,
        }),
      );
      const defaultScan = await svc.list(companyId, {
        readCondition,
        touchedByUserId: userId,
        limit: 50,
        touchedCandidates: "scan",
      });
      expect(defaultPriority.result.map((r) => r.id)).toEqual(defaultScan.map((r) => r.id));
      expect(defaultPriority.result.map((r) => r.id)).toContain(boostedByComment!.id);
      expect(defaultPriority.result.map((r) => r.id)).toContain(boostedByLog!.id);

      const priorityQuery = defaultPriority.queries.find((q) =>
        q.query.includes("participant_ids AS MATERIALIZED"),
      );
      expect(priorityQuery).toBeDefined();
      expect(priorityQuery!.query).not.toContain("bulk_comments AS MATERIALIZED");
      expect(priorityQuery!.query).not.toContain("bulk_logs AS MATERIALIZED");

      const priorityNodes = await explainGenericPlan(planDb, priorityQuery!);
      expect(
        priorityNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_comments"),
      ).toBe(false);
      expect(
        priorityNodes.some((n) => n.type === "Seq Scan" && n.relation === "activity_log"),
      ).toBe(false);
      expect(
        priorityNodes.some((n) => n.index === "activity_log_company_created_idx"),
      ).toBe(false);
      expect(
        priorityNodes.some((n) => n.index === "issue_comments_company_created_at_idx"),
      ).toBe(true);
      expect(
        priorityNodes.some((n) => n.index === "activity_log_company_issue_created_idx"),
      ).toBe(true);
      expect(
        priorityNodes.some((n) => n.index === "issue_comments_company_issue_created_at_idx"),
      ).toBe(true);
      expect(
        priorityNodes.some((n) => n.index === "activity_log_company_entity_created_idx"),
      ).toBe(true);

      const priorityPlan = await explainGenericPlanTree(planDb, priorityQuery!);
      for (const relation of ["issue_comments", "activity_log"]) {
        const rowsRead = countRowsRead(priorityPlan, relation);
        expect(rowsRead).toBeGreaterThan(0);
        expect(rowsRead).toBeLessThan(3_000);
      }

      const updatedDesc = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          readCondition,
          touchedByUserId: userId,
          sortField: "updated",
          sortDir: "desc",
          limit: 50,
          offset: 10,
        }),
      );
      const updatedScan = await svc.list(companyId, {
        readCondition,
        touchedByUserId: userId,
        sortField: "updated",
        sortDir: "desc",
        limit: 50,
        offset: 10,
        touchedCandidates: "scan",
      });
      expect(updatedDesc.result.map((r) => r.id)).toEqual(updatedScan.map((r) => r.id));

      const updatedQuery = updatedDesc.queries.find((q) =>
        q.query.includes("participant_ids AS MATERIALIZED"),
      );
      expect(updatedQuery).toBeDefined();
      const updatedNodes = await explainGenericPlan(planDb, updatedQuery!);
      expect(
        updatedNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_comments"),
      ).toBe(false);
      expect(
        updatedNodes.some((n) => n.index === "activity_log_company_created_idx"),
      ).toBe(false);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  }, 120000);

  it("uses bounded recent aggregates and skips remaining-issue LATERAL probes when remaining_eligible exceeds 3000 with sparse recent history", async () => {
    const companyId = randomUUID();
    const userId = `sparse-user-${randomUUID()}`;
    const otherUserId = `sparse-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Sparse Touched Co",
      issuePrefix: `S${companyId.slice(0, 6).toUpperCase()}`,
    });

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'Sparse Issue ' || g,
        CASE WHEN g % 10 < 8 THEN 'done' ELSE 'in_progress' END,
        CASE
          WHEN g <= 10 THEN 'critical'
          WHEN g <= 35 THEN 'high'
          ELSE 'medium'
        END,
        CASE WHEN g <= 3600 THEN ${userId} ELSE ${otherUserId} END,
        TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' + (g * INTERVAL '5 minutes'),
        TIMESTAMP WITH TIME ZONE '2026-01-01 00:00:00Z' + (g * INTERVAL '5 minutes')
      FROM generate_series(1, 3800) AS g
    `);

    const [boostedByComment] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Sparse old medium boosted by comment",
        status: "done",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2025-12-01T00:00:00Z"),
        updatedAt: new Date("2025-12-01T00:00:00Z"),
      })
      .returning();

    const [boostedByLog] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Sparse old medium boosted by log",
        status: "done",
        priority: "medium",
        createdByUserId: userId,
        createdAt: new Date("2025-12-01T00:01:00Z"),
        updatedAt: new Date("2025-12-01T00:01:00Z"),
      })
      .returning();

    await ctx.db.execute(sql`
      WITH recent_issues AS (
        SELECT id, updated_at
        FROM issues
        WHERE company_id = ${companyId}::uuid
        ORDER BY updated_at DESC
        LIMIT 80
      )
      INSERT INTO issue_comments (id, company_id, issue_id, author_user_id, body, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ri.id,
        ${otherUserId},
        'sparse comment ' || c,
        ri.updated_at + (c * INTERVAL '10 seconds'),
        ri.updated_at + (c * INTERVAL '10 seconds')
      FROM recent_issues ri
      CROSS JOIN generate_series(1, 2) AS c
    `);

    await ctx.db.execute(sql`
      WITH recent_issues AS (
        SELECT id, updated_at
        FROM issues
        WHERE company_id = ${companyId}::uuid
        ORDER BY updated_at DESC
        LIMIT 80
      )
      INSERT INTO activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, created_at)
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'user',
        ${otherUserId},
        'issue.updated',
        'issue',
        ri.id::text,
        ri.updated_at + (a * INTERVAL '5 seconds')
      FROM recent_issues ri
      CROSS JOIN generate_series(1, 2) AS a
    `);

    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: boostedByComment!.id,
      authorUserId: otherUserId,
      body: "sparse late comment boost",
      createdAt: new Date("2026-06-01T00:00:00Z"),
      updatedAt: new Date("2026-06-01T00:00:00Z"),
    });

    await ctx.db.insert(activityLog).values({
      companyId,
      actorType: "user",
      actorId: otherUserId,
      action: "issue.updated",
      entityType: "issue",
      entityId: boostedByLog!.id,
      createdAt: new Date("2026-05-31T23:59:00Z"),
    });

    await ctx.db.execute(sql`ANALYZE issues`);
    await ctx.db.execute(sql`ANALYZE issue_comments`);
    await ctx.db.execute(sql`ANALYZE activity_log`);

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = sql<boolean>`true`;

      const defaultPriority = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          readCondition,
          touchedByUserId: userId,
          limit: 50,
        }),
      );
      const defaultScan = await svc.list(companyId, {
        readCondition,
        touchedByUserId: userId,
        limit: 50,
        touchedCandidates: "scan",
      });
      expect(defaultPriority.result.map((r) => r.id)).toEqual(defaultScan.map((r) => r.id));
      expect(defaultPriority.result.map((r) => r.id)).toContain(boostedByComment!.id);
      expect(defaultPriority.result.map((r) => r.id)).toContain(boostedByLog!.id);

      const priorityQuery = defaultPriority.queries.find((q) =>
        q.query.includes("participant_ids AS MATERIALIZED"),
      );
      expect(priorityQuery).toBeDefined();

      for (const refresh of ["ANALYZE", "VACUUM ANALYZE"]) {
        for (const table of ["issues", "issue_comments", "activity_log"]) {
          await ctx.db.execute(sql.raw(`${refresh} ${table}`));
        }
        const analyzed = await planDb.transaction(async (tx) => {
          await tx.execute(sql`SET LOCAL plan_cache_mode = 'force_generic_plan'`);
          const rawClient = (tx as unknown as {
            session?: {
              client?: { unsafe: (q: string, p: unknown[]) => Promise<Array<Record<string, unknown>>> };
            };
          }).session?.client;
          const rows = await rawClient!.unsafe(
            `EXPLAIN (ANALYZE, FORMAT JSON) ${priorityQuery!.query}`,
            priorityQuery!.params,
          );
          return (rows[0]?.["QUERY PLAN"] as Array<Record<string, unknown>>)[0]!["Plan"] as Record<
            string,
            unknown
          >;
        });

        const allNodes: Array<Record<string, unknown>> = [];
        const walk = (node: Record<string, unknown>) => {
          allNodes.push(node);
          if (Array.isArray(node["Plans"])) {
            for (const child of node["Plans"]) walk(child as Record<string, unknown>);
          }
        };
        walk(analyzed);

        const recentCommentsAgg = allNodes.find(
          (n) => n["Subplan Name"] === "CTE recent_comments_agg",
        );
        const recentLogsAgg = allNodes.find(
          (n) => n["Subplan Name"] === "CTE recent_logs_agg",
        );
        expect(recentCommentsAgg).toBeDefined();
        expect(recentLogsAgg).toBeDefined();
        expect(Number(recentCommentsAgg!["Actual Rows"] ?? 0)).toBeGreaterThan(0);
        expect(Number(recentLogsAgg!["Actual Rows"] ?? 0)).toBeGreaterThan(0);

        const remainingCommentLateralProbes = allNodes.filter(
          (n) =>
            n["Index Name"] === "issue_comments_company_issue_created_at_idx" &&
            typeof n["Index Cond"] === "string" &&
            n["Index Cond"].includes("issue_id =") &&
            n["Index Cond"].includes("created_at >="),
        );
        const remainingLogLateralProbes = allNodes.filter(
          (n) =>
            n["Index Name"] === "activity_log_company_entity_created_idx" &&
            typeof n["Index Cond"] === "string" &&
            n["Index Cond"].includes("entity_id =") &&
            n["Index Cond"].includes("created_at >="),
        );
        expect(remainingCommentLateralProbes.length).toBeGreaterThan(0);
        expect(remainingLogLateralProbes.length).toBeGreaterThan(0);
        expect(
          remainingCommentLateralProbes.every((n) => Number(n["Actual Loops"] ?? 0) === 0),
        ).toBe(true);
        expect(
          remainingLogLateralProbes.every((n) => Number(n["Actual Loops"] ?? 0) === 0),
        ).toBe(true);

        for (const relation of ["issue_comments", "activity_log"]) {
          const scans = allNodes.filter((n) => n["Relation Name"] === relation);
          expect(scans.some((n) => n["Node Type"] === "Seq Scan")).toBe(false);
        }
      }
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  }, 120000);
});
