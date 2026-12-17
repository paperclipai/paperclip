import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  activityLog,
  agents,
  chatConversations,
  chatEndpoints,
  chatMessageLinks,
  companies,
  createDb,
  issueComments,
  issues,
  toolApplications,
  toolConnections,
} from "@paperclipai/db";
import { expect, it } from "vitest";
import { issueReadSqlCondition } from "../services/authorization.js";
import {
  PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP,
  PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP,
} from "../services/issue-participation-candidates.js";
import { issueService, type IssueFilters } from "../services/issues.js";
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";
import { describeEmbeddedPostgres, useEmbeddedPostgres } from "./helpers/route-test-harness.js";

function maxRelationScanLoops(
  node: Record<string, unknown>,
  relationName: string,
): number {
  let max =
    node["Relation Name"] === relationName
      ? Number(node["Actual Loops"] ?? 0)
      : 0;
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      max = Math.max(
        max,
        maxRelationScanLoops(child as Record<string, unknown>, relationName),
      );
    }
  }
  return max;
}

function countRelationScanNodes(
  node: Record<string, unknown>,
  relationName: string,
): number {
  let count = node["Relation Name"] === relationName ? 1 : 0;
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      count += countRelationScanNodes(
        child as Record<string, unknown>,
        relationName,
      );
    }
  }
  return count;
}

function findSubplan(
  node: Record<string, unknown>,
  name: string,
): Record<string, unknown> | null {
  if (node["Subplan Name"] === name) return node;
  if (Array.isArray(node.Plans)) {
    for (const child of node.Plans) {
      const found = findSubplan(child as Record<string, unknown>, name);
      if (found) return found;
    }
  }
  return null;
}

describeEmbeddedPostgres("touchedByUserId recent candidates SQL performance", () => {
  const ctx = useEmbeddedPostgres("touched-by-user-recent-perf-");
  const at = (minute: number) => new Date(Date.UTC(2026, 9, 1, 0, minute));

  async function recentFilters(
    userId: string,
    overrides: Partial<IssueFilters> = {},
  ): Promise<IssueFilters> {
    return {
      readCondition: await issueReadSqlCondition(ctx.db, {
        type: "board",
        source: "session",
        userId,
        authorizingUserId: userId,
      } as never),
      touchedByUserId: userId,
      listProjection: "index",
      sortField: "updated",
      sortDir: "desc",
      limit: 100,
      includeRoutineExecutions: true,
      ...overrides,
    };
  }

  async function compareScanAndParticipation(
    companyId: string,
    filters: IssueFilters,
  ) {
    const svc = issueService(ctx.db);
    const scan = await svc.list(companyId, {
      ...filters,
      touchedCandidates: "scan",
    });
    const participation = await svc.list(companyId, {
      ...filters,
      touchedCandidates: "participation",
    });
    expect(participation.map((row) => row.id)).toEqual(
      scan.map((row) => row.id),
    );
    expect(JSON.parse(JSON.stringify(participation))).toEqual(
      JSON.parse(JSON.stringify(scan)),
    );
    return participation.map((row) => row.id);
  }

  it("avoids O(N) per-issue LATERAL fallback when company-wide comments and logs exceed 2,500 after t_cutoff", async () => {
    const companyId = randomUUID();
    const userId = `recent-user-${randomUUID()}`;
    const otherUserId = `recent-other-${randomUUID()}`;

    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Recent Perf Co",
      issuePrefix: `R${companyId.slice(0, 6).toUpperCase()}`,
    });

    // 600 participated issues:
    // - top 100 (seed_top) have updatedAt in [at(500), at(599)] -> t_cutoff = at(500)
    // - remaining 500 (remaining_eligible) have updatedAt in [at(0), at(499)]
    const participatedIssues = Array.from({ length: 600 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      title: `participated-${index}`,
      status: index % 4 === 0 ? "done" : "in_progress",
      createdByUserId: userId,
      createdAt: at(0),
      updatedAt: at(index),
    }));

    // 20 non-participated issues that generate heavy company-wide activity after t_cutoff
    const noiseIssues = Array.from({ length: 20 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      title: `noise-${index}`,
      status: "in_progress",
      createdByUserId: otherUserId,
      createdAt: at(0),
      updatedAt: at(600 + index),
    }));

    await ctx.db.insert(issues).values([...participatedIssues, ...noiseIssues]);

    // Boost a few old remaining_eligible issues above t_cutoff via comments & canonical logs.
    const boostedByComment = [participatedIssues[3]!, participatedIssues[42]!];
    const boostedByLog = [participatedIssues[7]!, participatedIssues[88]!];
    const boostedByBoth = participatedIssues[15]!;
    const nonCanonicalOnly = participatedIssues[21]!;
    const oldCommentOnly = participatedIssues[29]!;

    // Seed 2,700 company-wide comments AFTER t_cutoff (on noise + seed_top issues),
    // exceeding PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP (2,500).
    const recentNoiseComments = Array.from({ length: 2700 }, (_, index) => ({
      companyId,
      issueId:
        index % 2 === 0
          ? noiseIssues[index % noiseIssues.length]!.id
          : participatedIssues[500 + (index % 100)]!.id,
      authorUserId: otherUserId,
      body: `recent company comment ${index}`,
      createdAt: at(620 + (index % 60)),
    }));

    await ctx.db.insert(issueComments).values([
      ...recentNoiseComments,
      ...boostedByComment.map((issue, idx) => ({
        companyId,
        issueId: issue.id,
        authorUserId: otherUserId,
        body: `boosted comment ${idx}`,
        createdAt: at(700 + idx * 5),
      })),
      {
        companyId,
        issueId: boostedByBoth.id,
        authorUserId: otherUserId,
        body: "boosted comment both",
        createdAt: at(715),
      },
      {
        companyId,
        issueId: oldCommentOnly.id,
        authorUserId: otherUserId,
        body: "pre-cutoff comment",
        createdAt: at(200),
      },
    ]);

    // Seed 2,700 company-wide canonical activity logs AFTER t_cutoff (on noise + seed_top issues),
    // exceeding PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP (2,500).
    const recentNoiseLogs = Array.from({ length: 2700 }, (_, index) => ({
      companyId,
      entityType: "issue",
      entityId:
        index % 2 === 0
          ? noiseIssues[index % noiseIssues.length]!.id
          : participatedIssues[500 + (index % 100)]!.id,
      actorType: "user",
      actorId: otherUserId,
      action: "issue.updated",
      createdAt: at(620 + (index % 60)),
    }));

    await ctx.db.insert(activityLog).values([
      ...recentNoiseLogs,
      ...boostedByLog.map((issue, idx) => ({
        companyId,
        entityType: "issue",
        entityId: issue.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.updated",
        createdAt: at(710 + idx * 5),
      })),
      {
        companyId,
        entityType: "issue",
        entityId: boostedByBoth.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.updated",
        createdAt: at(725),
      },
      {
        companyId,
        entityType: "issue",
        entityId: nonCanonicalOnly.id,
        actorType: "user",
        actorId: userId,
        action: "issue.read_marked",
        createdAt: at(750),
      },
    ]);

    await ctx.db.execute(sql`ANALYZE issues, issue_comments, activity_log`);

    const filters = await recentFilters(userId, { limit: 100 });
    const topIds = await compareScanAndParticipation(companyId, filters);
    expect(topIds).toHaveLength(100);
    for (const issue of [...boostedByComment, ...boostedByLog, boostedByBoth]) {
      expect(topIds).toContain(issue.id);
    }
    expect(topIds).not.toContain(nonCanonicalOnly.id);
    expect(topIds).not.toContain(oldCommentOnly.id);

    // Offset page also matches scan identically.
    await compareScanAndParticipation(
      companyId,
      await recentFilters(userId, { limit: 50, offset: 25 }),
    );

    // EXPLAIN (ANALYZE, FORMAT JSON) must prove that >2,500 company-wide comments/logs
    // do NOT flip use_recent_comments / use_recent_logs to FALSE and fall back to
    // 500 per-issue LATERAL probes on remaining_eligible.
    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const captured = await captureClientQueries(planDb, () =>
        svc.list(companyId, { ...filters, touchedCandidates: "participation" }),
      );
      const candidateQuery = captured.queries.find((q) =>
        q.query.includes("recent_company_comments AS MATERIALIZED"),
      );
      expect(candidateQuery).toBeDefined();

      const planTree = await explainGenericPlanTree(planDb, candidateQuery!);
      const maxCommentLoops = maxRelationScanLoops(planTree, "issue_comments");
      const maxLogLoops = maxRelationScanLoops(planTree, "activity_log");

      // seed_top has 100 rows (<= 100 loops). If remaining_eligible (500 rows) falls back
      // to LATERAL probes, max loops jumps to 500.
      expect(
        maxCommentLoops,
        `expected no 500-row LATERAL fallback on issue_comments, got max loops=${maxCommentLoops}`,
      ).toBeLessThanOrEqual(100);
      expect(
        maxLogLoops,
        `expected no 500-row LATERAL fallback on activity_log, got max loops=${maxLogLoops}`,
      ).toBeLessThanOrEqual(100);

      // Verify recent_comments_agg and recent_logs_agg actually populated rows (flags stayed TRUE),
      // and verify the underlying company-wide scans carry an explicit input row bound.
      expect(candidateQuery!.query).toContain(
        `LIMIT ${PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP + 1}`,
      );
      expect(candidateQuery!.query).toContain(
        `LIMIT ${PARTICIPATION_BOUNDED_CUTOFF_ROW_CAP + 1}`,
      );
      const commentsScan = findSubplan(planTree, "CTE recent_company_comments_scan");
      const logsScan = findSubplan(planTree, "CTE recent_company_logs_scan");
      expect(commentsScan).not.toBeNull();
      expect(logsScan).not.toBeNull();
      expect(Number(commentsScan!["Actual Rows"] ?? 0)).toBeGreaterThan(2500);
      expect(Number(commentsScan!["Actual Rows"] ?? 0)).toBeLessThanOrEqual(
        PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP + 1,
      );
      expect(Number(logsScan!["Actual Rows"] ?? 0)).toBeGreaterThan(2500);
      expect(Number(logsScan!["Actual Rows"] ?? 0)).toBeLessThanOrEqual(
        PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP + 1,
      );

      const commentsAgg = findSubplan(planTree, "CTE recent_comments_agg");
      const logsAgg = findSubplan(planTree, "CTE recent_logs_agg");
      expect(commentsAgg).not.toBeNull();
      expect(logsAgg).not.toBeNull();
      expect(Number(commentsAgg!["Actual Rows"] ?? 0)).toBeGreaterThan(0);
      expect(Number(logsAgg!["Actual Rows"] ?? 0)).toBeGreaterThan(0);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });

  it("preserves exact parity when eligible < limit (t_cutoff is NULL) and streamlines comment-only participation without double scanning issue_comments", async () => {
    const companyId = randomUUID();
    const userId = `small-user-${randomUUID()}`;
    const otherUserId = `small-other-${randomUUID()}`;

    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Small Eligible Co",
      issuePrefix: `S${companyId.slice(0, 6).toUpperCase()}`,
    });
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        companyId,
        name: "Helper Agent",
        adapterType: "process",
        status: "active",
      })
      .returning();

    const addIssue = async (
      title: string,
      values: Partial<typeof issues.$inferInsert> = {},
    ) => {
      const [row] = await ctx.db
        .insert(issues)
        .values({
          companyId,
          title,
          status: "todo",
          createdByUserId: otherUserId,
          createdAt: at(0),
          updatedAt: at(10),
          ...values,
        })
        .returning();
      return row!.id;
    };

    const createdIssue = await addIssue("created by me", {
      createdByUserId: userId,
      updatedAt: at(20),
    });
    const commentOnlyIssue = await addIssue("commented only by me", {
      updatedAt: at(15),
    });
    const senderSectionIssue = await addIssue("sender metadata comment only", {
      updatedAt: at(25),
    });
    const channelCommentIssue = await addIssue("sourceChannel comment only", {
      updatedAt: at(26),
    });
    const inboundChatLinkIssue = await addIssue("inbound chat link comment only", {
      updatedAt: at(27),
    });
    const agentCommentIssue = await addIssue("agent comment only", {
      updatedAt: at(28),
    });

    const [appRow] = await ctx.db
      .insert(toolApplications)
      .values({ companyId, name: "Slack", type: "chat" })
      .returning();
    const connId = randomUUID();
    await ctx.db.insert(toolConnections).values({
      id: connId,
      companyId,
      applicationId: appRow!.id,
      uid: connId,
      name: "Slack",
      transport: "chat_sdk",
      connectionPurpose: "channel",
    });
    const endpointId = randomUUID();
    const [endpoint] = await ctx.db
      .insert(chatEndpoints)
      .values({
        id: endpointId,
        companyId,
        connectionId: connId,
        provider: "slack",
        publicId: endpointId,
        assignedAgentId: agent!.id,
        status: "active",
      })
      .returning();
    const [conversation] = await ctx.db
      .insert(chatConversations)
      .values({
        companyId,
        endpointId: endpoint!.id,
        externalConversationId: "thread-1",
        externalLabel: "#general",
        issueId: inboundChatLinkIssue,
      })
      .returning();

    const [inboundComment] = await ctx.db
      .insert(issueComments)
      .values([
        {
          companyId,
          issueId: inboundChatLinkIssue,
          authorUserId: userId,
          body: "inbound mirrored reply",
          createdAt: at(50),
        },
      ])
      .returning();

    await ctx.db.insert(chatMessageLinks).values({
      companyId,
      endpointId: endpoint!.id,
      conversationId: conversation!.id,
      providerMessageId: "msg-1",
      commentId: inboundComment!.id,
      direction: "inbound",
    });

    await ctx.db.insert(issueComments).values([
      {
        companyId,
        issueId: commentOnlyIssue,
        authorUserId: userId,
        body: "direct human comment",
        createdAt: at(60),
      },
      {
        companyId,
        issueId: senderSectionIssue,
        authorUserId: userId,
        body: "mirrored provider message",
        createdAt: at(61),
        metadata: {
          sections: [
            {
              title: "Discord sender",
              rows: [
                { type: "key_value", label: "Provider ID", value: "999" },
              ],
            },
          ],
        } as never,
      },
      {
        companyId,
        issueId: channelCommentIssue,
        authorUserId: userId,
        body: "channel comment",
        createdAt: at(62),
        metadata: { sourceChannel: "slack" } as never,
      },
      {
        companyId,
        issueId: agentCommentIssue,
        authorUserId: userId,
        authorAgentId: agent!.id,
        body: "agent authored",
        createdAt: at(63),
      },
    ]);

    const filters = await recentFilters(userId, { limit: 100 });
    const ids = await compareScanAndParticipation(companyId, filters);
    expect(ids).toEqual([commentOnlyIssue, createdIssue]);
    expect(ids).not.toContain(senderSectionIssue);
    expect(ids).not.toContain(channelCommentIssue);
    expect(ids).not.toContain(inboundChatLinkIssue);
    expect(ids).not.toContain(agentCommentIssue);

    // Verify participant_ids does not perform a second issue_comments scan via comment_candidate_rows.
    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const captured = await captureClientQueries(planDb, () =>
        svc.list(companyId, { ...filters, touchedCandidates: "participation" }),
      );
      const candidateQuery = captured.queries.find((q) =>
        q.query.includes("participant_ids AS MATERIALIZED"),
      );
      expect(candidateQuery).toBeDefined();
      expect(candidateQuery!.query).not.toContain("comment_candidate_rows");

      const planTree = await explainGenericPlanTree(planDb, candidateQuery!);
      const participantCte = findSubplan(planTree, "CTE participant_ids");
      expect(participantCte).not.toBeNull();
      expect(countRelationScanNodes(participantCte!, "issue_comments")).toBe(1);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
