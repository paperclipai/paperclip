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
import { selectPriorityCandidatePage } from "../services/issue-updated-candidates.js";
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

  it("avoids unbounded company-wide activity and TOAST scans in priority and updated candidate selection when remaining bucket rows fit adaptive probing", async () => {
    const companyId = randomUUID();
    const userId = `prio-toast-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Priority Cutoff Toast Guard",
      issuePrefix: `PT${companyId.slice(0, 5).toUpperCase()}`,
    });

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority, scope, visibility,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        CASE WHEN g <= 240 THEN 'Review #' || g ELSE 'Closed #' || g END,
        CASE WHEN g <= 240 THEN 'in_review' ELSE 'done' END,
        CASE
          WHEN g <= 20 THEN 'critical'
          WHEN g <= 60 THEN 'high'
          WHEN g <= 240 THEN 'medium'
          ELSE 'low'
        END,
        'board',
        'open',
        ${userId},
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute'),
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 minute')
      FROM generate_series(1, 2740) AS g
    `);

    const oldestMediumReviews = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId} AND ${issues.status} = 'in_review' AND ${issues.priority} = 'medium'`)
      .orderBy(issues.updatedAt)
      .limit(10);
    const boostedByCommentId = oldestMediumReviews[0]!.id;
    const boostedByLogId = oldestMediumReviews[1]!.id;
    const autoReadCleanupOnlyId = oldestMediumReviews[2]!.id;
    const mixedRecoveryAndUpdateId = oldestMediumReviews[3]!.id;

    const [noiseClosedIssue] = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId} AND ${issues.status} = 'done'`)
      .limit(1);

    const toastBlob = Array.from(
      { length: 3_000 },
      (_, i) => ((i * 2654435761) >>> 0).toString(16).padStart(8, "0"),
    ).join("");

    await ctx.db.execute(sql`
      INSERT INTO issue_comments (
        id, company_id, issue_id, author_user_id, author_type, body, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        ${noiseClosedIssue!.id}::uuid,
        ${userId},
        'user',
        'closed-comment-' || g,
        TIMESTAMP WITH TIME ZONE '2026-10-10T00:00:00Z' + (g * interval '1 second'),
        TIMESTAMP WITH TIME ZONE '2026-10-10T00:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 1200) AS g
    `);
    await ctx.db.execute(sql`
      INSERT INTO activity_log (
        id, company_id, entity_type, entity_id, actor_type, actor_id, action, details, created_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'issue',
        ${noiseClosedIssue!.id}::text,
        'system',
        'system',
        CASE WHEN g % 2 = 0 THEN 'issue.recovery_action_resolved' ELSE 'issue.updated' END,
        jsonb_build_object('source', 'worker_reconcile', 'blob', ${toastBlob}::text),
        TIMESTAMP WITH TIME ZONE '2026-10-10T00:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 1800) AS g
    `);

    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: boostedByCommentId,
      authorUserId: userId,
      authorType: "user",
      body: "boost older medium review by comment",
      createdAt: new Date("2026-10-09T12:00:00Z"),
    });
    await ctx.db.insert(activityLog).values([
      {
        companyId,
        entityType: "issue",
        entityId: boostedByLogId,
        actorType: "user",
        actorId: userId,
        action: "issue.updated",
        createdAt: new Date("2026-10-09T11:00:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: autoReadCleanupOnlyId,
        actorType: "user",
        actorId: userId,
        action: "issue.recovery_action_resolved",
        details: { source: "source_revalidation", trigger: "read_projection", blob: toastBlob },
        createdAt: new Date("2026-10-11T12:00:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: mixedRecoveryAndUpdateId,
        actorType: "user",
        actorId: userId,
        action: "issue.updated",
        createdAt: new Date("2026-10-09T10:30:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: mixedRecoveryAndUpdateId,
        actorType: "user",
        actorId: userId,
        action: "issue.recovery_action_resolved",
        details: { source: "source_revalidation", trigger: "read_projection", blob: toastBlob },
        createdAt: new Date("2026-10-11T13:00:00Z"),
      },
    ]);

    await ctx.db.execute(sql`VACUUM ANALYZE issues, issue_comments, activity_log`);

    const readCondition = sql<boolean>`true`;
    const svc = issueService(ctx.db);
    const baseFilters: IssueFilters = {
      readCondition,
      status: "in_review",
      listProjection: "index",
      includeRoutineExecutions: true,
    };

    const fullPriorityReference = await svc.list(companyId, baseFilters);
    const fullUpdatedReference = await svc.list(companyId, {
      ...baseFilters,
      sortField: "updated",
      sortDir: "desc",
    });
    const unfilteredUpdatedReference = await svc.list(companyId, {
      readCondition,
      listProjection: "index",
      includeRoutineExecutions: true,
      sortField: "updated",
      sortDir: "desc",
    });

    const sumQueryBuffers = async (
      planDb: ReturnType<typeof createDb>,
      queries: Array<{ query: string; params: unknown[] }>,
      forceGeneric: boolean,
    ) => {
      let total = 0;
      for (const q of queries) {
        const plan = forceGeneric
          ? await explainGenericPlanTree(planDb, q)
          : await planDb.$client.begin(async (tx) => {
              await tx.unsafe("SET LOCAL plan_cache_mode = auto");
              const rows = (await tx.unsafe(
                `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${q.query}`,
                q.params as never[],
              )) as Array<{ "QUERY PLAN": Array<{ Plan?: Record<string, unknown> }> }>;
              return rows[0]?.["QUERY PLAN"]?.[0]?.Plan ?? {};
            });
        total += Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
      }
      return total;
    };

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const priorityRun = await captureClientQueries(planDb, () =>
        selectPriorityCandidatePage(planDb, {
          companyId,
          baseConditions: [
            sql`${issues.companyId} = ${companyId}`,
            sql`${issues.status} = 'in_review'`,
          ],
          limit: 200,
          offset: 0,
        }),
      );
      const priorityCandidateQueries = priorityRun.queries.filter(
        (q) => q.query.includes("seed_top") || q.query.includes("matched_extra") || q.query.includes("recent_log_issues"),
      );
      expect(priorityCandidateQueries).toHaveLength(1);
      expect(priorityRun.result.map((r) => r.id)).toEqual(fullPriorityReference.slice(0, 200).map((r) => r.id));
      expect(priorityRun.result.map((r) => r.id)).toContain(boostedByCommentId);
      expect(priorityRun.result.map((r) => r.id)).toContain(boostedByLogId);
      expect(priorityRun.result.map((r) => r.id)).toContain(mixedRecoveryAndUpdateId);
      expect(priorityRun.result.map((r) => r.id)).not.toContain(autoReadCleanupOnlyId);

      const priorityList = await issueService(planDb).list(companyId, { ...baseFilters, limit: 200, offset: 0 });
      expect(JSON.parse(JSON.stringify(priorityList))).toEqual(
        JSON.parse(JSON.stringify(fullPriorityReference.slice(0, 200))),
      );

      const updatedRun = await captureClientQueries(planDb, () =>
        issueService(planDb).list(companyId, {
          ...baseFilters,
          sortField: "updated",
          sortDir: "desc",
          limit: 50,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(updatedRun.result))).toEqual(
        JSON.parse(JSON.stringify(fullUpdatedReference.slice(0, 50))),
      );

      const unfilteredUpdatedRun = await captureClientQueries(planDb, () =>
        issueService(planDb).list(companyId, {
          readCondition,
          listProjection: "index",
          includeRoutineExecutions: true,
          sortField: "updated",
          sortDir: "desc",
          limit: 50,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(unfilteredUpdatedRun.result))).toEqual(
        JSON.parse(JSON.stringify(unfilteredUpdatedReference.slice(0, 50))),
      );

      expect(priorityRun.queries.some((q) => q.query.includes("recent_log_issues AS MATERIALIZED"))).toBe(false);
      expect(priorityRun.queries.some((q) => q.query.includes("recent_comment_issues AS MATERIALIZED"))).toBe(false);
      expect(updatedRun.queries.some((q) => q.query.includes("recent_log_issues AS MATERIALIZED"))).toBe(false);

      const priorityAutoBuffers = await sumQueryBuffers(planDb, priorityRun.queries, false);
      const priorityGenericBuffers = await sumQueryBuffers(planDb, priorityRun.queries, true);
      const updatedCandidateQueries = updatedRun.queries.filter((q) => q.query.includes("seed_top AS MATERIALIZED"));
      expect(updatedCandidateQueries).toHaveLength(1);
      const updatedAutoBuffers = await sumQueryBuffers(planDb, updatedCandidateQueries, false);
      const updatedGenericBuffers = await sumQueryBuffers(planDb, updatedCandidateQueries, true);
      const unfilteredDeltaQueries = unfilteredUpdatedRun.queries.filter((q) =>
        q.query.includes("recent_log_issues AS MATERIALIZED"),
      );
      expect(unfilteredDeltaQueries).toHaveLength(1);
      const unfilteredDeltaGenericBuffers = await sumQueryBuffers(planDb, unfilteredDeltaQueries, true);

      const controlBuffers = await sumQueryBuffers(
        planDb,
        [
          {
            query: `SELECT entity_id, MAX(created_at) FROM activity_log WHERE company_id = $1 AND entity_type = 'issue' AND NOT (action = 'issue.recovery_action_resolved' AND COALESCE(details->>'source', '') = 'source_revalidation') AND created_at > '2026-10-01T00:00:00Z'::timestamptz GROUP BY entity_id`,
            params: [companyId],
          },
        ],
        true,
      );
      expect(controlBuffers).toBeGreaterThan(3_000);
      expect(priorityAutoBuffers).toBeLessThan(controlBuffers / 3);
      expect(priorityGenericBuffers).toBeLessThan(controlBuffers / 3);
      expect(updatedAutoBuffers).toBeLessThan(controlBuffers / 3);
      expect(updatedGenericBuffers).toBeLessThan(controlBuffers / 3);
      expect(unfilteredDeltaGenericBuffers).toBeLessThan(controlBuffers / 2);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("does not drop real activity behind excluded recovery cleanup logs when remaining bucket exceeds 3,000 rows", async () => {
    const companyId = randomUUID();
    const userId = `prio-overflow-rec-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Priority Overflow Recovery Guard",
      issuePrefix: `PR${companyId.slice(0, 5).toUpperCase()}`,
    });

    await ctx.db.execute(sql`
      INSERT INTO issues (
        id, company_id, title, status, priority, scope, visibility,
        created_by_user_id, created_at, updated_at
      )
      SELECT
        gen_random_uuid(),
        ${companyId}::uuid,
        'Overflow #' || g,
        'todo',
        'critical',
        'board',
        'open',
        ${userId},
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 second'),
        TIMESTAMP WITH TIME ZONE '2026-10-01T00:00:00Z' + (g * interval '1 second')
      FROM generate_series(1, 3050) AS g
    `);

    const oldestTwo = await ctx.db
      .select({ id: issues.id })
      .from(issues)
      .where(sql`${issues.companyId} = ${companyId}`)
      .orderBy(issues.updatedAt)
      .limit(2);
    const cleanupOnlyId = oldestTwo[0]!.id;
    const realActivityId = oldestTwo[1]!.id;

    await ctx.db.insert(activityLog).values([
      {
        companyId,
        entityType: "issue",
        entityId: cleanupOnlyId,
        actorType: "user",
        actorId: userId,
        action: "issue.recovery_action_resolved",
        details: { source: "source_revalidation", trigger: "read_projection" },
        createdAt: new Date("2026-10-12T13:00:00Z"),
      },
      {
        companyId,
        entityType: "issue",
        entityId: realActivityId,
        actorType: "user",
        actorId: userId,
        action: "issue.updated",
        createdAt: new Date("2026-10-12T12:00:00Z"),
      },
    ]);

    const topOne = await selectPriorityCandidatePage(ctx.db, {
      companyId,
      baseConditions: [sql`${issues.companyId} = ${companyId}`],
      limit: 1,
      offset: 0,
    });
    expect(topOne.map((row) => row.id)).toEqual([realActivityId]);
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
