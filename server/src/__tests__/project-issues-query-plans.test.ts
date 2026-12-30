import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  issueComments,
  issueInboxArchives,
  issues,
  projects,
} from "@paperclipai/db";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  captureClientQueries,
  explainGenericPlanTree,
  flattenRawPlan,
} from "./helpers/query-plan.js";
import { issueService } from "../services/issues.js";

function rootBuffers(plan: Record<string, unknown>): number {
  return Number(plan["Shared Hit Blocks"] ?? 0) + Number(plan["Shared Read Blocks"] ?? 0);
}

describe("project issues SQL query plans and active archives", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  let agentId: string;
  let userId: string;
  let tinyProjectId: string;
  let largeProjectId: string;
  let otherProjectId: string;
  let tinyIssueId: string;
  let boostedOldLargeIssueId: string;

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("paperclip-project-issues-plan-");
    db = createDb(temporary.connectionString, {
      maxConnections: 1,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });

    companyId = randomUUID();
    agentId = randomUUID();
    userId = `user_${randomUUID().slice(0, 8)}`;
    tinyProjectId = randomUUID();
    largeProjectId = randomUUID();
    otherProjectId = randomUUID();
    tinyIssueId = randomUUID();
    boostedOldLargeIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Project Issues Plan Co",
      issuePrefix: `PI${companyId.slice(0, 6)}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Plan Worker",
      status: "idle",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 0, wakeOnDemand: true } },
    });

    await db.insert(projects).values([
      { id: tinyProjectId, companyId, name: "Tiny Project", status: "in_progress" },
      { id: largeProjectId, companyId, name: "Large Project", status: "in_progress" },
      { id: otherProjectId, companyId, name: "Other Project", status: "in_progress" },
    ]);

    await db.insert(issues).values([
      {
        id: tinyIssueId,
        companyId,
        projectId: tinyProjectId,
        title: "Single Tiny Project Issue",
        status: "in_progress",
        assigneeAgentId: agentId,
        updatedAt: new Date(Date.now() - 45 * 24 * 60 * 60 * 1000),
      },
      {
        id: boostedOldLargeIssueId,
        companyId,
        projectId: largeProjectId,
        title: "Old Issue Boosted By Fresh Comment",
        status: "done",
        assigneeAgentId: agentId,
        createdAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
        updatedAt: new Date(Date.now() - 90 * 24 * 60 * 60 * 1000),
      },
    ]);

    // 2,000 issues in largeProjectId
    await db.$client.unsafe(`
      INSERT INTO issues (id, company_id, project_id, title, status, priority, assignee_agent_id, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        '${largeProjectId}'::uuid,
        'Large Project Issue ' || n::text,
        CASE WHEN n % 5 = 0 THEN 'in_progress' WHEN n % 5 = 1 THEN 'todo' ELSE 'done' END,
        CASE WHEN n % 4 = 0 THEN 'high' WHEN n % 4 = 1 THEN 'medium' ELSE 'low' END,
        '${agentId}'::uuid,
        now() - (n * 30 || ' minutes')::interval,
        now() - (n * 30 || ' minutes')::interval
      FROM generate_series(1, 2000) AS n
    `);

    // 2,000 issues in otherProjectId (4,002 total company issues)
    await db.$client.unsafe(`
      INSERT INTO issues (id, company_id, project_id, title, status, priority, assignee_agent_id, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        '${otherProjectId}'::uuid,
        'Other Project Issue ' || n::text,
        'done',
        'medium',
        '${agentId}'::uuid,
        now() - (n * 15 || ' minutes')::interval,
        now() - (n * 15 || ' minutes')::interval
      FROM generate_series(1, 2000) AS n
    `);

    // 12,000 comments across company issues (>3,000 recent comments within 4 days to
    // exercise the bounded recent cutoff scan cap above the old 2,500 limit).
    await db.$client.unsafe(`
      WITH ranked_issues AS (
        SELECT id, row_number() OVER (ORDER BY updated_at DESC, id DESC) AS rn
        FROM issues
        WHERE company_id = '${companyId}'::uuid
      )
      INSERT INTO issue_comments (id, company_id, issue_id, author_agent_id, body, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        ri.id,
        '${agentId}'::uuid,
        'Comment #' || g::text || ' ' || repeat('x', CASE WHEN g % 10 = 0 THEN 5000 ELSE 120 END),
        now() - ((g * 90) || ' seconds')::interval,
        now() - ((g * 90) || ' seconds')::interval
      FROM generate_series(1, 12000) AS g
      JOIN ranked_issues ri ON ri.rn = ((g - 1) % 4002) + 1
    `);

    // Fresh comment on the 90-day-old issue in largeProjectId so it must rank #1 by canonical activity.
    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId,
      issueId: boostedOldLargeIssueId,
      authorAgentId: agentId,
      body: "Fresh comment pushing old issue to top of updated-desc",
      createdAt: new Date(Date.now() + 60_000),
      updatedAt: new Date(Date.now() + 60_000),
    });

    // 12,000 activity_log rows across company issues
    await db.$client.unsafe(`
      WITH ranked_issues AS (
        SELECT id, row_number() OVER (ORDER BY updated_at DESC, id DESC) AS rn
        FROM issues
        WHERE company_id = '${companyId}'::uuid
      )
      INSERT INTO activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        'agent',
        '${agentId}',
        'issue.updated',
        'issue',
        ri.id::text,
        '{"status":"in_progress"}'::jsonb,
        now() - ((g * 90) || ' seconds')::interval
      FROM generate_series(1, 12000) AS g
      JOIN ranked_issues ri ON ri.rn = ((g - 1) % 4002) + 1
    `);

    // Archive 40 issues in otherProjectId (0 in tinyProjectId, 0 in largeProjectId)
    await db.$client.unsafe(`
      INSERT INTO issue_inbox_archives (id, company_id, issue_id, user_id, archived_at)
      SELECT gen_random_uuid(), '${companyId}'::uuid, id, '${userId}', now() - interval '1 day'
      FROM issues
      WHERE company_id = '${companyId}'::uuid AND project_id = '${otherProjectId}'::uuid
      LIMIT 40
    `);

    await db.$client.unsafe(`
      ANALYZE issues;
      ANALYZE issue_comments;
      ANALYZE activity_log;
      ANALYZE issue_inbox_archives;
      ANALYZE issue_thread_interactions;
      ANALYZE chat_conversations;
      ANALYZE chat_endpoints;
    `);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end();
    await temporary?.cleanup();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("inlines integer LIMIT/window literals in selectUpdatedCandidatePage and preserves canonical ranking parity", async () => {
    const svc = issueService(db);

    const { result: paged, queries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        inboxArchive: { mode: "include", userId },
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 200,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      }),
    );

    const candidatesQuery = queries.find((q) => q.query.includes("narrow_limited"));
    expect(candidatesQuery).toBeDefined();
    // No parameterized LIMIT $N (which triggers PostgreSQL's 10%-table generic-plan trap).
    expect(candidatesQuery!.query).not.toMatch(/LIMIT\s+\$\d+/i);
    expect(candidatesQuery!.query).toMatch(/LIMIT\s+3001\b/i);
    expect(candidatesQuery!.query).toMatch(/rn\s*<=\s*200\b/i);
    expect(candidatesQuery!.query).toMatch(/rn\s*>\s*200\b/i);

    // Boosted 90-day-old issue must rank #1 via inline bounded cutoff scan.
    expect(paged).toHaveLength(200);
    expect(paged[0]?.id).toBe(boostedOldLargeIssueId);

    // Exact parity against full-scan oracle (limit: undefined bypasses selectUpdatedCandidatePage).
    const oracle = await svc.list(companyId, {
      listProjection: "index",
      projectId: largeProjectId,
      inboxArchive: { mode: "include", userId },
      includeAgentCreatedTasks: true,
      includeRoutineExecutions: true,
      sortField: "updated",
      sortDir: "desc",
    });
    expect(paged.map((r) => r.id)).toEqual(oracle.slice(0, 200).map((r) => r.id));

    // Verify bounded cutoff scan avoided falling back to 1,800 per-issue LATERAL probes
    // even with >3,000 recent company comments/logs since t_cutoff.
    const genericPlan = await explainGenericPlanTree(db, candidatesQuery!);
    const lateralProbes = flattenRawPlan(genericPlan).filter(
      (n) =>
        (n["Relation Name"] === "issue_comments" || n["Relation Name"] === "activity_log") &&
        Number(n["Actual Loops"] ?? 0) > 500,
    );
    expect(lateralProbes).toEqual([]);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("short-circuits active_archives when 0 issues are archived and scopes reactivation to archived subset only", async () => {
    const svc = issueService(db);

    // Case 1: 0 archived issues in largeProjectId (user has 40 archived in otherProjectId).
    const { queries: zeroArchiveQueries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        inboxArchive: { mode: "include", userId },
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 200,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      }),
    );

    const archiveQueriesZero = zeroArchiveQueries.filter((q) =>
      q.query.includes("issue_inbox_archives"),
    );
    expect(archiveQueriesZero).toHaveLength(1);
    // Lightweight probe only — never joins issues or scans issue_comments/activity_log/interactions.
    expect(archiveQueriesZero[0]!.query).not.toContain("issue_comments");
    expect(archiveQueriesZero[0]!.query).not.toContain("issue_thread_interactions");
    expect(archiveQueriesZero[0]!.query).not.toContain("activity_log");

    // Case 2: When readStateForUserId === inboxArchive.userId, reuses archives query (only 1 hit).
    const { queries: sharedUserQueries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        readStateForUserId: userId,
        inboxArchive: { mode: "include", userId },
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 200,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      }),
    );
    const sharedArchiveQueries = sharedUserQueries.filter((q) =>
      q.query.includes("issue_inbox_archives"),
    );
    expect(sharedArchiveQueries).toHaveLength(1);
    expect(sharedArchiveQueries[0]!.query).not.toContain("issue_comments");

    // Case 3: 3 archived issues in largeProjectId (1 active archive, 1 reactivated by status log,
    // 1 reactivated by user mention in a TOASTed comment).
    const topThree = await svc.list(companyId, {
      listProjection: "index",
      projectId: largeProjectId,
      includeAgentCreatedTasks: true,
      includeRoutineExecutions: true,
      limit: 3,
      offset: 0,
      sortField: "updated",
      sortDir: "desc",
    });
    const [activeArchivedId, statusReactivatedId, mentionReactivatedId] = topThree.map((r) => r.id) as [
      string,
      string,
      string,
    ];
    const archivedAt = new Date(Date.now() - 10 * 60_000);
    await db.insert(issueInboxArchives).values([
      { companyId, issueId: activeArchivedId, userId, archivedAt },
      { companyId, issueId: statusReactivatedId, userId, archivedAt },
      { companyId, issueId: mentionReactivatedId, userId, archivedAt },
    ]);
    await db.insert(activityLog).values({
      id: randomUUID(),
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: statusReactivatedId,
      details: { status: "in_review", _previous: { status: "in_progress" } },
      createdAt: new Date(Date.now() - 5 * 60_000),
    });
    await db.insert(issueComments).values({
      id: randomUUID(),
      companyId,
      issueId: mentionReactivatedId,
      authorAgentId: agentId,
      body: `${"z".repeat(4500)} ping [@user](user://${userId})`,
      createdAt: new Date(Date.now() - 4 * 60_000),
      updatedAt: new Date(Date.now() - 4 * 60_000),
    });

    const { result: withArchives, queries: nonZeroArchiveQueries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        inboxArchive: { mode: "include", userId },
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 200,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      }),
    );

    const reactivationQuery = nonZeroArchiveQueries.find(
      (q) => q.query.includes("issue_inbox_archives") && q.query.includes("issue_comments"),
    );
    expect(reactivationQuery).toBeDefined();
    // Reactivation query must only receive the 3 archived UUIDs, not all 200 targetIds.
    const uuidArrayParams = reactivationQuery!.params.filter((p) => Array.isArray(p)) as string[][];
    expect(uuidArrayParams.length).toBeGreaterThan(0);
    for (const arr of uuidArrayParams) {
      expect(arr).toHaveLength(3);
    }

    const byId = new Map(
      withArchives.map((r) => [r.id, r as typeof r & { isArchivedForMe?: boolean }]),
    );
    expect(byId.get(activeArchivedId)?.isArchivedForMe).toBe(true);
    expect(byId.get(statusReactivatedId)?.isArchivedForMe).toBe(false);
    expect(byId.get(mentionReactivatedId)?.isArchivedForMe).toBe(false);

    // Clean up temporary archives for subsequent tests
    await db.$client.unsafe(
      `DELETE FROM issue_inbox_archives WHERE company_id = '${companyId}'::uuid AND issue_id IN ('${activeArchivedId}'::uuid, '${statusReactivatedId}'::uuid, '${mentionReactivatedId}'::uuid)`,
    );
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("proves proposed composite partial index eliminates Sort on narrow_limited under force_generic_plan", async () => {
    const svc = issueService(db);

    const captureCandidatePlan = async (projectId: string) => {
      const { queries } = await captureClientQueries(db, () =>
        svc.list(companyId, {
          listProjection: "index",
          projectId,
          inboxArchive: { mode: "include", userId },
          includeAgentCreatedTasks: true,
          includeRoutineExecutions: true,
          limit: 200,
          offset: 0,
          sortField: "updated",
          sortDir: "desc",
        }),
      );
      const q = queries.find((entry) => entry.query.includes("narrow_limited"));
      expect(q).toBeDefined();
      const plan = await explainGenericPlanTree(db, q!);
      const nodes = flattenRawPlan(plan);
      const issuesScan = nodes.find((n) => n["Relation Name"] === "issues");
      const narrowSort = nodes.find(
        (n) =>
          n["Node Type"] === "Sort" &&
          Array.isArray(n["Sort Key"]) &&
          (n["Sort Key"] as string[]).some((k) => k.includes("updated_at DESC")),
      );
      return {
        execMs: Number(plan["Actual Total Time"] ?? 0),
        buffers: rootBuffers(plan),
        issuesIndex: issuesScan?.["Index Name"] as string | undefined,
        issuesScanMs: Number(issuesScan?.["Actual Total Time"] ?? 0),
        hasNarrowSort: Boolean(narrowSort),
      };
    };

    const beforeTiny = await captureCandidatePlan(tinyProjectId);
    const beforeLarge = await captureCandidatePlan(largeProjectId);

    await db.$client.unsafe(`
      CREATE INDEX CONCURRENTLY issues_company_project_visible_updated_idx
      ON issues (company_id, project_id, updated_at DESC NULLS FIRST, id DESC)
      WHERE hidden_at IS NULL AND conversation_agent_id IS NULL AND project_id IS NOT NULL
    `);
    await db.$client.unsafe(`ANALYZE issues`);

    const afterTiny = await captureCandidatePlan(tinyProjectId);
    const afterLarge = await captureCandidatePlan(largeProjectId);

    expect(afterTiny.issuesIndex).toBe("issues_company_project_visible_updated_idx");
    expect(afterTiny.hasNarrowSort).toBe(false);
    expect(afterLarge.issuesIndex).toBe("issues_company_project_visible_updated_idx");
    expect(afterLarge.hasNarrowSort).toBe(false);
    expect(beforeTiny.hasNarrowSort).toBe(true);
    expect(beforeLarge.hasNarrowSort).toBe(true);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("inlines integer LIMIT literals in non-narrow updated and priority candidate queries", async () => {
    const svc = issueService(db);

    const { queries: nonNarrowQueries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 200,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      }),
    );
    const nonNarrowCandidate = nonNarrowQueries.find((q) => q.query.includes("seed_raw"));
    expect(nonNarrowCandidate).toBeDefined();
    expect(nonNarrowCandidate!.query).not.toMatch(/LIMIT\s+\$\d+/i);
    expect(nonNarrowCandidate!.query).toMatch(/LIMIT\s+200\b/i);

    const { queries: priorityQueries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 50,
        offset: 0,
      }),
    );
    const priorityCandidate = priorityQueries.find((q) => q.query.includes("buckets(priority_rank"));
    expect(priorityCandidate).toBeDefined();
    const seedRawSection = priorityCandidate!.query.slice(
      priorityCandidate!.query.indexOf("seed_raw AS MATERIALIZED"),
      priorityCandidate!.query.indexOf("seed_top AS MATERIALIZED"),
    );
    expect(seedRawSection).not.toMatch(/LIMIT\s+\$\d+/i);
    expect(seedRawSection).toMatch(/LIMIT\s+50\b/i);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("caps overlapped DB statements at 3 concurrent queries even on >500-issue chunked pages", async () => {
    const svc = issueService(db);
    const client = db.$client as unknown as {
      unsafe: (...args: unknown[]) => Promise<unknown>;
    };
    const origUnsafe = client.unsafe.bind(client);
    let inFlight = 0;
    let maxInFlight = 0;
    let statementCount = 0;
    client.unsafe = (...args: unknown[]) => {
      inFlight++;
      statementCount++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      const p = origUnsafe(...args);
      const trackDone = () => {
        inFlight--;
      };
      if (p && typeof (p as Promise<unknown>).finally === "function") {
        (p as Promise<unknown>).then(trackDone, trackDone);
      } else {
        inFlight--;
      }
      return p;
    };

    try {
      const rows = await svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        readStateForUserId: userId,
        inboxArchive: { mode: "include", userId },
        includeBlockedBy: true,
        includeLiveDescendantSummary: true,
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 600,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      });
      expect(rows).toHaveLength(600);
      // Chunked >500-issue page issues multiple side queries, yet max concurrent
      // statements across pageQuery + labels + Wave 3 must never exceed 3.
      expect(statementCount).toBeGreaterThan(6);
      expect(maxInFlight).toBeLessThanOrEqual(3);
    } finally {
      client.unsafe = origUnsafe;
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("exercises partial-watermark overflow (>10,000 recent comments/logs) with exact ranking parity", async () => {
    const svc = issueService(db);
    const aboveWatermarkId = randomUUID();
    const equalWatermarkId = randomUUID();
    const belowWatermarkId = randomUUID();
    const oldUpdatedAt = new Date(Date.now() - 95 * 24 * 60 * 60 * 1000);

    await db.insert(issues).values([
      {
        id: aboveWatermarkId,
        companyId,
        projectId: largeProjectId,
        title: "Old Issue Above Partial Watermark",
        status: "done",
        assigneeAgentId: agentId,
        createdAt: oldUpdatedAt,
        updatedAt: oldUpdatedAt,
      },
      {
        id: equalWatermarkId,
        companyId,
        projectId: largeProjectId,
        title: "Old Issue Equal To Partial Watermark",
        status: "done",
        assigneeAgentId: agentId,
        createdAt: oldUpdatedAt,
        updatedAt: oldUpdatedAt,
      },
      {
        id: belowWatermarkId,
        companyId,
        projectId: largeProjectId,
        title: "Old Issue Below Partial Watermark",
        status: "done",
        assigneeAgentId: agentId,
        createdAt: oldUpdatedAt,
        updatedAt: oldUpdatedAt,
      },
    ]);

    // Insert 10,200 recent comments and 10,200 recent activity logs on otherProjectId
    // spaced 1 second apart starting from now() - 10 minutes, overflowing the 10,000-row
    // scanCap so use_partial_comments and use_partial_logs both activate.
    const anchorMs = Date.now() - 10 * 60_000;
    const anchorIso = new Date(anchorMs).toISOString();
    await db.$client.unsafe(`
      WITH other_issues AS (
        SELECT id, row_number() OVER (ORDER BY id) AS rn
        FROM issues
        WHERE company_id = '${companyId}'::uuid AND project_id = '${otherProjectId}'::uuid
      )
      INSERT INTO issue_comments (id, company_id, issue_id, author_agent_id, body, created_at, updated_at)
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        oi.id,
        '${agentId}'::uuid,
        'Overflow comment ' || g::text,
        '${anchorIso}'::timestamptz - (g || ' seconds')::interval,
        '${anchorIso}'::timestamptz - (g || ' seconds')::interval
      FROM generate_series(1, 10200) AS g
      JOIN other_issues oi ON oi.rn = ((g - 1) % 2000) + 1
    `);
    await db.$client.unsafe(`
      WITH other_issues AS (
        SELECT id, row_number() OVER (ORDER BY id) AS rn
        FROM issues
        WHERE company_id = '${companyId}'::uuid AND project_id = '${otherProjectId}'::uuid
      )
      INSERT INTO activity_log (id, company_id, actor_type, actor_id, action, entity_type, entity_id, details, created_at)
      SELECT
        gen_random_uuid(),
        '${companyId}'::uuid,
        'agent',
        '${agentId}',
        'issue.updated',
        'issue',
        oi.id::text,
        '{"status":"done"}'::jsonb,
        '${anchorIso}'::timestamptz - (g || ' seconds')::interval
      FROM generate_series(1, 10200) AS g
      JOIN other_issues oi ON oi.rn = ((g - 1) % 2000) + 1
    `);

    // Determine exact 10,001st comment and log timestamps (the partial scan watermarks).
    const [commentWmRow] = await db.$client.unsafe(`
      SELECT MIN(created_at) AS wm FROM (
        SELECT created_at FROM issue_comments
        WHERE company_id = '${companyId}'::uuid
        ORDER BY created_at DESC
        LIMIT 10001
      ) s
    `);
    const [logWmRow] = await db.$client.unsafe(`
      SELECT MIN(created_at) AS wm FROM (
        SELECT created_at FROM activity_log
        WHERE company_id = '${companyId}'::uuid
          AND entity_type = 'issue'
          AND action NOT IN ('issue.read_marked', 'issue.read_unmarked', 'issue.inbox_archived', 'issue.inbox_unarchived')
        ORDER BY created_at DESC
        LIMIT 10001
      ) s
    `);
    const commentWm = new Date(commentWmRow!.wm as string | Date);
    const logWm = new Date(logWmRow!.wm as string | Date);

    // Place activity strictly above, equal to, and strictly below the watermarks
    // (all strictly newer than the 200th issue's t_cutoff ~100h ago).
    const aboveCommentAt = new Date(commentWm.getTime() + 60_000);
    const equalCommentAt = new Date(commentWm.getTime());
    const belowCommentAt = new Date(commentWm.getTime() - 120_000);
    const belowLogAt = new Date(logWm.getTime() - 60_000);

    await db.insert(issueComments).values([
      {
        id: randomUUID(),
        companyId,
        issueId: aboveWatermarkId,
        authorAgentId: agentId,
        body: "Above watermark comment",
        createdAt: aboveCommentAt,
        updatedAt: aboveCommentAt,
      },
      {
        id: randomUUID(),
        companyId,
        issueId: equalWatermarkId,
        authorAgentId: agentId,
        body: "Equal watermark comment",
        createdAt: equalCommentAt,
        updatedAt: equalCommentAt,
      },
      {
        id: randomUUID(),
        companyId,
        issueId: belowWatermarkId,
        authorAgentId: agentId,
        body: "Below watermark comment",
        createdAt: belowCommentAt,
        updatedAt: belowCommentAt,
      },
    ]);
    await db.insert(activityLog).values({
      id: randomUUID(),
      companyId,
      actorType: "agent",
      actorId: agentId,
      action: "issue.updated",
      entityType: "issue",
      entityId: belowWatermarkId,
      details: { status: "done" },
      createdAt: belowLogAt,
    });

    await db.$client.unsafe(`ANALYZE issue_comments; ANALYZE activity_log;`);

    const { result: paged, queries } = await captureClientQueries(db, () =>
      svc.list(companyId, {
        listProjection: "index",
        projectId: largeProjectId,
        inboxArchive: { mode: "include", userId },
        includeAgentCreatedTasks: true,
        includeRoutineExecutions: true,
        limit: 200,
        offset: 0,
        sortField: "updated",
        sortDir: "desc",
      }),
    );

    const candidatesQuery = queries.find((q) => q.query.includes("narrow_limited"));
    expect(candidatesQuery).toBeDefined();

    // Confirm both bounded scans actually overflowed the 10,000-row scanCap (10,001 rows)
    // and activated the partial-watermark flags (`use_partial_comments`, `use_partial_logs`).
    const plan = await explainGenericPlanTree(db, candidatesQuery!);
    const allNodes = flattenRawPlan(plan);
    const commentScanCte = allNodes.find(
      (n) => n["Subplan Name"] === "CTE recent_company_comments_scan",
    );
    const logScanCte = allNodes.find(
      (n) => n["Subplan Name"] === "CTE recent_company_logs_scan",
    );
    expect(Number(commentScanCte?.["Actual Rows"] ?? 0)).toBe(10001);
    expect(Number(logScanCte?.["Actual Rows"] ?? 0)).toBe(10001);

    // Execute the exact CTE prefix through `recent_cutoff_flags` to verify the
    // partial-watermark boolean flags are true (and full-scan flags are false).
    const flagsPrefixEnd = candidatesQuery!.query.indexOf("inline_probed AS (");
    expect(flagsPrefixEnd).toBeGreaterThan(0);
    const flagsQuery = `${candidatesQuery!.query.slice(0, flagsPrefixEnd).replace(/,\s*$/, "")}
      SELECT use_recent_comments, use_partial_comments, use_recent_logs, use_partial_logs
      FROM recent_cutoff_flags`;
    const maxParamIndex = Math.max(
      0,
      ...[...flagsQuery.matchAll(/\$(\d+)/g)].map((m) => Number(m[1])),
    );
    const [flagsRow] = (await db.$client.unsafe(
      flagsQuery,
      candidatesQuery!.params.slice(0, maxParamIndex) as never,
    )) as Array<{
      use_recent_comments: boolean;
      use_partial_comments: boolean;
      use_recent_logs: boolean;
      use_partial_logs: boolean;
    }>;
    expect(flagsRow).toEqual({
      use_recent_comments: false,
      use_partial_comments: true,
      use_recent_logs: false,
      use_partial_logs: true,
    });

    // All three watermark-relative old issues must appear in the top 200 and match
    // the full-scan oracle's exact ordering.
    const pagedIds = paged.map((r) => r.id);
    expect(pagedIds).toContain(aboveWatermarkId);
    expect(pagedIds).toContain(equalWatermarkId);
    expect(pagedIds).toContain(belowWatermarkId);

    const oracle = await svc.list(companyId, {
      listProjection: "index",
      projectId: largeProjectId,
      inboxArchive: { mode: "include", userId },
      includeAgentCreatedTasks: true,
      includeRoutineExecutions: true,
      sortField: "updated",
      sortDir: "desc",
    });
    expect(pagedIds).toEqual(oracle.slice(0, 200).map((r) => r.id));
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
});
