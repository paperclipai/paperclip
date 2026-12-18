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
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type PlanNode = Record<string, unknown>;

function flattenPlanTree(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      flattenPlanTree(child as PlanNode, out);
    }
  }
  return out;
}

async function seedByProjectFixture(db: ReturnType<typeof createDb>, label: string) {
  const companyId = randomUUID();
  const foreignCompanyId = randomUUID();
  const agentId = randomUUID();
  const foreignAgentId = randomUUID();
  const projectA = randomUUID();
  const projectB = randomUUID();
  const foreignProject = randomUUID();
  const issueA = randomUUID();
  const issueA2 = randomUUID();
  const issueB = randomUUID();
  const issueNullProject = randomUUID();
  const foreignIssue = randomUUID();
  const suffix = companyId.replace(/-/g, "").slice(0, 5).toUpperCase();
  const foreignSuffix = foreignCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase();

  await db.insert(companies).values([
    {
      id: companyId,
      name: `${label} Co`,
      issuePrefix: `P${suffix}`,
      requireBoardApprovalForNewAgents: false,
    },
    {
      id: foreignCompanyId,
      name: `${label} Foreign Co`,
      issuePrefix: `F${foreignSuffix}`,
      requireBoardApprovalForNewAgents: false,
    },
  ]);

  await db.insert(agents).values([
    {
      id: agentId,
      companyId,
      name: "Primary Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    },
    {
      id: foreignAgentId,
      companyId: foreignCompanyId,
      name: "Foreign Agent",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    },
  ]);

  await db.insert(projects).values([
    { id: projectA, companyId, name: "Alpha Project" },
    { id: projectB, companyId, name: "Beta Project" },
    { id: foreignProject, companyId: foreignCompanyId, name: "Foreign Project" },
  ]);

  await db.insert(issues).values([
    { id: issueA, companyId, projectId: projectA, title: "Alpha issue 1", issueNumber: 1, identifier: `P${suffix}-1` },
    { id: issueA2, companyId, projectId: projectA, title: "Alpha issue 2", issueNumber: 2, identifier: `P${suffix}-2` },
    { id: issueB, companyId, projectId: projectB, title: "Beta issue", issueNumber: 3, identifier: `P${suffix}-3` },
    { id: issueNullProject, companyId, projectId: null, title: "Unassigned issue", issueNumber: 4, identifier: `P${suffix}-4` },
    { id: foreignIssue, companyId: foreignCompanyId, projectId: foreignProject, title: "Foreign issue", issueNumber: 1, identifier: `F${foreignSuffix}-1` },
  ]);

  return {
    companyId,
    foreignCompanyId,
    agentId,
    projectA,
    projectB,
    issueA,
    issueA2,
    issueB,
    issueNullProject,
    foreignIssue,
  };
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
    await db.delete(companies);
  });

  afterAll(async () => {
    if (db) await db.$client.end();
    await tempDb?.cleanup();
  });

  it("preserves all-time attribution parity and cross-company isolation for legacy fallback runs", async () => {
    const fixture = await seedByProjectFixture(db, "Parity");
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
        entityId: fixture.issueA2,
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
        entityId: fixture.foreignIssue,
        runId: foreignIssueRun,
      },
      {
        companyId: fixture.companyId,
        actorType: "agent",
        actorId: fixture.agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: fixture.issueNullProject,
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

  it("flattens run_project_links without lateral Limit or nested Subquery Scan and avoids per-row issues probes on bulk all-time legacy data", async () => {
    const fixture = await seedByProjectFixture(db, "BulkPlan");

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
          'issue.checked_out',
          'issue',
          ${fixture.issueA}::text,
          r.id,
          r.created_at
        from seeded_runs r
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
      const nodes = flattenPlanTree(planTree);
      expect(nodes.some((n) => n["Node Type"] === "Limit")).toBe(false);

      const rplNode = nodes.find((n) => n["Node Type"] === "Subquery Scan" && n["Alias"] === "rpl");
      expect(rplNode).toBeDefined();
      const rplDescendants = flattenPlanTree(rplNode!).slice(1);
      expect(rplDescendants.some((n) => n["Node Type"] === "Limit")).toBe(false);
      expect(rplDescendants.some((n) => n["Node Type"] === "Subquery Scan")).toBe(false);
      expect(
        rplDescendants.some(
          (n) =>
            n["Node Type"] === "Memoize" ||
            n["Node Type"] === "Hash Join" ||
            n["Node Type"] === "Merge Join",
        ),
      ).toBe(true);

      const issueLoops = rplDescendants
        .filter((n) => n["Relation Name"] === "issues")
        .reduce((sum, n) => sum + Number(n["Actual Loops"] ?? 0), 0);
      expect(issueLoops).toBeLessThanOrEqual(10);
    } finally {
      await planDb.$client.end();
    }
  });

  it("short-circuits activity_log and issues to zero loops on all-time windows with zero legacy runs", async () => {
    const fixture = await seedByProjectFixture(db, "ZeroLegacyAllTime");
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
      from generate_series(1, 600) g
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
      const nodes = flattenPlanTree(planTree);
      const activityNodes = nodes.filter((n) => n["Relation Name"] === "activity_log");
      expect(activityNodes.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);
      const issueNodes = nodes.filter((n) => n["Relation Name"] === "issues");
      expect(issueNodes.every((n) => Number(n["Actual Loops"] ?? 0) === 0)).toBe(true);
    } finally {
      await planDb.$client.end();
    }
  });
});
