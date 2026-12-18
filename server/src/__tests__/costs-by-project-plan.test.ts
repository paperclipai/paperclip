import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  costEvents,
  createDb,
  heartbeatRuns,
  issues,
  projects,
} from "@paperclipai/db";
import { costService } from "../services/costs.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedByProjectCompanyFixture } from "./helpers/costs-by-project-fixture.js";
import { captureClientQueries, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("costService.byProject generic plan and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-by-project-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterEach(async () => {
    await db.delete(costEvents);
    await db.delete(activityLog);
    await db.delete(heartbeatRuns);
    await db.delete(issues);
    await db.delete(projects);
    await db.delete(agents);
    await db.delete(companies);
  });

  afterAll(async () => {
    if (db) await db.$client.end();
    await tempDb?.cleanup();
  });

  it("preserves all-time attribution parity and cross-company isolation for legacy fallback runs", async () => {
    const fixture = await seedByProjectCompanyFixture(db, {
      label: "Parity",
      includeForeignCompany: true,
      includeExtraIssues: true,
    });
    const now = new Date("2026-06-15T12:00:00.000Z");

    const sameProjectMultiIssueRun = randomUUID();
    const multiProjectRun = randomUUID();
    const foreignIssueRun = randomUUID();
    const nullProjectIssueRun = randomUUID();
    const modernNullProjectRun = randomUUID();
    const directProjectBRun = randomUUID();

    await db.insert(heartbeatRuns).values([
      { id: sameProjectMultiIssueRun, companyId: fixture.companyId, agentId: fixture.agentId, status: "succeeded" },
      { id: multiProjectRun, companyId: fixture.companyId, agentId: fixture.agentId, status: "succeeded" },
      { id: foreignIssueRun, companyId: fixture.companyId, agentId: fixture.agentId, status: "succeeded" },
      { id: nullProjectIssueRun, companyId: fixture.companyId, agentId: fixture.agentId, status: "succeeded" },
      { id: modernNullProjectRun, companyId: fixture.companyId, agentId: fixture.agentId, status: "succeeded" },
      { id: directProjectBRun, companyId: fixture.companyId, agentId: fixture.agentId, status: "succeeded" },
    ]);

    await db.insert(activityLog).values([
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.issueA,
        runId: sameProjectMultiIssueRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: fixture.issueA2!,
        runId: sameProjectMultiIssueRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: "not-a-uuid",
        runId: sameProjectMultiIssueRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.issueA,
        runId: multiProjectRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.issueB,
        runId: multiProjectRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.foreignIssue!,
        runId: foreignIssueRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.issueNullProject!,
        runId: nullProjectIssueRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.issueA,
        runId: modernNullProjectRun,
      },
    ]);

    await db.insert(costEvents).values([
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        projectId: null,
        heartbeatRunId: sameProjectMultiIssueRun,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 100,
        cachedInputTokens: 10,
        outputTokens: 20,
        costCents: 25,
        occurredAt: now,
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        projectId: null,
        heartbeatRunId: multiProjectRun,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 30,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 0,
        occurredAt: now,
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        projectId: null,
        heartbeatRunId: foreignIssueRun,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 40,
        cachedInputTokens: 0,
        outputTokens: 10,
        costCents: 17,
        occurredAt: now,
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        projectId: null,
        heartbeatRunId: nullProjectIssueRun,
        receiptHash: null,
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 20,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 13,
        occurredAt: now,
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        projectId: null,
        heartbeatRunId: modernNullProjectRun,
        receiptHash: "modern-null-project",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "gpt-5",
        inputTokens: 50,
        cachedInputTokens: 5,
        outputTokens: 15,
        costCents: 19,
        occurredAt: now,
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        projectId: fixture.projectB,
        heartbeatRunId: directProjectBRun,
        receiptHash: "direct-project-b",
        provider: "anthropic",
        biller: "anthropic",
        billingType: "metered_api",
        costStatus: "reported",
        model: "claude-sonnet-4",
        inputTokens: 80,
        cachedInputTokens: 20,
        outputTokens: 25,
        costCents: 90,
        occurredAt: now,
      },
    ]);

    const result = await costService(db).byProject(fixture.companyId, { allTime: true });
    expect(result).toEqual([
      {
        projectId: fixture.projectB,
        projectName: "Beta Project",
        eventCount: 1,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
        costCents: 90,
        costCentsExact: "90.0000000",
        inputTokens: 80,
        cachedInputTokens: 20,
        outputTokens: 25,
      },
      {
        projectId: null,
        projectName: null,
        eventCount: 4,
        estimatedEventCount: 1,
        unpricedEventCount: 1,
        costCents: 49,
        costCentsExact: "49.0000000",
        inputTokens: 140,
        cachedInputTokens: 5,
        outputTokens: 35,
      },
      {
        projectId: fixture.projectA,
        projectName: "Alpha Project",
        eventCount: 1,
        estimatedEventCount: 0,
        unpricedEventCount: 0,
        costCents: 25,
        costCentsExact: "25.0000000",
        inputTokens: 90,
        cachedInputTokens: 10,
        outputTokens: 20,
      },
    ]);
  });

  it("flattens run_project_links without lateral Limit or nested Subquery Scan on bulk all-time legacy data", async () => {
    const fixture = await seedByProjectCompanyFixture(db, { label: "BulkPlan" });

    await db.execute(sql`
      insert into issues (company_id, project_id, title, issue_number, identifier)
      select
        ${fixture.companyId}::uuid,
        ${fixture.projectA}::uuid,
        'Bulk filler issue ' || g::text,
        g + 10,
        'BLK-' || (g + 10)::text
      from generate_series(1, 500) g
    `);

    await db.execute(sql`
      with seeded_runs as (
        insert into heartbeat_runs (company_id, agent_id, status, created_at, finished_at)
        select
          ${fixture.companyId}::uuid,
          ${fixture.agentId}::uuid,
          'succeeded',
          '2026-01-01T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval,
          '2026-01-01T00:01:00.000Z'::timestamptz + (g || ' minutes')::interval
        from generate_series(1, 1500) g
        returning id, created_at
      ),
      seeded_activity as (
        insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, created_at)
        select
          ${fixture.companyId}::uuid,
          'agent',
          ${fixture.agentId},
          a.action,
          'issue',
          ${fixture.issueA}::text,
          r.id,
          r.created_at
        from seeded_runs r
        cross join (values ('issue.checked_out'), ('issue.updated')) as a(action)
      )
      insert into cost_events (
        company_id,
        agent_id,
        project_id,
        heartbeat_run_id,
        receipt_hash,
        provider,
        biller,
        billing_type,
        cost_status,
        model,
        input_tokens,
        cached_input_tokens,
        output_tokens,
        cost_cents,
        occurred_at
      )
      select
        ${fixture.companyId}::uuid,
        ${fixture.agentId}::uuid,
        null,
        r.id,
        null,
        'openai',
        'openai',
        'metered_api',
        'reported',
        'gpt-5',
        10,
        0,
        5,
        1,
        r.created_at
      from seeded_runs r
    `);

    await db.execute(sql`analyze projects, issues, activity_log, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const capture = await captureClientQueries(planDb, () =>
        costService(planDb).byProject(fixture.companyId, { allTime: true }),
      );
      expect(capture.queries).toHaveLength(1);
      expect(capture.result).toEqual([
        {
          projectId: fixture.projectA,
          projectName: "Alpha Project",
          eventCount: 1500,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 1500,
          costCentsExact: "1500.0000000",
          inputTokens: 15000,
          cachedInputTokens: 0,
          outputTokens: 7500,
        },
      ]);

      const planTree = await explainGenericPlanTree(planDb, capture.queries[0]!);
      const nodes = flattenRawPlan(planTree);
      expect(nodes.some((n) => n["Node Type"] === "Limit")).toBe(false);

      const rplNode = nodes.find((n) => n["Node Type"] === "Subquery Scan" && n["Alias"] === "rpl");
      expect(rplNode).toBeDefined();
      const rplDescendants = flattenRawPlan(rplNode!).slice(1);
      expect(rplDescendants.some((n) => n["Node Type"] === "Limit")).toBe(false);
      expect(rplDescendants.some((n) => n["Node Type"] === "Subquery Scan")).toBe(false);
      expect(
        rplDescendants.some((n) => n["Node Type"] === "Result" && typeof n["One-Time Filter"] === "string"),
      ).toBe(true);
      expect(
        rplDescendants.some(
          (n) =>
            n["Node Type"] === "Memoize" ||
            n["Node Type"] === "Hash Join" ||
            n["Node Type"] === "Merge Join",
        ),
      ).toBe(true);
      const issueNodes = rplDescendants.filter((n) => n["Relation Name"] === "issues");
      expect(issueNodes.length).toBeGreaterThan(0);
      const issueLoops = issueNodes.reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      expect(issueLoops).toBeLessThanOrEqual(10);
    } finally {
      await planDb.$client.end();
    }
  });

  it("gates activity_log and issues behind a one-time filter with zero loops on large all-time windows with zero legacy runs", async () => {
    const fixture = await seedByProjectCompanyFixture(db, { label: "ZeroLegacyAllTime" });
    await db.execute(sql`
      insert into issues (company_id, project_id, title, issue_number, identifier)
      select
        ${fixture.companyId}::uuid,
        ${fixture.projectA}::uuid,
        'Zero legacy filler issue ' || g::text,
        g + 10,
        'ZLF-' || (g + 10)::text
      from generate_series(1, 300) g
    `);
    const modernRunId = randomUUID();

    await db.insert(heartbeatRuns).values({
      id: modernRunId,
      companyId: fixture.companyId,
      agentId: fixture.agentId,
      status: "succeeded",
    });

    await db.execute(sql`
      insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, created_at)
      select
        ${fixture.companyId}::uuid,
        'agent',
        ${fixture.agentId},
        'issue.updated',
        'issue',
        ${fixture.issueA}::text,
        ${modernRunId}::uuid,
        '2026-01-01T00:00:00.000Z'::timestamptz + (g || ' seconds')::interval
      from generate_series(1, 2000) g
    `);

    await db.execute(sql`
      insert into cost_events (
        company_id,
        agent_id,
        project_id,
        heartbeat_run_id,
        receipt_hash,
        provider,
        biller,
        billing_type,
        cost_status,
        model,
        input_tokens,
        cached_input_tokens,
        output_tokens,
        cost_cents,
        occurred_at
      )
      select
        ${fixture.companyId}::uuid,
        ${fixture.agentId}::uuid,
        case when g % 2 = 0 then ${fixture.projectA}::uuid else null end,
        ${modernRunId}::uuid,
        'alltime-modern-' || g::text,
        'openai',
        'openai',
        'metered_api',
        'reported',
        'gpt-5',
        10,
        0,
        5,
        2,
        '2026-06-01T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval
      from generate_series(1, 2000) g
    `);

    await db.execute(sql`analyze projects, issues, activity_log, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const capture = await captureClientQueries(planDb, () =>
        costService(planDb).byProject(fixture.companyId, { allTime: true }),
      );
      expect(capture.queries).toHaveLength(1);
      expect(capture.result).toHaveLength(2);

      const planTree = await explainGenericPlanTree(planDb, capture.queries[0]!);
      const nodes = flattenRawPlan(planTree);
      expect(
        nodes.some((n) => n["Node Type"] === "Result" && typeof n["One-Time Filter"] === "string"),
      ).toBe(true);
      const activityNodes = nodes.filter((n) => n["Relation Name"] === "activity_log");
      expect(activityNodes.length).toBeGreaterThan(0);
      expect(activityNodes.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);
      const issueNodes = nodes.filter((n) => n["Relation Name"] === "issues");
      expect(issueNodes.length).toBeGreaterThan(0);
      expect(issueNodes.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);
    } finally {
      await planDb.$client.end();
    }
  });
});
