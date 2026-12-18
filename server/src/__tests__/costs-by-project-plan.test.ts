import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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
import { captureClientQueries, explainGenericPlan } from "./helpers/query-plan.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("costService.byProject generic plan and parity", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-costs-by-project-");
    db = createDb(tempDb.connectionString);
  }, 60_000);

  afterAll(async () => {
    if (db) await db.$client.end();
    await tempDb?.cleanup();
  });

  it("joins activity_log and issues without lateral LIMIT 1 subqueries on all-time byProject and preserves attribution parity", async () => {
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
    const now = new Date("2026-06-15T12:00:00.000Z");

    await db.insert(companies).values([
      {
        id: companyId,
        name: "ByProject Plan Co",
        issuePrefix: `P${companyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
      },
      {
        id: foreignCompanyId,
        name: "ByProject Foreign Co",
        issuePrefix: `F${foreignCompanyId.replace(/-/g, "").slice(0, 5).toUpperCase()}`,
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
      { id: issueA, companyId, projectId: projectA, title: "Alpha issue 1", issueNumber: 1, identifier: "PBP-1" },
      { id: issueA2, companyId, projectId: projectA, title: "Alpha issue 2", issueNumber: 2, identifier: "PBP-2" },
      { id: issueB, companyId, projectId: projectB, title: "Beta issue", issueNumber: 3, identifier: "PBP-3" },
      { id: issueNullProject, companyId, projectId: null, title: "Unassigned issue", issueNumber: 4, identifier: "PBP-4" },
      { id: foreignIssue, companyId: foreignCompanyId, projectId: foreignProject, title: "Foreign issue", issueNumber: 1, identifier: "FBP-1" },
    ]);

    await db.execute(sql`
      with seeded_runs as (
        insert into heartbeat_runs (company_id, agent_id, status, created_at, finished_at)
        select
          ${companyId}::uuid,
          ${agentId}::uuid,
          'succeeded',
          '2026-01-01T00:00:00.000Z'::timestamptz + (g || ' minutes')::interval,
          '2026-01-01T00:01:00.000Z'::timestamptz + (g || ' minutes')::interval
        from generate_series(1, 1500) g
        returning id, created_at
      ),
      seeded_activity as (
        insert into activity_log (company_id, actor_type, actor_id, action, entity_type, entity_id, run_id, created_at)
        select
          ${companyId}::uuid,
          'agent',
          ${agentId},
          'issue.checked_out',
          'issue',
          ${issueA}::text,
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
        ${companyId}::uuid,
        ${agentId}::uuid,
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

    const sameProjectMultiIssueRun = randomUUID();
    const multiProjectRun = randomUUID();
    const foreignIssueRun = randomUUID();
    const nullProjectIssueRun = randomUUID();
    const modernNullProjectRun = randomUUID();
    const directProjectBRun = randomUUID();

    await db.insert(heartbeatRuns).values([
      { id: sameProjectMultiIssueRun, companyId, agentId, status: "succeeded" },
      { id: multiProjectRun, companyId, agentId, status: "succeeded" },
      { id: foreignIssueRun, companyId, agentId, status: "succeeded" },
      { id: nullProjectIssueRun, companyId, agentId, status: "succeeded" },
      { id: modernNullProjectRun, companyId, agentId, status: "succeeded" },
      { id: directProjectBRun, companyId, agentId, status: "succeeded" },
    ]);

    await db.insert(activityLog).values([
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueA,
        runId: sameProjectMultiIssueRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: issueA2,
        runId: sameProjectMultiIssueRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.updated",
        entityType: "issue",
        entityId: "not-a-uuid",
        runId: sameProjectMultiIssueRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueA,
        runId: multiProjectRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueB,
        runId: multiProjectRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: foreignIssue,
        runId: foreignIssueRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueNullProject,
        runId: nullProjectIssueRun,
      },
      {
        companyId,
        actorType: "agent",
        actorId: agentId,
        action: "issue.checked_out",
        entityType: "issue",
        entityId: issueA,
        runId: modernNullProjectRun,
      },
    ]);

    await db.insert(costEvents).values([
      {
        companyId,
        agentId,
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
        companyId,
        agentId,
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
        companyId,
        agentId,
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
        companyId,
        agentId,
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
        companyId,
        agentId,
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
        companyId,
        agentId,
        projectId: projectB,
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

    await db.execute(sql`analyze projects, issues, activity_log, cost_events`);

    const planDb = createDb(tempDb!.connectionString, { maxConnections: 1 });
    try {
      const capture = await captureClientQueries(planDb, () =>
        costService(planDb).byProject(companyId, { allTime: true }),
      );
      expect(capture.queries).toHaveLength(1);
      expect(capture.result).toEqual([
        {
          projectId: projectA,
          projectName: "Alpha Project",
          eventCount: 1501,
          estimatedEventCount: 0,
          unpricedEventCount: 0,
          costCents: 1525,
          costCentsExact: "1525.0000000",
          inputTokens: 15090,
          cachedInputTokens: 10,
          outputTokens: 7520,
        },
        {
          projectId: projectB,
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
      ]);

      const planNodes = await explainGenericPlan(planDb, capture.queries[0]!);
      expect(planNodes.some((n) => n.type === "Limit")).toBe(false);
      expect(planNodes.some((n) => n.type === "Hash Join" || n.type === "Merge Join")).toBe(true);
    } finally {
      await planDb.$client.end();
    }
  });
});
