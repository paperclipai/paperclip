import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  companies,
  createDb,
  issueComments,
  issues,
} from "@paperclipai/db";
import { expect, it } from "vitest";
import { agentParticipationIssueIdsSubquery } from "../services/issue-agent-participation-candidates.js";
import {
  compareDescUpdated,
  queryAdaptiveRecentExtraRows,
} from "../services/issue-agent-participation-recent.js";
import {
  canonicalIssueActivityLogFilter,
  supportsPgInputIsValid,
} from "../services/issue-participation-candidates.js";
import { captureClientQueries } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

describeEmbeddedPostgres("queryAdaptiveRecentExtraRows slice-budget, log-overflow, and cross-slice merge", () => {
  const ctx = useEmbeddedPostgres("agent-participation-recent-overflow-");

  it("caps keyset slices at maxSlices on sparse-noise timelines, handles log overflow, and merges same-issue activity across slices", async () => {
    const companyId = randomUUID();
    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Slice Budget Co",
      issuePrefix: `SB${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [targetAgent, otherAgent] = await ctx.db
      .insert(agents)
      .values([
        { companyId, name: "Sparse Agent", adapterType: "process", status: "active" },
        { companyId, name: "Noise Actor", adapterType: "process", status: "active" },
      ])
      .returning();

    const [noiseIssue, deepCommentIssue, deepLogIssue, splitActivityIssue] = await ctx.db
      .insert(issues)
      .values([
        {
          companyId,
          title: "Unrelated noise issue",
          status: "done",
          priority: "medium",
          assigneeAgentId: otherAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2026-01-01T00:00:00Z"),
          updatedAt: new Date("2026-01-01T00:00:00Z"),
        },
        {
          companyId,
          title: "Deep comment issue past slice budget",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: targetAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2025-12-01T00:00:00Z"),
          updatedAt: new Date("2025-12-01T00:00:00Z"),
        },
        {
          companyId,
          title: "Deep log issue past log slice budget",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: targetAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2025-12-02T00:00:00Z"),
          updatedAt: new Date("2025-12-02T00:00:00Z"),
        },
        {
          companyId,
          title: "Split activity issue across slices",
          status: "in_progress",
          priority: "medium",
          assigneeAgentId: targetAgent!.id,
          createdByAgentId: otherAgent!.id,
          createdAt: new Date("2025-12-03T00:00:00Z"),
          updatedAt: new Date("2025-12-03T00:00:00Z"),
        },
      ])
      .returning();

    const deepCommentAt = new Date("2026-05-01T00:05:00Z");
    const splitCommentAt = new Date("2026-05-01T00:06:00Z");
    const deepLogAt = new Date("2026-05-01T00:07:00Z");
    const splitLogAt = new Date("2026-05-01T02:00:00Z");

    await ctx.db.insert(issueComments).values([
      {
        companyId,
        issueId: deepCommentIssue!.id,
        authorAgentId: otherAgent!.id,
        body: "Deep comment",
        createdAt: deepCommentAt,
      },
      {
        companyId,
        issueId: splitActivityIssue!.id,
        authorAgentId: otherAgent!.id,
        body: "Older comment on split issue",
        createdAt: splitCommentAt,
      },
    ]);

    await ctx.db.$client.unsafe(
      `insert into issue_comments(company_id, issue_id, author_agent_id, body, created_at)
       select $1::uuid, $2::uuid, $3::uuid, 'Noise comment ' || n,
              '2026-05-01T00:10:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 120) n`,
      [companyId, noiseIssue!.id, otherAgent!.id],
    );

    await ctx.db.insert(activityLog).values([
      {
        companyId,
        entityType: "issue",
        entityId: deepLogIssue!.id,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: deepLogAt,
      },
      {
        companyId,
        entityType: "issue",
        entityId: splitActivityIssue!.id,
        actorType: "agent",
        actorId: otherAgent!.id,
        agentId: otherAgent!.id,
        action: "issue.updated",
        details: {},
        createdAt: splitLogAt,
      },
    ]);

    await ctx.db.$client.unsafe(
      `insert into activity_log(company_id, entity_type, entity_id, actor_type, actor_id, agent_id, action, details, created_at)
       select $1::uuid, 'issue', $2::text, 'agent', $3::text, $3::uuid, 'issue.updated', '{}'::jsonb,
              '2026-05-01T00:10:00Z'::timestamptz + n * interval '1 second'
       from generate_series(1, 120) n`,
      [companyId, noiseIssue!.id, otherAgent!.id],
    );

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const usePgInputIsValid = await supportsPgInputIsValid(planDb);
      const { result, queries } = await captureClientQueries(planDb, () =>
        queryAdaptiveRecentExtraRows(planDb, {
          companyId,
          participantAgentId: targetAgent!.id,
          agentIdsSubquery: agentParticipationIssueIdsSubquery(companyId, targetAgent!.id, usePgInputIsValid),
          baseConditions: [eq(issues.companyId, companyId)],
          canonicalLogFilter: canonicalIssueActivityLogFilter(companyId),
          usePgInputIsValid,
          tCutoffIso: "2026-05-01T00:00:00.000Z",
          seedIds: [],
          fetchLimit: 5,
          scanCap: 20,
          maxSlices: 2,
        }),
      );

      const scanQueries = queries.filter((q) => q.query.includes("recent_comment_scan AS MATERIALIZED"));
      const fallbackQueries = queries.filter((q) => q.query.includes("candidate_issues AS MATERIALIZED"));
      expect(scanQueries).toHaveLength(2);
      expect(fallbackQueries).toHaveLength(1);

      const sorted = [...result].sort(compareDescUpdated);
      expect(sorted.map((row) => row.id)).toEqual([
        splitActivityIssue!.id,
        deepLogIssue!.id,
        deepCommentIssue!.id,
      ]);

      const splitRow = sorted.find((row) => row.id === splitActivityIssue!.id)!;
      expect(splitRow.latestLogAt?.toISOString()).toBe(splitLogAt.toISOString());
      expect(splitRow.latestCommentAt?.toISOString()).toBe(splitCommentAt.toISOString());

      const deepLogRow = sorted.find((row) => row.id === deepLogIssue!.id)!;
      expect(deepLogRow.latestLogAt?.toISOString()).toBe(deepLogAt.toISOString());

      const deepCommentRow = sorted.find((row) => row.id === deepCommentIssue!.id)!;
      expect(deepCommentRow.latestCommentAt?.toISOString()).toBe(deepCommentAt.toISOString());
    } finally {
      await planDb.$client.end();
    }
  });
});
