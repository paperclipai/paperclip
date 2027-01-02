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

const TOAST_VOCAB = [
  "alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel",
  "india", "juliet", "kilo", "lima", "mike", "november", "oscar", "papa",
  "quebec", "romeo", "sierra", "tango", "uniform", "victor", "whiskey", "xray",
  "yankee", "zulu", "worker", "queue", "stream", "buffer", "socket", "router",
];

function makeIncompressibleToastText(seed: number, wordCount = 900): string {
  let state = (seed * 2654435761 + 1013904223) >>> 0;
  const words = new Array<string>(wordCount);
  for (let i = 0; i < wordCount; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    words[i] = `${TOAST_VOCAB[state % TOAST_VOCAB.length]!}${(state >>> 16) % 997}`;
  }
  return words.join(" ");
}

function planSharedBuffers(node: Record<string, unknown>): number {
  return Number(node["Shared Hit Blocks"] ?? 0) + Number(node["Shared Read Blocks"] ?? 0);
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

  it("avoids detoasting unrelated company recovery logs in recent_company_logs_scan and reuses above-watermark matches on scan-cap overflow", async () => {
    const companyId = randomUUID();
    const userId = `toast-user-${randomUUID()}`;
    const otherUserId = `toast-other-${randomUUID()}`;

    await ctx.db.insert(companies).values({
      id: companyId,
      name: "Zero Toast & Watermark Co",
      issuePrefix: `Z${companyId.slice(0, 6).toUpperCase()}`,
    });

    // 600 user-participated issues:
    // - seed_top (100 rows): updatedAt in [at(500), at(599)] -> t_cutoff = at(500)
    // - remaining_eligible (500 rows): updatedAt in [at(0), at(499)]
    const participatedIssues = Array.from({ length: 600 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      title: `toast-participated-${index}`,
      status: index % 3 === 0 ? "done" : "in_progress",
      createdByUserId: userId,
      createdAt: at(0),
      updatedAt: at(index),
    }));

    const noiseIssues = Array.from({ length: 20 }, (_, index) => ({
      id: randomUUID(),
      companyId,
      title: `toast-noise-${index}`,
      status: "blocked",
      createdByUserId: otherUserId,
      createdAt: at(0),
      updatedAt: at(600 + index),
    }));

    await ctx.db.insert(issues).values([...participatedIssues, ...noiseIssues]);

    const autoCleanupOnlyIssue = participatedIssues[11]!;
    const autoCleanupOverOlderCanonicalIssue = participatedIssues[12]!;
    const manualRecoveryResolvedIssue = participatedIssues[13]!;

    // 500 TOAST-heavy `issue.recovery_action_resolved` rows on UNRELATED noise issues after t_cutoff.
    const toastNoiseLogs = Array.from({ length: 500 }, (_, index) => ({
      companyId,
      entityType: "issue",
      entityId: noiseIssues[index % noiseIssues.length]!.id,
      actorType: "system",
      actorId: "recovery-worker",
      action: "issue.recovery_action_resolved",
      details: {
        source: "source_revalidation",
        trigger: index % 2 === 0 ? "read_projection" : "background_sweep",
        diagnosticBlob: makeIncompressibleToastText(1000 + index, 900),
      },
      createdAt: at(610 + (index % 50)),
    }));

    await ctx.db.insert(activityLog).values([
      ...toastNoiseLogs,
      {
        companyId,
        entityType: "issue",
        entityId: autoCleanupOnlyIssue.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.recovery_action_resolved",
        details: {
          source: "source_revalidation",
          trigger: "read_projection",
          diagnosticBlob: makeIncompressibleToastText(9001, 900),
        },
        createdAt: at(760),
      },
      {
        companyId,
        entityType: "issue",
        entityId: autoCleanupOverOlderCanonicalIssue.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.updated",
        details: { status: "in_progress" },
        createdAt: at(730),
      },
      {
        companyId,
        entityType: "issue",
        entityId: autoCleanupOverOlderCanonicalIssue.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.recovery_action_resolved",
        details: {
          source: "source_revalidation",
          trigger: "read_projection",
          diagnosticBlob: makeIncompressibleToastText(9002, 900),
        },
        createdAt: at(770),
      },
      {
        companyId,
        entityType: "issue",
        entityId: manualRecoveryResolvedIssue.id,
        actorType: "user",
        actorId: otherUserId,
        action: "issue.recovery_action_resolved",
        details: {
          source: "manual_resolution",
          trigger: "board_action",
          diagnosticBlob: makeIncompressibleToastText(9003, 900),
        },
        createdAt: at(740),
      },
    ]);

    await ctx.db.execute(sql`ANALYZE issues, issue_comments, activity_log`);

    const filters = await recentFilters(userId, { limit: 100 });
    const topIds = await compareScanAndParticipation(companyId, filters);
    expect(topIds).not.toContain(autoCleanupOnlyIssue.id);
    expect(topIds).toContain(autoCleanupOverOlderCanonicalIssue.id);
    expect(topIds).toContain(manualRecoveryResolvedIssue.id);

    const planDb = createDb(ctx.connectionString, { maxConnections: 1 });
    try {
      const svc = issueService(planDb);
      const captured = await captureClientQueries(planDb, () =>
        svc.list(companyId, { ...filters, touchedCandidates: "participation" }),
      );
      const candidateQuery = captured.queries.find((q) =>
        q.query.includes("recent_company_logs_scan AS MATERIALIZED"),
      );
      expect(candidateQuery).toBeDefined();

      const planTree = await explainGenericPlanTree(planDb, candidateQuery!);
      const logsScan = findSubplan(planTree, "CTE recent_company_logs_scan");
      const logsAggCte = findSubplan(planTree, "CTE recent_company_logs");
      expect(logsScan).not.toBeNull();
      expect(logsAggCte).not.toBeNull();
      // 500 6KB TOASTed noise rows consume >3,000 buffers if details is detoasted during
      // recent_company_logs_scan or before the remaining_eligible join in recent_company_logs.
      expect(
        planSharedBuffers(logsScan!),
        `expected recent_company_logs_scan not to detoast unrelated recovery details, got buffers=${planSharedBuffers(logsScan!)}`,
      ).toBeLessThan(120);
      expect(
        planSharedBuffers(logsAggCte!),
        `expected recent_company_logs to filter remaining_eligible before detoasting recovery details, got buffers=${planSharedBuffers(logsAggCte!)}`,
      ).toBeLessThan(60);

      // Now push BOTH company-wide post-cutoff comments and logs above
      // PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP so the 10,001st row lands
      // deterministically on `watermarkTs = at(800)` (350 eligible + 9,500 noise
      // = 9,850 rows strictly newer than `at(800)`, plus >400 tied rows at `at(800)`):
      // - 350 remaining_eligible issues get canonical comments & logs strictly above watermark
      // - 2 remaining_eligible issues tie on `watermarkTs` (with UUIDs at opposite ends so ties
      //   sit across the arbitrary LIMIT boundary at `created_at = watermarkTs`)
      // - 1 remaining_eligible issue sits strictly between t_cutoff and the watermark
      const watermarkTs = at(800);
      const aboveWatermarkIssues = participatedIssues.slice(50, 400);
      const sortedTieCandidates = participatedIssues
        .slice(30, 45)
        .slice()
        .sort((a, b) => a.id.localeCompare(b.id));
      const tieLowUuidIssue = sortedTieCandidates[0]!;
      const tieHighUuidIssue = sortedTieCandidates[sortedTieCandidates.length - 1]!;
      const belowWatermarkIssue = sortedTieCandidates[7]!;
      const strictlyNewerNoiseCount = PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP - 500;
      const totalOverflowNoiseCount = PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP + 200;

      await ctx.db.insert(issueComments).values([
        ...aboveWatermarkIssues.map((issue, idx) => ({
          companyId,
          issueId: issue.id,
          authorUserId: otherUserId,
          body: `above-watermark comment ${idx}`,
          createdAt: at(900 + (idx % 120)),
        })),
        {
          companyId,
          issueId: tieLowUuidIssue.id,
          authorUserId: otherUserId,
          body: "tie-at-watermark low-uuid comment",
          createdAt: watermarkTs,
        },
        {
          companyId,
          issueId: tieHighUuidIssue.id,
          authorUserId: otherUserId,
          body: "tie-at-watermark high-uuid comment",
          createdAt: watermarkTs,
        },
        {
          companyId,
          issueId: belowWatermarkIssue.id,
          authorUserId: otherUserId,
          body: "below-watermark comment",
          createdAt: at(655),
        },
      ]);

      await ctx.db.$client.unsafe(
        `INSERT INTO issue_comments (company_id, issue_id, author_user_id, body, created_at)
         SELECT $1::uuid, $2::uuid, $3::text, 'noise comment ' || g,
                CASE WHEN g <= $4 THEN $5::timestamptz + ((g % 90) + 1) * interval '1 minute'
                     ELSE $5::timestamptz
                END
         FROM generate_series(1, $6::int) g`,
        [
          companyId,
          noiseIssues[0]!.id,
          otherUserId,
          strictlyNewerNoiseCount,
          watermarkTs.toISOString(),
          totalOverflowNoiseCount,
        ],
      );

      await ctx.db.insert(activityLog).values([
        ...aboveWatermarkIssues.map((issue, idx) => ({
          companyId,
          entityType: "issue",
          entityId: issue.id,
          actorType: "user",
          actorId: otherUserId,
          action: "issue.updated",
          createdAt: at(900 + (idx % 120)),
        })),
        {
          companyId,
          entityType: "issue",
          entityId: tieLowUuidIssue.id,
          actorType: "user",
          actorId: otherUserId,
          action: "issue.updated",
          createdAt: watermarkTs,
        },
        {
          companyId,
          entityType: "issue",
          entityId: tieHighUuidIssue.id,
          actorType: "user",
          actorId: otherUserId,
          action: "issue.updated",
          createdAt: watermarkTs,
        },
        {
          companyId,
          entityType: "issue",
          entityId: belowWatermarkIssue.id,
          actorType: "user",
          actorId: otherUserId,
          action: "issue.updated",
          createdAt: at(650),
        },
      ]);

      await ctx.db.$client.unsafe(
        `INSERT INTO activity_log (company_id, entity_type, entity_id, actor_type, actor_id, action, created_at)
         SELECT $1::uuid, 'issue', $2::text, 'user', $3::text, 'issue.updated',
                CASE WHEN g <= $4 THEN $5::timestamptz + ((g % 90) + 1) * interval '1 minute'
                     ELSE $5::timestamptz
                END
         FROM generate_series(1, $6::int) g`,
        [
          companyId,
          noiseIssues[0]!.id,
          otherUserId,
          strictlyNewerNoiseCount,
          watermarkTs.toISOString(),
          totalOverflowNoiseCount,
        ],
      );

      await ctx.db.execute(sql`ANALYZE issue_comments, activity_log`);

      // Verify the actual bounded scan watermarks land strictly on `watermarkTs`
      // with tied rows crossing the scan-cap limit boundary.
      const [actualWatermarks] = await ctx.db.$client.unsafe<
        Array<{
          comment_watermark: Date | string | null;
          comment_after_limit_ties: number | string;
          log_watermark: Date | string | null;
          log_after_limit_ties: number | string;
        }>
      >(
        `WITH
           c_scan AS (
             SELECT created_at
             FROM issue_comments
             WHERE company_id = $1::uuid AND created_at >= $2::timestamptz
             ORDER BY created_at DESC
             LIMIT $3::int
           ),
           l_scan AS (
             SELECT created_at
             FROM activity_log
             WHERE company_id = $1::uuid
               AND entity_type = 'issue'
               AND action NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')
               AND created_at >= $2::timestamptz
             ORDER BY created_at DESC
             LIMIT $3::int
           )
         SELECT
           (SELECT MIN(created_at) FROM c_scan) AS comment_watermark,
           (SELECT count(*)::int FROM issue_comments WHERE company_id = $1::uuid AND created_at = $4::timestamptz)
             - (SELECT count(*)::int FROM c_scan WHERE created_at = $4::timestamptz) AS comment_after_limit_ties,
           (SELECT MIN(created_at) FROM l_scan) AS log_watermark,
           (SELECT count(*)::int FROM activity_log WHERE company_id = $1::uuid AND entity_type = 'issue' AND created_at = $4::timestamptz)
             - (SELECT count(*)::int FROM l_scan WHERE created_at = $4::timestamptz) AS log_after_limit_ties`,
        [
          companyId,
          at(500).toISOString(),
          PARTICIPATION_BOUNDED_CUTOFF_SCAN_CAP + 1,
          watermarkTs.toISOString(),
        ],
      );
      expect(new Date(actualWatermarks!.comment_watermark!).toISOString()).toBe(
        watermarkTs.toISOString(),
      );
      expect(Number(actualWatermarks!.comment_after_limit_ties)).toBeGreaterThan(0);
      expect(new Date(actualWatermarks!.log_watermark!).toISOString()).toBe(
        watermarkTs.toISOString(),
      );
      expect(Number(actualWatermarks!.log_after_limit_ties)).toBeGreaterThan(0);

      await compareScanAndParticipation(companyId, filters);
      await compareScanAndParticipation(
        companyId,
        await recentFilters(userId, { limit: 100, offset: 300 }),
      );

      const overflowCaptured = await captureClientQueries(planDb, () =>
        svc.list(companyId, { ...filters, touchedCandidates: "participation" }),
      );
      const overflowQuery = overflowCaptured.queries.find((q) =>
        q.query.includes("recent_company_logs_scan AS MATERIALIZED"),
      );
      expect(overflowQuery).toBeDefined();
      const overflowPlan = await explainGenericPlanTree(planDb, overflowQuery!);
      const rankedSubplan = findSubplan(overflowPlan, "CTE ranked") ?? overflowPlan;
      const remainingProbedCommentLoops = maxRelationScanLoops(
        rankedSubplan,
        "issue_comments",
      );
      const remainingProbedLogLoops = maxRelationScanLoops(
        rankedSubplan,
        "activity_log",
      );
      // 350 of the 500 remaining_eligible issues matched strictly above the scan watermark,
      // so fallback LATERAL probes must only inspect the <=150 remaining issues (not all 500).
      expect(
        remainingProbedCommentLoops,
        `expected above-watermark comment matches to skip LATERAL fallback, got loops=${remainingProbedCommentLoops}`,
      ).toBeLessThanOrEqual(200);
      expect(
        remainingProbedLogLoops,
        `expected above-watermark log matches to skip LATERAL fallback, got loops=${remainingProbedLogLoops}`,
      ).toBeLessThanOrEqual(200);
    } finally {
      await planDb.$client.end({ timeout: 1 });
    }
  });
});
