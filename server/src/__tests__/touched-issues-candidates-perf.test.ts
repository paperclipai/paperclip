import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { activityLog, companies, createDb, issueComments, issues } from "@paperclipai/db";
import { expect, it } from "vitest";
import { issueService } from "../services/issues.js";
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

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
});
