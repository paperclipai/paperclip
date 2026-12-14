import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  activityLog,
  companies,
  createDb,
  issueComments,
  issues,
} from "@paperclipai/db";
import { expect, it } from "vitest";
import { issueReadSqlCondition } from "../services/authorization.js";
import { issueService, type IssueFilters } from "../services/issues.js";
import { captureClientQueries, explainGenericPlan, explainGenericPlanTree } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

function findNode(
  node: Record<string, unknown>,
  predicate: (n: Record<string, unknown>) => boolean,
): Record<string, unknown> | undefined {
  if (predicate(node)) return node;
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      const found = findNode(child as Record<string, unknown>, predicate);
      if (found) return found;
    }
  }
  return undefined;
}

describeEmbeddedPostgres("issue priority candidates fast path", () => {
  const ctx = useEmbeddedPostgres("issue-priority-candidates-");

  it("matches unbounded oracle with single-pass bucket short-circuiting and indexed generic plans", async () => {
    const companySkewed = randomUUID();
    const companyClean = randomUUID();
    const userId = `prio-fast-${randomUUID()}`;
    await ctx.db.insert(companies).values([
      { id: companySkewed, name: "Skewed Co", issuePrefix: "SKWD" },
      { id: companyClean, name: "Clean Co", issuePrefix: "CLNC" },
    ]);

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority, visibility,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companySkewed}::uuid,
        'Skewed ' || g,
        CASE
          WHEN g <= 10 THEN CASE WHEN g <= 4 THEN 'in_progress' ELSE 'done' END
          WHEN g <= 3210 THEN CASE WHEN g <= 26 THEN 'todo' ELSE 'done' END
          WHEN g <= 4710 THEN CASE WHEN g <= 3360 THEN 'in_progress' WHEN g <= 3390 THEN 'in_review' WHEN g <= 3410 THEN 'blocked' ELSE 'done' END
          ELSE CASE WHEN g <= 4730 THEN 'todo' ELSE 'done' END
        END,
        CASE
          WHEN g <= 10 THEN 'critical'
          WHEN g <= 3210 THEN 'high'
          WHEN g <= 4710 THEN 'medium'
          ELSE 'low'
        END,
        'open',
        ${userId},
        now() - ((6000 - g) || ' minutes')::interval,
        CASE
          WHEN g <= 10 THEN now() - ((g * 300) || ' minutes')::interval
          WHEN g <= 3210 THEN now() - ((5000 + (g - 10) * 15) || ' minutes')::interval
          WHEN g <= 4710 THEN now() - (((g - 3210) * 1) || ' minutes')::interval
          ELSE now() - (((g - 4710) * 5) || ' minutes')::interval
        END
      FROM generate_series(1, 5000) AS g
    `);

    await ctx.db.execute(sql`
      WITH numbered AS (
        SELECT id, row_number() OVER (ORDER BY id) AS rn
        FROM issues
        WHERE company_id = ${companySkewed}::uuid
      )
      INSERT INTO issue_comments (
        id, company_id, issue_id, author_user_id, body, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companySkewed}::uuid,
        n.id,
        ${userId},
        'Comment ' || g,
        now() - ((g % 10000) || ' minutes')::interval,
        now() - ((g % 10000) || ' minutes')::interval
      FROM generate_series(1, 15000) AS g
      JOIN numbered n ON n.rn = ((g - 1) % 5000) + 1
    `);

    await ctx.db.execute(sql`
      WITH numbered AS (
        SELECT id, row_number() OVER (ORDER BY id) AS rn
        FROM issues
        WHERE company_id = ${companySkewed}::uuid
      )
      INSERT INTO activity_log (
        id, company_id, actor_type, actor_id, action, entity_type, entity_id, created_at
      )
      SELECT
        gen_random_uuid(),
        ${companySkewed}::uuid,
        'user',
        ${userId},
        'issue.updated',
        'issue',
        n.id::text,
        now() - ((g % 12000) || ' minutes')::interval
      FROM generate_series(1, 20000) AS g
      JOIN numbered n ON n.rn = ((g - 1) % 5000) + 1
    `);

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority, visibility,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyClean}::uuid,
        'Clean ' || g,
        CASE WHEN g <= 120 THEN 'todo' ELSE 'done' END,
        CASE
          WHEN g <= 10 THEN 'critical'
          WHEN g <= 30 THEN 'high'
          WHEN g <= 230 THEN 'medium'
          ELSE 'low'
        END,
        'open',
        ${userId},
        now() - ((500 - g) || ' minutes')::interval,
        now() - ((g * 2) || ' minutes')::interval
      FROM generate_series(1, 300) AS g
    `);

    await ctx.db.execute(sql`ANALYZE issues`);
    await ctx.db.execute(sql`ANALYZE issue_comments`);
    await ctx.db.execute(sql`ANALYZE activity_log`);

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const readCondition = await issueReadSqlCondition(planDb, {
        type: "board",
        source: "cloud_tenant",
        userId,
        authorizingUserId: userId,
        isInstanceAdmin: false,
      } as never);
      const svc = issueService(planDb);

      const unfilteredFilters: IssueFilters = {
        readCondition,
        listProjection: "index",
        includeRoutineExecutions: true,
      };
      const unfilteredOracle = await svc.list(companySkewed, unfilteredFilters);
      const unfilteredCaptured = await captureClientQueries(planDb, () =>
        svc.list(companySkewed, { ...unfilteredFilters, limit: 50, offset: 0 }),
      );
      expect(unfilteredCaptured.result.map((r) => r.id)).toEqual(unfilteredOracle.slice(0, 50).map((r) => r.id));
      expect(JSON.parse(JSON.stringify(unfilteredCaptured.result))).toEqual(
        JSON.parse(JSON.stringify(unfilteredOracle.slice(0, 50))),
      );

      const unfilteredCandidateQueries = unfilteredCaptured.queries.filter(
        (q) => q.query.includes("seed_top") || q.query.includes("matched_extra") || q.query.includes("recent_log_issues"),
      );
      expect(unfilteredCandidateQueries.length).toBeLessThanOrEqual(2);
      expect(unfilteredCandidateQueries.some((q) => q.query.includes("recent_log_issues AS MATERIALIZED"))).toBe(false);

      const unfilteredSeedQuery = unfilteredCandidateQueries.find((q) => q.query.includes("seed_top"))!;
      const unfilteredTree = await explainGenericPlanTree(planDb, unfilteredSeedQuery);
      const unfilteredNodes = await explainGenericPlan(planDb, unfilteredSeedQuery);
      const priorityScan = findNode(
        unfilteredTree,
        (n) => n["Index Name"] === "issues_company_priority_idx",
      );
      expect(priorityScan).toBeDefined();
      expect(Number(priorityScan!["Actual Loops"] ?? 0)).toBe(2);
      expect(unfilteredNodes.some((n) => n.index === "issue_comments_company_created_at_idx")).toBe(true);
      expect(unfilteredNodes.some((n) => n.index === "activity_log_company_issue_created_idx")).toBe(true);
      expect(unfilteredNodes.some((n) => n.type === "Seq Scan" && n.relation === "issue_comments")).toBe(false);
      expect(unfilteredNodes.some((n) => n.type === "Seq Scan" && n.relation === "activity_log")).toBe(false);

      const offsetCaptured = await svc.list(companySkewed, { ...unfilteredFilters, limit: 25, offset: 25 });
      expect(offsetCaptured.map((r) => r.id)).toEqual(unfilteredOracle.slice(25, 50).map((r) => r.id));

      const statusFilters: IssueFilters = {
        readCondition,
        status: "todo,in_progress,in_review,blocked",
        listProjection: "index",
        includeRoutineExecutions: true,
      };
      const statusOracle = await svc.list(companySkewed, statusFilters);
      const statusCaptured = await captureClientQueries(planDb, () =>
        svc.list(companySkewed, { ...statusFilters, limit: 50, offset: 0 }),
      );
      expect(statusCaptured.result.map((r) => r.id)).toEqual(statusOracle.slice(0, 50).map((r) => r.id));
      expect(JSON.parse(JSON.stringify(statusCaptured.result))).toEqual(
        JSON.parse(JSON.stringify(statusOracle.slice(0, 50))),
      );

      const statusCandidateQueries = statusCaptured.queries.filter(
        (q) => q.query.includes("seed_top") || q.query.includes("matched_extra") || q.query.includes("recent_log_issues"),
      );
      expect(statusCandidateQueries.length).toBeLessThanOrEqual(2);
      const statusSeedQuery = statusCandidateQueries.find((q) => q.query.includes("seed_top"))!;
      const statusTree = await explainGenericPlanTree(planDb, statusSeedQuery);
      const statusPriorityScan = findNode(
        statusTree,
        (n) => n["Index Name"] === "issues_company_priority_idx",
      );
      expect(statusPriorityScan).toBeDefined();
      expect(Number(statusPriorityScan!["Actual Loops"] ?? 0)).toBe(3);

      const cleanCaptured = await captureClientQueries(planDb, () =>
        svc.list(companyClean, { ...statusFilters, limit: 50, offset: 0 }),
      );
      const cleanOracle = await svc.list(companyClean, statusFilters);
      expect(cleanCaptured.result.map((r) => r.id)).toEqual(cleanOracle.slice(0, 50).map((r) => r.id));
      const cleanCandidateQueries = cleanCaptured.queries.filter(
        (q) => q.query.includes("seed_top") || q.query.includes("matched_extra") || q.query.includes("recent_log_issues"),
      );
      expect(cleanCandidateQueries).toHaveLength(1);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  }, 120_000);

  it("handles non-standard priority fallback and exact tie-breaking parity", async () => {
    const companyId = randomUUID();
    const userId = `prio-other-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Other Priority Co",
      issuePrefix: "OTHR",
    });

    const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 0, minute));
    const [highRow, otherOld, otherFresh] = await ctx.db.insert(issues).values([
      {
        companyId,
        title: "High issue",
        status: "todo",
        priority: "high",
        visibility: "open",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(10),
      },
      {
        companyId,
        title: "Other old boosted",
        status: "todo",
        priority: "urgent_custom",
        visibility: "open",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(5),
      },
      {
        companyId,
        title: "Other fresh",
        status: "todo",
        priority: "urgent_custom",
        visibility: "open",
        createdByUserId: userId,
        createdAt: at(0),
        updatedAt: at(20),
      },
    ]).returning();

    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: otherOld!.id,
      authorUserId: userId,
      body: "boost",
      createdAt: at(50),
    });
    await ctx.db.insert(activityLog).values({
      companyId,
      entityType: "issue",
      entityId: highRow!.id,
      actorType: "user",
      actorId: userId,
      action: "issue.updated",
      createdAt: at(40),
    });

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board",
      source: "cloud_tenant",
      userId,
      authorizingUserId: userId,
      isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);
    const filters: IssueFilters = {
      readCondition,
      listProjection: "index",
      includeRoutineExecutions: true,
    };
    const oracle = await svc.list(companyId, filters);
    const paged = await svc.list(companyId, { ...filters, limit: 10, offset: 0 });
    expect(paged.map((r) => r.id)).toEqual([highRow!.id, otherOld!.id, otherFresh!.id]);
    expect(paged.map((r) => r.id)).toEqual(oracle.map((r) => r.id));
    expect(JSON.parse(JSON.stringify(paged))).toEqual(JSON.parse(JSON.stringify(oracle)));
  });

  it("preserves complete-source candidates below the capped source watermark when only one source exceeds the cap", async () => {
    const companyId = randomUUID();
    const userId = `prio-one-cap-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "One Source Capped Co",
      issuePrefix: "ONEC",
    });

    const atHour = (hour: number, minute = 0) => new Date(Date.UTC(2026, 9, 1, hour, minute));
    const [issueA, issueB, lowNoise] = await ctx.db.insert(issues).values([
      {
        companyId,
        title: "High A",
        status: "todo",
        priority: "high",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(10),
      },
      {
        companyId,
        title: "High B boosted by comment",
        status: "todo",
        priority: "high",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(9),
      },
      {
        companyId,
        title: "Low noise",
        status: "todo",
        priority: "low",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(8),
      },
    ]).returning();

    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: issueB!.id,
      authorUserId: userId,
      body: "recent high comment",
      createdAt: atHour(11),
    });

    await ctx.db.execute(sql`
      INSERT INTO activity_log (
        id, company_id, actor_type, actor_id, action, entity_type, entity_id, created_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'user',
        ${userId},
        'issue.updated',
        'issue',
        ${lowNoise!.id},
        TIMESTAMP WITH TIME ZONE '2026-10-01T12:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 550) AS g
    `);

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board",
      source: "cloud_tenant",
      userId,
      authorizingUserId: userId,
      isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);
    const filters: IssueFilters = {
      readCondition,
      listProjection: "index",
      includeRoutineExecutions: true,
    };

    const oracle = await svc.list(companyId, filters);
    const paged = await svc.list(companyId, { ...filters, limit: 1, offset: 0 });
    expect(paged.map((r) => r.id)).toEqual([issueB!.id]);
    expect(paged.map((r) => r.id)).toEqual(oracle.slice(0, 1).map((r) => r.id));
    expect(JSON.parse(JSON.stringify(paged))).toEqual(JSON.parse(JSON.stringify(oracle.slice(0, 1))));
    expect(issueA!.id).not.toBe(paged[0]!.id);
  });

  it("preserves tied winners when verification raises the fallback cutoff above the seed cutoff", async () => {
    const companyId = randomUUID();
    const userId = `prio-tie-raise-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Raised Cutoff Tie Co",
      issuePrefix: "RCTE",
    });

    const atHour = (hour: number) => new Date(Date.UTC(2026, 9, 1, hour, 0));
    const [issueA, issueB, issueC, lowNoise] = await ctx.db.insert(issues).values([
      {
        companyId,
        title: "High A seed",
        status: "todo",
        priority: "high",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(10),
      },
      {
        companyId,
        title: "High B tied winner",
        status: "todo",
        priority: "high",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(9),
      },
      {
        companyId,
        title: "High C older updatedAt",
        status: "todo",
        priority: "high",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(8),
      },
      {
        companyId,
        title: "Low noise",
        status: "todo",
        priority: "low",
        visibility: "open",
        createdByUserId: userId,
        createdAt: atHour(0),
        updatedAt: atHour(7),
      },
    ]).returning();

    await ctx.db.insert(issueComments).values([
      {
        companyId,
        issueId: issueC!.id,
        authorUserId: userId,
        body: "comment at 12:00",
        createdAt: atHour(12),
      },
      {
        companyId,
        issueId: issueB!.id,
        authorUserId: userId,
        body: "comment at 11:00",
        createdAt: atHour(11),
      },
    ]);

    await ctx.db.insert(activityLog).values({
      companyId,
      entityType: "issue",
      entityId: issueB!.id,
      actorType: "user",
      actorId: userId,
      action: "issue.updated",
      createdAt: atHour(12),
    });

    await ctx.db.execute(sql`
      INSERT INTO activity_log (
        id, company_id, actor_type, actor_id, action, entity_type, entity_id, created_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'user',
        ${userId},
        'issue.updated',
        'issue',
        ${lowNoise!.id},
        TIMESTAMP WITH TIME ZONE '2026-10-01T13:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 550) AS g
    `);

    const readCondition = await issueReadSqlCondition(ctx.db, {
      type: "board",
      source: "cloud_tenant",
      userId,
      authorizingUserId: userId,
      isInstanceAdmin: false,
    } as never);
    const svc = issueService(ctx.db);
    const filters: IssueFilters = {
      readCondition,
      listProjection: "index",
      includeRoutineExecutions: true,
    };

    const oracle = await svc.list(companyId, filters);
    const paged = await svc.list(companyId, { ...filters, limit: 1, offset: 0 });
    expect(paged.map((r) => r.id)).toEqual([issueB!.id]);
    expect(paged.map((r) => r.id)).toEqual(oracle.slice(0, 1).map((r) => r.id));
    expect(JSON.parse(JSON.stringify(paged))).toEqual(JSON.parse(JSON.stringify(oracle.slice(0, 1))));
    expect(issueA!.id).not.toBe(paged[0]!.id);
    expect(issueC!.id).not.toBe(paged[0]!.id);
  });
});
