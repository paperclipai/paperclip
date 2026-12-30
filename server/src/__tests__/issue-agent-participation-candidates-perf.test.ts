import { randomUUID } from "node:crypto";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issues,
  projects,
} from "@paperclipai/db";
import { expect, it } from "vitest";
import { issueReadSqlCondition } from "../services/authorization.js";
import { issueService, type IssueFilters } from "../services/issues.js";
import {
  captureClientQueries,
  explainGenericPlanTree,
} from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

function collectPlanNodes(
  node: Record<string, unknown>,
  out: Array<Record<string, unknown>> = [],
): Array<Record<string, unknown>> {
  out.push(node);
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      collectPlanNodes(child as Record<string, unknown>, out);
    }
  }
  return out;
}

function sumLoopsForIndex(nodes: Array<Record<string, unknown>>, indexName: string): number {
  let total = 0;
  for (const node of nodes) {
    if (node["Index Name"] === indexName) {
      total += Number(node["Actual Loops"] ?? 0);
    }
  }
  return total;
}

describeEmbeddedPostgres("issue-agent-participation-candidates perf & parity", () => {
  const ctx = useEmbeddedPostgres("agent-participation-perf-");

  it("avoids per-issue lateral storms across mid-volume updated, priority-boundary, and >3000 datasets while preserving exact parity", async () => {
    const companyId = randomUUID();
    const userId = `perf-user-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Agent Perf Co",
      issuePrefix: `AP${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [projectA, projectB] = await ctx.db
      .insert(projects)
      .values([
        { companyId, name: "Alpha" },
        { companyId, name: "Beta" },
      ])
      .returning();

    const [targetAgent, otherAgent, ...noiseAgents] = await ctx.db
      .insert(agents)
      .values([
        { companyId, name: "Target Agent", adapterType: "process", status: "active" },
        { companyId, name: "Other Actor", adapterType: "process", status: "active" },
        ...Array.from({ length: 16 }, (_, idx) => ({
          companyId,
          name: `Noise Agent ${idx}`,
          adapterType: "process",
          status: "active",
        })),
      ])
      .returning();

    const noiseAgentIds = noiseAgents.map((a) => a.id);

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, project_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid,
              case when n % 2 = 0 then $4::uuid else $5::uuid end,
              'Assigned ' || n,
              case when n % 3 = 0 then 'in_progress' else 'done' end,
              'medium',
              $2::uuid,
              $3::uuid,
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 200) n`,
      [companyId, targetAgent!.id, otherAgent!.id, projectA!.id, projectB!.id],
    );

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, project_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid,
              case when n % 2 = 0 then $4::uuid else $5::uuid end,
              'Created ' || n,
              case when n % 3 = 0 then 'in_progress' else 'todo' end,
              'medium',
              $3::uuid,
              $2::uuid,
              '2026-01-02T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-02T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 200) n`,
      [companyId, targetAgent!.id, otherAgent!.id, projectA!.id, projectB!.id],
    );

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, project_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid,
              $3::uuid,
              'Commented ' || n,
              'todo',
              'medium',
              $2::uuid,
              $2::uuid,
              '2026-01-03T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-03T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 150) n`,
      [companyId, otherAgent!.id, projectA!.id],
    );
    await ctx.db.$client.unsafe(
      `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
       select $1::uuid, i.id, $2::uuid, 'Agent comment ' || g,
              '2026-01-03T01:00:00Z'::timestamptz + g * interval '1 second'
       from issues i
       cross join generate_series(1, 3) g
       where i.company_id = $1::uuid and i.title like 'Commented %'`,
      [companyId, targetAgent!.id],
    );

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, project_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid,
              $3::uuid,
              'Logged ' || n,
              'todo',
              'medium',
              $2::uuid,
              $2::uuid,
              '2026-01-04T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-04T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 150) n`,
      [companyId, otherAgent!.id, projectB!.id],
    );
    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', i.id::text, 'agent', $2::text, $2::uuid, 'issue.updated', '{}'::jsonb,
              '2026-01-04T01:00:00Z'::timestamptz + g * interval '1 second'
       from issues i
       cross join generate_series(1, 6) g
       where i.company_id = $1::uuid and i.title like 'Logged %'`,
      [companyId, targetAgent!.id],
    );

    const [otherActorBoostedByComment] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        projectId: projectA!.id,
        title: "Old issue boosted by another actor comment",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: targetAgent!.id,
        createdByAgentId: otherAgent!.id,
        createdAt: new Date("2025-12-01T00:00:00Z"),
        updatedAt: new Date("2025-12-01T00:00:00Z"),
      })
      .returning();
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: otherActorBoostedByComment!.id,
      authorAgentId: otherAgent!.id,
      body: "Fresh comment from another actor",
      createdAt: new Date("2026-05-01T12:00:00Z"),
    });

    const [otherActorBoostedByLog] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        projectId: projectB!.id,
        title: "Old issue boosted by another actor log",
        status: "todo",
        priority: "medium",
        assigneeAgentId: otherAgent!.id,
        createdByAgentId: targetAgent!.id,
        createdAt: new Date("2025-12-02T00:00:00Z"),
        updatedAt: new Date("2025-12-02T00:00:00Z"),
      })
      .returning();
    await ctx.db.insert(activityLog).values({
      companyId,
      entityType: "issue",
      entityId: otherActorBoostedByLog!.id,
      actorType: "agent",
      actorId: otherAgent!.id,
      agentId: otherAgent!.id,
      action: "issue.updated",
      details: {},
      createdAt: new Date("2026-05-01T13:00:00Z"),
    });

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, project_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, $3::uuid, 'Noise ' || n, 'done', 'medium',
              ($2::uuid[])[1 + ((n - 1) % cardinality($2::uuid[]))],
              ($2::uuid[])[1 + ((n - 1) % cardinality($2::uuid[]))],
              '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-02-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 3200) n`,
      [companyId, noiseAgentIds, projectA!.id],
    );

    await ctx.db.$client.unsafe(
      `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
       select $1::uuid, i.id, ($2::uuid[])[1 + ((rn - 1) % cardinality($2::uuid[]))],
              'Recent noise comment ' || rn,
              '2026-04-15T00:00:00Z'::timestamptz + rn * interval '1 second'
       from (select id, row_number() over (order by id) rn from issues where company_id = $1::uuid and title like 'Noise %') i
       where rn <= 3000`,
      [companyId, noiseAgentIds],
    );
    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', i.id::text, 'agent',
              (($2::uuid[])[1 + ((rn - 1) % cardinality($2::uuid[]))])::text,
              ($2::uuid[])[1 + ((rn - 1) % cardinality($2::uuid[]))],
              'issue.updated', '{}'::jsonb,
              '2026-04-15T00:00:00Z'::timestamptz + rn * interval '1 second'
       from (select id, row_number() over (order by id) rn from issues where company_id = $1::uuid and title like 'Noise %') i
       where rn <= 3000`,
      [companyId, noiseAgentIds],
    );

    await ctx.db.$client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log");

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = await issueReadSqlCondition(planDb, {
        type: "board",
        source: "session",
        userId,
        authorizingUserId: userId,
      } as never);
      const baseFilters: IssueFilters = {
        readCondition,
        participantAgentId: targetAgent!.id,
        listProjection: "index",
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
      };

      const fullUpdated = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        sortField: "updated",
        sortDir: "desc",
        limit: undefined,
        offset: 0,
      });
      const expectedUpdated = fullUpdated.filter((row) => !row.title.startsWith("Noise "));
      expect(expectedUpdated).toHaveLength(702);
      expect(expectedUpdated[0]!.id).toBe(otherActorBoostedByLog!.id);
      expect(expectedUpdated[1]!.id).toBe(otherActorBoostedByComment!.id);

      const { result: overviewTop5, queries: overviewQueries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          sortField: "updated",
          sortDir: "desc",
          limit: 5,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(overviewTop5))).toEqual(
        JSON.parse(JSON.stringify(expectedUpdated.slice(0, 5))),
      );

      const overviewCandidateQuery = overviewQueries.find((q) =>
        q.query.includes("agent_participant_ids AS MATERIALIZED"),
      );
      expect(overviewCandidateQuery).toBeDefined();
      expect(overviewCandidateQuery!.query).not.toMatch(/LIMIT\s+\$\d+/i);
      expect(overviewCandidateQuery!.query).not.toContain("NOT IN (SELECT s.id FROM seed_top");
      const overviewPlanNodes = collectPlanNodes(
        await explainGenericPlanTree(planDb, overviewCandidateQuery!),
      );
      expect(sumLoopsForIndex(overviewPlanNodes, "issue_comments_company_issue_created_at_idx")).toBeLessThanOrEqual(20);
      expect(sumLoopsForIndex(overviewPlanNodes, "activity_log_company_entity_created_idx")).toBeLessThanOrEqual(20);

      const filteredProject = await svc.list(companyId, {
        ...baseFilters,
        projectId: projectA!.id,
        sortField: "updated",
        sortDir: "desc",
        limit: 10,
        offset: 0,
      });
      expect(JSON.parse(JSON.stringify(filteredProject))).toEqual(
        JSON.parse(JSON.stringify(expectedUpdated.filter((r) => r.projectId === projectA!.id).slice(0, 10))),
      );

      const fullPriority = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        sortField: undefined,
        sortDir: undefined,
        limit: undefined,
        offset: 0,
      });
      const expectedPriority = fullPriority.filter((row) => !row.title.startsWith("Noise "));
      const { result: priorityPage, queries: priorityQueries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          sortField: undefined,
          sortDir: undefined,
          limit: 20,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(priorityPage))).toEqual(
        JSON.parse(JSON.stringify(expectedPriority.slice(0, 20))),
      );

      const priorityCandidateQuery = priorityQueries.find((q) =>
        q.query.includes("agent_participant_ids AS MATERIALIZED"),
      );
      expect(priorityCandidateQuery).toBeDefined();
      expect(priorityCandidateQuery!.query).not.toMatch(/LIMIT\s+\$\d+/i);
      expect(priorityCandidateQuery!.query).not.toContain("NOT IN (SELECT s.id FROM boundary_seed");
      const priorityPlanNodes = collectPlanNodes(
        await explainGenericPlanTree(planDb, priorityCandidateQuery!),
      );
      expect(sumLoopsForIndex(priorityPlanNodes, "issue_comments_company_issue_created_at_idx")).toBeLessThanOrEqual(40);
      expect(sumLoopsForIndex(priorityPlanNodes, "activity_log_company_entity_created_idx")).toBeLessThanOrEqual(40);

      const usedIndexes = new Set(
        overviewPlanNodes
          .map((node) => (typeof node["Index Name"] === "string" ? node["Index Name"] : null))
          .filter(Boolean),
      );
      expect(usedIndexes).toContain("issues_company_agent_creator_idx");
      expect(usedIndexes).toContain("issue_comments_company_agent_author_idx");
      expect(usedIndexes).toContain("activity_log_company_agent_issue_idx");
      const recursiveUnions = overviewPlanNodes.filter(
        (node) => node["Node Type"] === "Recursive Union",
      );
      const recursiveUnionIndexNames = new Set(
        recursiveUnions.flatMap((ru) =>
          collectPlanNodes(ru)
            .map((node) => (typeof node["Index Name"] === "string" ? node["Index Name"] : null))
            .filter(Boolean),
        ),
      );
      expect(recursiveUnionIndexNames).toContain("issue_comments_company_agent_author_idx");
      expect(recursiveUnionIndexNames).toContain("activity_log_company_agent_issue_idx");

      const updatedAsc = await svc.list(companyId, {
        ...baseFilters,
        sortField: "updated",
        sortDir: "asc",
        limit: 15,
        offset: 5,
      });
      expect(JSON.parse(JSON.stringify(updatedAsc))).toEqual(
        JSON.parse(JSON.stringify([...expectedUpdated].reverse().slice(5, 20))),
      );

      const unbounded = await svc.list(companyId, {
        ...baseFilters,
        sortField: "updated",
        sortDir: "desc",
        limit: undefined,
        offset: 0,
      });
      expect(JSON.parse(JSON.stringify(unbounded))).toEqual(
        JSON.parse(JSON.stringify(expectedUpdated)),
      );
    } finally {
      await planDb.$client.end();
    }
  });

  it("gates remaining_probed lateral loops when remaining_cnt exceeds 3000 while preserving cross-actor ordering parity", async () => {
    const companyId = randomUUID();
    const userId = `large-user-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Large Agent Perf Co",
      issuePrefix: `LA${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [largeAgent, otherAgent] = await ctx.db
      .insert(agents)
      .values([
        { companyId, name: "Mega Agent", adapterType: "process", status: "active" },
        { companyId, name: "Peer Actor", adapterType: "process", status: "active" },
      ])
      .returning();

    const [criticalIssue, highIssueA, highIssueB] = await ctx.db
      .insert(issues)
      .values([
        {
          companyId,
          title: "Critical higher-bucket issue",
          status: "in_progress",
          priority: "critical",
          assigneeAgentId: largeAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2026-01-01T00:00:01Z"),
          updatedAt: new Date("2026-01-01T00:00:01Z"),
        },
        {
          companyId,
          title: "High higher-bucket issue A",
          status: "todo",
          priority: "high",
          assigneeAgentId: largeAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2026-01-01T00:00:02Z"),
          updatedAt: new Date("2026-01-01T00:00:02Z"),
        },
        {
          companyId,
          title: "High higher-bucket issue B",
          status: "todo",
          priority: "high",
          assigneeAgentId: otherAgent!.id,
          createdByAgentId: largeAgent!.id,
          createdAt: new Date("2026-01-01T00:00:03Z"),
          updatedAt: new Date("2026-01-01T00:00:03Z"),
        },
      ])
      .returning();
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: highIssueA!.id,
      authorAgentId: otherAgent!.id,
      body: "Other actor comment on high issue",
      createdAt: new Date("2026-06-01T14:00:00Z"),
    });

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, 'Mega ' || n, 'done', 'medium', $2::uuid, $3::uuid,
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 3100) n`,
      [companyId, largeAgent!.id, otherAgent!.id],
    );

    const [olderBoostedByComment] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Older mega issue boosted by other actor comment",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: largeAgent!.id,
        createdByAgentId: otherAgent!.id,
        createdAt: new Date("2025-11-01T00:00:00Z"),
        updatedAt: new Date("2025-11-01T00:00:00Z"),
      })
      .returning();
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: olderBoostedByComment!.id,
      authorAgentId: otherAgent!.id,
      body: "Other actor comment pushing old issue to top",
      createdAt: new Date("2026-06-01T12:00:00Z"),
    });

    const [olderBoostedByLog] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Older mega issue boosted by other actor log",
        status: "todo",
        priority: "medium",
        assigneeAgentId: otherAgent!.id,
        createdByAgentId: largeAgent!.id,
        createdAt: new Date("2025-11-02T00:00:00Z"),
        updatedAt: new Date("2025-11-02T00:00:00Z"),
      })
      .returning();
    await ctx.db.insert(activityLog).values({
      companyId,
      entityType: "issue",
      entityId: olderBoostedByLog!.id,
      actorType: "agent",
      actorId: otherAgent!.id,
      agentId: otherAgent!.id,
      action: "issue.updated",
      details: {},
      createdAt: new Date("2026-06-01T13:00:00Z"),
    });

    await ctx.db.$client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log");

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = await issueReadSqlCondition(planDb, {
        type: "board",
        source: "session",
        userId,
        authorizingUserId: userId,
      } as never);
      const baseFilters: IssueFilters = {
        readCondition,
        participantAgentId: largeAgent!.id,
        listProjection: "index",
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
        sortField: "updated",
        sortDir: "desc",
      };

      const fullReference = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        limit: undefined,
        offset: 0,
      });
      expect(fullReference).toHaveLength(3105);
      expect(fullReference[0]!.id).toBe(highIssueA!.id);
      expect(fullReference[1]!.id).toBe(olderBoostedByLog!.id);
      expect(fullReference[2]!.id).toBe(olderBoostedByComment!.id);

      const { result: top5, queries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          limit: 5,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(top5))).toEqual(
        JSON.parse(JSON.stringify(fullReference.slice(0, 5))),
      );
      expect(queries.some((q) => q.query.includes("matched_recent AS MATERIALIZED"))).toBe(true);
      expect(queries.some((q) => q.query.includes("recent_comment_scan AS MATERIALIZED"))).toBe(true);

      const firstCandidateQuery = queries.find((q) =>
        q.query.includes("agent_participant_ids AS MATERIALIZED"),
      );
      expect(firstCandidateQuery).toBeDefined();
      const firstPlanNodes = collectPlanNodes(
        await explainGenericPlanTree(planDb, firstCandidateQuery!),
      );
      expect(sumLoopsForIndex(firstPlanNodes, "issue_comments_company_issue_created_at_idx")).toBeLessThanOrEqual(15);
      expect(sumLoopsForIndex(firstPlanNodes, "activity_log_company_entity_created_idx")).toBeLessThanOrEqual(15);

      const fullPriorityReference = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        sortField: undefined,
        sortDir: undefined,
        limit: undefined,
        offset: 0,
      });
      expect(fullPriorityReference[0]!.id).toBe(criticalIssue!.id);
      expect(fullPriorityReference[1]!.id).toBe(highIssueA!.id);
      expect(fullPriorityReference[2]!.id).toBe(highIssueB!.id);
      expect(fullPriorityReference[3]!.id).toBe(olderBoostedByLog!.id);
      expect(fullPriorityReference[4]!.id).toBe(olderBoostedByComment!.id);

      const { result: priorityTop7, queries: priorityQueries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          sortField: undefined,
          sortDir: undefined,
          limit: 7,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(priorityTop7))).toEqual(
        JSON.parse(JSON.stringify(fullPriorityReference.slice(0, 7))),
      );
      expect(priorityQueries.some((q) => q.query.includes("matched_recent AS MATERIALIZED"))).toBe(true);
      expect(priorityQueries.some((q) => q.query.includes("recent_comment_scan AS MATERIALIZED"))).toBe(true);

      const firstPriorityQuery = priorityQueries.find((q) =>
        q.query.includes("agent_participant_ids AS MATERIALIZED"),
      );
      expect(firstPriorityQuery).toBeDefined();
      const firstPriorityPlanNodes = collectPlanNodes(
        await explainGenericPlanTree(planDb, firstPriorityQuery!),
      );
      expect(sumLoopsForIndex(firstPriorityPlanNodes, "issue_comments_company_issue_created_at_idx")).toBeLessThanOrEqual(20);
      expect(sumLoopsForIndex(firstPriorityPlanNodes, "activity_log_company_entity_created_idx")).toBeLessThanOrEqual(20);

      const priorityOffsetPage = await svc.list(companyId, {
        ...baseFilters,
        sortField: undefined,
        sortDir: undefined,
        limit: 8,
        offset: 2,
      });
      expect(JSON.parse(JSON.stringify(priorityOffsetPage))).toEqual(
        JSON.parse(JSON.stringify(fullPriorityReference.slice(2, 10))),
      );

      const [noiseIssue] = await ctx.db
        .insert(issues)
        .values({
          companyId,
          title: "Unrelated high-volume noise issue",
          status: "done",
          priority: "low",
          assigneeAgentId: otherAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2026-01-01T00:00:00Z"),
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        })
        .returning();

      const [deepBoostedIssue] = await ctx.db
        .insert(issues)
        .values({
          companyId,
          title: "Old issue boosted past 10k scan slice",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: largeAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2025-10-01T00:00:00Z"),
          updatedAt: new Date("2025-10-01T00:00:00Z"),
        })
        .returning();

      await ctx.db.insert(issueComments).values({
        companyId,
        issueId: deepBoostedIssue!.id,
        authorAgentId: otherAgent!.id,
        body: "Deep slice boosted comment",
        createdAt: new Date("2026-06-02T00:00:00Z"),
      });

      await ctx.db.$client.unsafe(
        `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
         select $1::uuid, $2::uuid, $3::uuid, 'Overflow noise ' || n,
                '2026-06-03T00:00:00Z'::timestamptz + n * interval '1 second'
         from generate_series(1, 10200) n`,
        [companyId, noiseIssue!.id, otherAgent!.id],
      );
      await ctx.db.$client.unsafe("VACUUM ANALYZE issue_comments");

      const overflowFullRef = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        limit: undefined,
        offset: 0,
      });
      const expectedOverflow = overflowFullRef.filter((row) => row.id !== noiseIssue!.id);
      expect(expectedOverflow[0]!.id).toBe(deepBoostedIssue!.id);

      const { result: overflowSlice2Page, queries: overflowSlice2Queries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          limit: 5,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(overflowSlice2Page))).toEqual(
        JSON.parse(JSON.stringify(expectedOverflow.slice(0, 5))),
      );
      const slice2ScanQueries = overflowSlice2Queries.filter((q) =>
        q.query.includes("recent_comment_scan AS MATERIALIZED"),
      );
      expect(slice2ScanQueries).toHaveLength(2);
      expect(overflowSlice2Queries.some((q) => q.query.includes("remaining_eligible AS MATERIALIZED"))).toBe(true);
      expect(
        overflowSlice2Queries.filter((q) => q.query.includes("LEFT JOIN LATERAL")).length,
      ).toBe(1);

      const [topOfSlice1Issue] = await ctx.db
        .insert(issues)
        .values({
          companyId,
          title: "Old issue boosted above overflow floor",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: largeAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2025-09-01T00:00:00Z"),
          updatedAt: new Date("2025-09-01T00:00:00Z"),
        })
        .returning();
      await ctx.db.insert(issueComments).values({
        companyId,
        issueId: topOfSlice1Issue!.id,
        authorAgentId: otherAgent!.id,
        body: "Newest comment above 10k floor",
        createdAt: new Date("2026-07-01T00:00:00Z"),
      });

      const { result: earlyStopTop1, queries: earlyStopQueries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          limit: 1,
          offset: 0,
        }),
      );
      expect(earlyStopTop1).toHaveLength(1);
      expect(earlyStopTop1[0]!.id).toBe(topOfSlice1Issue!.id);
      const earlyStopScanQueries = earlyStopQueries.filter((q) =>
        q.query.includes("recent_comment_scan AS MATERIALIZED"),
      );
      expect(earlyStopScanQueries).toHaveLength(1);
    } finally {
      await planDb.$client.end();
    }
  });

  it("avoids per-issue lateral storms when remaining_cnt is 301..3000 and company recent logs exceed scan cap", async () => {
    const companyId = randomUUID();
    const userId = `mid-overflow-user-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Mid Overflow Co",
      issuePrefix: `MO${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [targetAgent, otherAgent] = await ctx.db
      .insert(agents)
      .values([
        { companyId, name: "Mid Volume Agent", adapterType: "process", status: "active" },
        { companyId, name: "Peer Actor", adapterType: "process", status: "active" },
      ])
      .returning();

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, 'Mid ' || n, 'done', 'medium', $2::uuid, $3::uuid,
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 600) n`,
      [companyId, targetAgent!.id, otherAgent!.id],
    );

    const [boostedOldIssue] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Old mid-volume issue boosted by peer comment",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: targetAgent!.id,
        createdByAgentId: otherAgent!.id,
        createdAt: new Date("2025-10-01T00:00:00Z"),
        updatedAt: new Date("2025-10-01T00:00:00Z"),
      })
      .returning();
    await ctx.db.insert(issueComments).values({
      companyId,
      issueId: boostedOldIssue!.id,
      authorAgentId: otherAgent!.id,
      body: "Peer comment above overflow",
      createdAt: new Date("2026-06-10T00:00:00Z"),
    });

    const [noiseIssue] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Noise issue flooding recent logs",
        status: "done",
        priority: "low",
        assigneeAgentId: otherAgent!.id,
        createdByAgentId: otherAgent!.id,
        createdAt: new Date("2026-01-01T00:00:00Z"),
        updatedAt: new Date("2026-01-01T00:00:00Z"),
      })
      .returning();

    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', $2::text, 'agent', $3::text, $3::uuid, 'issue.updated', '{}'::jsonb,
              '2026-06-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 10200) n`,
      [companyId, noiseIssue!.id, otherAgent!.id],
    );
    await ctx.db.$client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log");

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = await issueReadSqlCondition(planDb, {
        type: "board",
        source: "session",
        userId,
        authorizingUserId: userId,
      } as never);
      const baseFilters: IssueFilters = {
        readCondition,
        participantAgentId: targetAgent!.id,
        listProjection: "index",
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
        sortField: "updated",
        sortDir: "desc",
      };

      const fullRef = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        limit: undefined,
        offset: 0,
      });
      const expected = fullRef.filter((row) => row.id !== noiseIssue!.id);
      expect(expected[0]!.id).toBe(boostedOldIssue!.id);

      const { result: top5, queries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          limit: 5,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(top5))).toEqual(
        JSON.parse(JSON.stringify(expected.slice(0, 5))),
      );

      const candidateQuery = queries.find((q) =>
        q.query.includes("agent_participant_ids AS MATERIALIZED"),
      );
      expect(candidateQuery).toBeDefined();
      expect(candidateQuery!.query).not.toMatch(/LIMIT\s+\$\d+/i);
      // Mid-volume (remaining_cnt 301..3000) must resolve in a single candidate
      // query even when company-wide recent logs exceed the 10k scan cap,
      // without deferring to multi-round-trip adaptive slices or re-running
      // agent_participant_ids.
      expect(
        queries.filter((q) => q.query.includes("recent_comment_scan AS MATERIALIZED")),
      ).toHaveLength(0);
      expect(
        queries.filter((q) => q.query.includes("agent_participant_ids AS MATERIALIZED")),
      ).toHaveLength(1);
      const planNodes = collectPlanNodes(await explainGenericPlanTree(planDb, candidateQuery!));
      expect(sumLoopsForIndex(planNodes, "issue_comments_company_issue_created_at_idx")).toBeLessThanOrEqual(15);
      expect(sumLoopsForIndex(planNodes, "activity_log_company_entity_created_idx")).toBeLessThanOrEqual(15);

      // Also verify limit=200 (the Tasks list page size) resolves in a single
      // candidate query with exact parity under company-wide log overflow.
      const { result: top200, queries: top200Queries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          limit: 200,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(top200))).toEqual(
        JSON.parse(JSON.stringify(expected.slice(0, 200))),
      );
      expect(
        top200Queries.filter((q) => q.query.includes("recent_comment_scan AS MATERIALIZED")),
      ).toHaveLength(0);
      expect(
        top200Queries.filter((q) => q.query.includes("agent_participant_ids AS MATERIALIZED")),
      ).toHaveLength(1);
    } finally {
      await planDb.$client.end();
    }
  });

  it("keeps latest-row lateral probes for small remaining sets (<=300) when a participating issue has heavy duplicate activity", async () => {
    const companyId = randomUUID();
    const userId = `small-busy-user-${randomUUID()}`;
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Small Busy History Co",
      issuePrefix: `SB${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [targetAgent, otherAgent] = await ctx.db
      .insert(agents)
      .values([
        { companyId, name: "Small Set Agent", adapterType: "process", status: "active" },
        { companyId, name: "Busy Peer Actor", adapterType: "process", status: "active" },
      ])
      .returning();

    await ctx.db.$client.unsafe(
      `insert into issues(id, company_id, title, status, priority, assignee_agent_id, created_by_agent_id, created_at, updated_at)
       select gen_random_uuid(), $1::uuid, 'Small ' || n, 'done', 'medium', $2::uuid, $3::uuid,
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second',
              '2026-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 40) n`,
      [companyId, targetAgent!.id, otherAgent!.id],
    );

    const [busyRemainingIssue] = await ctx.db
      .insert(issues)
      .values({
        companyId,
        title: "Old participating issue with thousands of recent logs",
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: targetAgent!.id,
        createdByAgentId: otherAgent!.id,
        createdAt: new Date("2025-10-01T00:00:00Z"),
        updatedAt: new Date("2025-10-01T00:00:00Z"),
      })
      .returning();

    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', $2::text, 'agent', $3::text, $3::uuid, 'issue.updated', '{}'::jsonb,
              '2026-06-01T00:00:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 2500) n`,
      [companyId, busyRemainingIssue!.id, otherAgent!.id],
    );
    await ctx.db.$client.unsafe("VACUUM ANALYZE issues, issue_comments, activity_log");

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const readCondition = await issueReadSqlCondition(planDb, {
        type: "board",
        source: "session",
        userId,
        authorizingUserId: userId,
      } as never);
      const baseFilters: IssueFilters = {
        readCondition,
        participantAgentId: targetAgent!.id,
        listProjection: "index",
        includeRoutineExecutions: true,
        includeAgentCreatedTasks: true,
        sortField: "updated",
        sortDir: "desc",
      };

      const expected = await svc.list(companyId, {
        ...baseFilters,
        participantAgentId: undefined,
        limit: undefined,
        offset: 0,
      });
      expect(expected[0]!.id).toBe(busyRemainingIssue!.id);

      const { result: top5, queries } = await captureClientQueries(planDb, () =>
        svc.list(companyId, {
          ...baseFilters,
          limit: 5,
          offset: 0,
        }),
      );
      expect(JSON.parse(JSON.stringify(top5))).toEqual(
        JSON.parse(JSON.stringify(expected.slice(0, 5))),
      );

      const candidateQuery = queries.find((q) =>
        q.query.includes("agent_participant_ids AS MATERIALIZED"),
      );
      expect(candidateQuery).toBeDefined();
      const planNodes = collectPlanNodes(await explainGenericPlanTree(planDb, candidateQuery!));
      // For <=300 remaining issues, the latest-row LATERAL LIMIT 1 path must
      // stop after reading 1 log row for busyRemainingIssue instead of scanning
      // all 2,500 duplicate rows in remaining_logs_agg.
      const totalLogRowsRead = planNodes
        .filter((node) => node["Index Name"] === "activity_log_company_entity_created_idx")
        .reduce((sum, node) => sum + Number(node["Actual Rows"] ?? 0) * Number(node["Actual Loops"] ?? 0), 0);
      expect(totalLogRowsRead).toBeLessThan(100);
    } finally {
      await planDb.$client.end();
    }
  });
});
