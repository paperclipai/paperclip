import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  authUsers,
  companies,
  companyMemberships,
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
import { captureClientQueries, captureTransactionQueries, explainGenericPlanTree, flattenRawPlan, type CapturedQuery } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// The two report queries go out together, so their order is not fixed.
function projectRowsQuery(queries: CapturedQuery[]) {
  return queries.find((query) => query.query.includes("project_rollup"))!;
}

function apiEquivalentQuery(queries: CapturedQuery[]) {
  return queries.find((query) => query.query.includes("cost_events") && !query.query.includes("project_rollup"))!;
}

function withoutApiEquivalent<T extends { apiEquivalent?: unknown }>(rows: T[]) {
  return rows.map(({ apiEquivalent: _apiEquivalent, ...row }) => row);
}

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
    await db.delete(companyMemberships);
    await db.delete(authUsers);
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

    const result = withoutApiEquivalent(await costService(db).byProject(fixture.companyId, { allTime: true }));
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
      const capture = await captureTransactionQueries(planDb, (wrappedDb) =>
        costService(wrappedDb).byProject(fixture.companyId, { allTime: true }),
      );
      // The company check, the project rows and their API-equivalent figure.
      expect(capture.queries).toHaveLength(3);
      expect(withoutApiEquivalent(capture.result)).toEqual([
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

      const planTree = await explainGenericPlanTree(planDb, projectRowsQuery(capture.queries));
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
      const capture = await captureTransactionQueries(planDb, (wrappedDb) =>
        costService(wrappedDb).byProject(fixture.companyId, { allTime: true }),
      );
      // The company check, the project rows and their API-equivalent figure.
      expect(capture.queries).toHaveLength(3);
      expect(capture.result).toHaveLength(2);

      const planTree = await explainGenericPlanTree(planDb, projectRowsQuery(capture.queries));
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

      const apiNodes = flattenRawPlan(await explainGenericPlanTree(planDb, apiEquivalentQuery(capture.queries)));
      for (const relation of ["activity_log", "issues"]) {
        const reads = apiNodes.filter((n) => n["Relation Name"] === relation);
        expect(reads.length).toBeGreaterThan(0);
        expect(reads.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);
      }
    } finally {
      await planDb.$client.end();
    }
  });

  it("uses covering index-only scan on heartbeat_runs in costService.byUser with zero heap fetches and full attribution parity", async () => {
    const fixture = await seedByProjectCompanyFixture(db, {
      label: "ByUserCovering",
      includeForeignCompany: true,
    });
    const now = new Date("2026-06-15T12:00:00.000Z");
    const otherAgentId = randomUUID();
    await db.insert(agents).values({
      id: otherAgentId,
      companyId: fixture.companyId,
      name: "Secondary Agent",
      role: "engineer",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });

    await db.insert(authUsers).values([
      { id: "alice", name: "Alice", email: "alice@example.com", image: "https://img/alice.png", createdAt: now, updatedAt: now },
      { id: "bob", name: "Bob", email: "bob@example.com", image: null, createdAt: now, updatedAt: now },
      { id: "carol", name: "Carol", email: "carol@example.com", image: null, createdAt: now, updatedAt: now },
    ]);
    await db.insert(companyMemberships).values([
      { companyId: fixture.companyId, principalType: "user", principalId: "alice", status: "active" },
      { companyId: fixture.companyId, principalType: "user", principalId: "bob", status: "active" },
      { companyId: fixture.companyId, principalType: "user", principalId: "carol", status: "suspended" },
      { companyId: fixture.companyId, principalType: "user", principalId: "local-board", status: "active" },
    ]);

    const foreignRunId = randomUUID();
    const wrongAgentRunId = randomUUID();
    await db.insert(heartbeatRuns).values([
      {
        id: foreignRunId,
        companyId: fixture.foreignCompanyId!,
        agentId: fixture.agentId,
        status: "succeeded",
        responsibleUserId: "alice",
      },
      {
        id: wrongAgentRunId,
        companyId: fixture.companyId,
        agentId: otherAgentId,
        status: "succeeded",
        responsibleUserId: "alice",
      },
    ]);

    await db.execute(sql`
      with seeded_runs as (
        insert into heartbeat_runs (
          company_id,
          agent_id,
          status,
          responsible_user_id,
          context_snapshot,
          result_json,
          created_at,
          finished_at
        )
        select
          ${fixture.companyId}::uuid,
          ${fixture.agentId}::uuid,
          'succeeded',
          case
            when g <= 900 then 'alice'
            when g <= 1100 then 'carol'
            when g <= 1150 then 'local-board'
            else null
          end,
          jsonb_build_object(
            'padding',
            (select string_agg(md5(g::text || '-a-' || i::text), '') from generate_series(1, 24) i),
            'seq',
            g
          ),
          jsonb_build_object(
            'summary',
            (select string_agg(md5(g::text || '-b-' || i::text), '') from generate_series(1, 24) i),
            'seq',
            g
          ),
          case
            when g <= 600 then '2026-06-01T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval
            else '2026-06-10T00:00:00.000Z'::timestamptz + ((g - 600) || ' minutes')::interval
          end,
          case
            when g <= 600 then '2026-06-01T00:01:00.000Z'::timestamptz + (g || ' minutes')::interval
            else '2026-06-10T00:01:00.000Z'::timestamptz + ((g - 600) || ' minutes')::interval
          end
        from generate_series(1, 1200) g
        returning id, responsible_user_id, created_at
      )
      insert into cost_events (
        company_id,
        agent_id,
        heartbeat_run_id,
        responsible_user_id,
        usage_kind,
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
        r.id,
        null,
        'agent',
        'openai',
        'openai',
        'metered_api',
        'reported',
        'gpt-5',
        10,
        2,
        5,
        3,
        r.created_at
      from seeded_runs r
    `);

    await db.insert(costEvents).values([
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        heartbeatRunId: null,
        responsibleUserId: "bob",
        usageKind: "decision",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "estimated",
        model: "gpt-5",
        inputTokens: 40,
        cachedInputTokens: 10,
        outputTokens: 20,
        costCents: 15,
        occurredAt: new Date("2026-06-14T12:00:00.000Z"),
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        heartbeatRunId: foreignRunId,
        responsibleUserId: null,
        usageKind: "agent",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "reported",
        model: "gpt-5",
        inputTokens: 10,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 7,
        occurredAt: new Date("2026-06-14T13:00:00.000Z"),
      },
      {
        companyId: fixture.companyId,
        agentId: fixture.agentId,
        heartbeatRunId: wrongAgentRunId,
        responsibleUserId: null,
        usageKind: "agent",
        provider: "openai",
        biller: "openai",
        billingType: "metered_api",
        costStatus: "unpriced",
        model: "gpt-5",
        inputTokens: 20,
        cachedInputTokens: 0,
        outputTokens: 5,
        costCents: 0,
        occurredAt: new Date("2026-06-14T14:00:00.000Z"),
      },
    ]);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      await planDb.execute(sql`vacuum (freeze, analyze) heartbeat_runs, cost_events, company_memberships, "user"`);
      const [vmRow] = await planDb.execute<{ relpages: number; relallvisible: number; server_version_num: number }>(
        sql`select relpages::int as relpages, relallvisible::int as relallvisible, current_setting('server_version_num')::int as server_version_num from pg_class where oid = 'heartbeat_runs'::regclass`,
      );
      expect(vmRow).toBeDefined();
      expect(Number(vmRow?.relpages)).toBeGreaterThan(0);
      const allPagesVisible = Number(vmRow!.relallvisible) >= Number(vmRow!.relpages);
      if (!allPagesVisible && Number(vmRow!.server_version_num) >= 180000) {
        await planDb.execute(
          sql`select pg_restore_relation_stats(
            'schemaname', current_schema()::text,
            'relname', 'heartbeat_runs'::text,
            'version', ${Number(vmRow!.server_version_num)}::int,
            'relallvisible', ${Number(vmRow!.relpages)}::int
          )`,
        );
      }

      const allTimeCapture = await captureClientQueries(planDb, () =>
        costService(planDb).byUser(fixture.companyId, { allTime: true }),
      );
      expect(allTimeCapture.queries).toHaveLength(1);
      expect(allTimeCapture.result.activeUserCount).toBe(2);
      expect(allTimeCapture.result.rows).toEqual([
        {
          userId: "alice",
          userName: "Alice",
          userImage: "https://img/alice.png",
          eventCount: 900,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 2700,
          costCentsExact: "2700.0000000",
          inputTokens: 7200,
          cachedInputTokens: 1800,
          outputTokens: 4500,
          runCount: 900,
        },
        {
          userId: "carol",
          userName: "Carol",
          userImage: null,
          eventCount: 200,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 600,
          costCentsExact: "600.0000000",
          inputTokens: 1600,
          cachedInputTokens: 400,
          outputTokens: 1000,
          runCount: 200,
        },
        {
          userId: null,
          userName: null,
          userImage: null,
          eventCount: 102,
          estimatedEventCount: 0,
          unpricedEventCount: 1,
          costCents: 307,
          costCentsExact: "307.0000000",
          inputTokens: 830,
          cachedInputTokens: 200,
          outputTokens: 510,
          runCount: 100,
        },
        {
          userId: "bob",
          userName: "Bob",
          userImage: null,
          eventCount: 1,
          estimatedEventCount: 1,
          unpricedEventCount: 0,
          costCents: 15,
          costCentsExact: "15.0000000",
          inputTokens: 30,
          cachedInputTokens: 10,
          outputTokens: 20,
          runCount: 0,
        },
      ]);

      const allTimePlan = flattenRawPlan(await explainGenericPlanTree(planDb, allTimeCapture.queries[0]!));
      const allTimeHrNodes = allTimePlan.filter((n) => n["Relation Name"] === "heartbeat_runs");
      expect(allTimeHrNodes.length).toBeGreaterThan(0);
      expect(
        allTimeHrNodes.reduce(
          (sum, n) => sum + Number(n["Actual Rows"] ?? 0) * Math.max(1, Number(n["Actual Loops"] ?? 1)),
          0,
        ),
      ).toBeGreaterThan(0);
      expect(
        allTimeHrNodes.every(
          (n) =>
            n["Node Type"] === "Index Only Scan" &&
            n["Index Name"] === "heartbeat_runs_company_id_agent_responsible_user_idx" &&
            (allPagesVisible ? Number(n["Heap Fetches"] ?? 0) === 0 : Number(n["Heap Fetches"] ?? 0) >= 0),
        ),
        JSON.stringify({ vmRow, allTimeHrNodes }),
      ).toBe(true);

      const sevenDayCapture = await captureClientQueries(planDb, () =>
        costService(planDb).byUser(fixture.companyId, {
          from: new Date("2026-06-08T12:00:00.000Z"),
          to: now,
        }),
      );
      expect(sevenDayCapture.queries).toHaveLength(1);
      expect(sevenDayCapture.result.activeUserCount).toBe(2);
      expect(sevenDayCapture.result.rows).toEqual([
        {
          userId: "alice",
          userName: "Alice",
          userImage: "https://img/alice.png",
          eventCount: 300,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 900,
          costCentsExact: "900.0000000",
          inputTokens: 2400,
          cachedInputTokens: 600,
          outputTokens: 1500,
          runCount: 300,
        },
        {
          userId: "carol",
          userName: "Carol",
          userImage: null,
          eventCount: 200,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 600,
          costCentsExact: "600.0000000",
          inputTokens: 1600,
          cachedInputTokens: 400,
          outputTokens: 1000,
          runCount: 200,
        },
        {
          userId: null,
          userName: null,
          userImage: null,
          eventCount: 102,
          estimatedEventCount: 0,
          unpricedEventCount: 1,
          costCents: 307,
          costCentsExact: "307.0000000",
          inputTokens: 830,
          cachedInputTokens: 200,
          outputTokens: 510,
          runCount: 100,
        },
        {
          userId: "bob",
          userName: "Bob",
          userImage: null,
          eventCount: 1,
          estimatedEventCount: 1,
          unpricedEventCount: 0,
          costCents: 15,
          costCentsExact: "15.0000000",
          inputTokens: 30,
          cachedInputTokens: 10,
          outputTokens: 20,
          runCount: 0,
        },
      ]);
      const sevenDayPlan = flattenRawPlan(await explainGenericPlanTree(planDb, sevenDayCapture.queries[0]!));
      const sevenDayHrNodes = sevenDayPlan.filter((n) => n["Relation Name"] === "heartbeat_runs");
      expect(sevenDayHrNodes.length).toBeGreaterThan(0);
      expect(
        sevenDayHrNodes.reduce(
          (sum, n) => sum + Number(n["Actual Rows"] ?? 0) * Math.max(1, Number(n["Actual Loops"] ?? 1)),
          0,
        ),
      ).toBeGreaterThan(0);
      expect(
        sevenDayHrNodes.every(
          (n) =>
            n["Node Type"] === "Index Only Scan" &&
            n["Index Name"] === "heartbeat_runs_company_id_agent_responsible_user_idx" &&
            (allPagesVisible ? Number(n["Heap Fetches"] ?? 0) === 0 : Number(n["Heap Fetches"] ?? 0) >= 0),
        ),
        JSON.stringify({ vmRow, sevenDayHrNodes }),
      ).toBe(true);
    } finally {
      await planDb.$client.end();
    }
  });
});
