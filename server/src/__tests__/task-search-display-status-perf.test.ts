import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents,
  companies,
  createDb,
  heartbeatRuns,
  issueComments,
  issueRecoveryActions,
  issueThreadInteractions,
  issues,
} from "@paperclipai/db";
import { companySearchQuerySchema, type IssueThreadInteractionPayload } from "@paperclipai/shared";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { companySearchService } from "../services/company-search.js";
import { issueDisplayStatusSql } from "../services/issue-display-status.js";
import { parseTaskSearch, taskSearchCtes, taskSearchScore } from "../services/task-search.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../services/workspace-restore-recovery-state.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_COMPANY_SEARCH_TEST_DATABASE_URL");
const embeddedPostgresSupport = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

type ExplainNode = {
  "Node Type"?: string;
  "Parent Relationship"?: string;
  "Relation Name"?: string;
  "Subplan Name"?: string;
  "CTE Name"?: string;
  Plans?: ExplainNode[];
};

function collectPlanNodes(root: ExplainNode | undefined): ExplainNode[] {
  if (!root) return [];
  const nodes: ExplainNode[] = [root];
  for (const child of root.Plans ?? []) {
    nodes.push(...collectPlanNodes(child));
  }
  return nodes;
}

function findCorrelatedSubplansOnTables(root: ExplainNode | undefined, tables: Set<string>): ExplainNode[] {
  const matches: ExplainNode[] = [];
  function walk(node: ExplainNode, insideCorrelatedSubplan: boolean) {
    const isSubplan = node["Parent Relationship"] === "SubPlan";
    const inSubplan = insideCorrelatedSubplan || isSubplan;
    if (inSubplan && node["Relation Name"] && tables.has(node["Relation Name"])) {
      matches.push(node);
    }
    for (const child of node.Plans ?? []) {
      walk(child, inSubplan);
    }
  }
  if (root) walk(root, false);
  return matches;
}

describeEmbeddedPostgres("taskSearchCtes includeDisplayStatus set-based optimization (PostgreSQL)", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  const companyId = randomUUID();
  const otherCompanyId = randomUUID();
  const agentId = randomUUID();
  const otherAgentId = randomUUID();
  const conversationAgentId = randomUUID();
  const issueIds: Record<string, string> = {};

  beforeAll(async () => {
    if (externalDatabaseUrl) {
      db = createDb(externalDatabaseUrl);
    } else {
      tempDb = await startEmbeddedPostgresTestDatabase("paperclip-task-search-display-status-");
      db = createDb(tempDb.connectionString);
    }

    await db.insert(companies).values([
      { id: companyId, name: "Search Perf Co", issuePrefix: "PERF" },
      { id: otherCompanyId, name: "Other Co", issuePrefix: "OTHR" },
    ]);
    await db.insert(agents).values([
      { id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "process" },
      { id: conversationAgentId, companyId, name: "Conv", role: "engineer", status: "idle", adapterType: "process" },
      { id: otherAgentId, companyId: otherCompanyId, name: "OtherWorker", role: "engineer", status: "idle", adapterType: "process" },
    ]);

    const baseTime = new Date(Date.UTC(2026, 0, 10, 12, 0, 0));
    const seedIssue = async (
      key: string,
      overrides: Partial<typeof issues.$inferInsert> = {},
    ) => {
      const id = randomUUID();
      issueIds[key] = id;
      await db.insert(issues).values({
        id,
        companyId,
        identifier: `PERF-${Object.keys(issueIds).length}`,
        title: `broadterm ${key}`,
        status: "in_progress",
        priority: "medium",
        assigneeAgentId: agentId,
        createdAt: baseTime,
        updatedAt: baseTime,
        ...overrides,
      });
      return id;
    };

    // 1. Non-in_progress status keeps its raw status.
    await seedIssue("raw_done", { status: "done" });
    await seedIssue("raw_todo", { status: "todo" });
    // 2. Unassigned or user-assigned in_progress keeps in_progress.
    await seedIssue("unassigned_ip", { assigneeAgentId: null });
    await seedIssue("user_assigned_ip", { assigneeUserId: "user-1" });
    // 3. Active queued/running heartbeat run -> in_progress.
    const activeRunIssueId = await seedIssue("active_run");
    await db.insert(heartbeatRuns).values({
      companyId,
      agentId,
      issueId: activeRunIssueId,
      scopeKind: "issue",
      status: "running",
      invocationSource: "assignment",
    });
    // 4. Active/escalated recovery action -> blocked.
    const activeRecoveryIssueId = await seedIssue("active_recovery");
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: activeRecoveryIssueId,
      kind: "workspace_recovery",
      cause: "native_workspace_sync_out_unrecoverable",
      fingerprint: `fp-active-${activeRecoveryIssueId}`,
      nextAction: "retry",
      status: "active",
      ownerAgentId: agentId,
    });
    // 5. Replay-blocked hold (non-legacy, conversationAgentId IS NULL) -> blocked.
    const replayHoldIssueId = await seedIssue("replay_hold");
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: replayHoldIssueId,
      kind: "workspace_recovery",
      cause: "native_restart_recovery_blocked",
      fingerprint: `fp-hold-${replayHoldIssueId}`,
      nextAction: "retry",
      status: "resolved",
      ownerAgentId: agentId,
      evidence: { automaticRecovery: { replay: "blocked" } },
    });
    // 6. Replay-blocked hold with conversationAgentId set -> NOT blocked (falls through to todo).
    const replayHoldConvIssueId = await seedIssue("replay_hold_with_conv", {
      assigneeAgentId: conversationAgentId,
      conversationAgentId,
      conversationUserId: "user-1",
      conversationState: "active",
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: replayHoldConvIssueId,
      kind: "workspace_recovery",
      cause: "native_restart_recovery_blocked",
      fingerprint: `fp-hold-conv-${replayHoldConvIssueId}`,
      nextAction: "retry",
      status: "resolved",
      ownerAgentId: agentId,
      evidence: { automaticRecovery: { replay: "blocked" } },
    });
    // 7. Replay-blocked hold with legacy schema -> NOT blocked (falls through to todo).
    const replayHoldLegacyIssueId = await seedIssue("replay_hold_legacy");
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: replayHoldLegacyIssueId,
      kind: "workspace_recovery",
      cause: "native_restart_recovery_blocked",
      fingerprint: `fp-hold-legacy-${replayHoldLegacyIssueId}`,
      nextAction: "retry",
      status: "resolved",
      ownerAgentId: agentId,
      evidence: {
        automaticRecovery: { replay: "blocked" },
        workspaceRestoreRecovery: { schema: LEGACY_WORKSPACE_RECOVERY_SCHEMA },
      },
    });
    // 8. Pending executionState -> in_review.
    await seedIssue("pending_exec_state", {
      executionState: { status: "pending", currentParticipant: { type: "user", userId: "user-1" } },
    });
    // 9. Active pending thread interaction -> in_review.
    const activeInteractionIssueId = await seedIssue("active_interaction");
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: activeInteractionIssueId,
      kind: "request_confirmation",
      status: "pending",
      title: "Confirm deploy",
      effectiveResolverPolicy: "anyone",
      effectiveResolverPolicySource: "requested",
      payload: { prompt: "Confirm deploy" } as unknown as IssueThreadInteractionPayload,
    });
    // 10. Historical answered ordinary question -> NOT in_review (falls through to todo).
    const historicalQuestionIssueId = await seedIssue("historical_question");
    await db.insert(issueThreadInteractions).values({
      companyId,
      issueId: historicalQuestionIssueId,
      kind: "ask_user_questions",
      status: "pending",
      title: "Which env?",
      effectiveResolverPolicy: "anyone",
      effectiveResolverPolicySource: "requested",
      payload: { questions: [{ id: "q1", prompt: "Which env?", options: [] }] } as unknown as IssueThreadInteractionPayload,
      createdAt: new Date(Date.UTC(2026, 0, 10, 12, 0, 0)),
    });
    await db.insert(issueComments).values({
      companyId,
      issueId: historicalQuestionIssueId,
      authorUserId: "user-1",
      body: "Use staging",
      createdAt: new Date(Date.UTC(2026, 0, 10, 12, 5, 0)),
    });
    // 11. Scheduled monitor -> monitoring.
    await seedIssue("scheduled_monitor", {
      monitorNextCheckAt: new Date(Date.UTC(2099, 0, 1, 0, 0, 0)),
      executionPolicy: { monitor: { intervalSeconds: 60 } },
      executionState: { monitor: { status: "scheduled" } },
    });
    // 12. Plain agent-assigned in_progress with no active signals -> todo.
    const staleIssueId = await seedIssue("stale_in_progress");
    // Cross-company running heartbeat run targeting a different company must never leak.
    await db.insert(heartbeatRuns).values({
      companyId: otherCompanyId,
      agentId: otherAgentId,
      issueId: staleIssueId,
      scopeKind: "issue",
      status: "running",
      invocationSource: "assignment",
    });

    // Bulk noise issues to ensure realistic planner behavior with many matched rows.
    const bulkRows = Array.from({ length: 120 }, (_, idx) => ({
      id: randomUUID(),
      companyId,
      identifier: `PERF-BULK-${idx + 1}`,
      title: `broadterm bulk task ${idx + 1}`,
      status: idx % 2 === 0 ? "in_progress" : "todo",
      priority: "low",
      assigneeAgentId: idx % 2 === 0 ? agentId : null,
      createdAt: baseTime,
      updatedAt: baseTime,
    }));
    await db.insert(issues).values(bulkRows);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("matches issueDisplayStatusSql() across all display status branches for text search and empty-query search", async () => {
    const referenceRows = await db
      .select({
        id: issues.id,
        displayStatus: issueDisplayStatusSql(),
      })
      .from(issues)
      .where(eq(issues.companyId, companyId));
    const expectedById = new Map(referenceRows.map((row) => [row.id, row.displayStatus]));

    // Sanity check that our seeded cases actually cover every distinct display status.
    expect(expectedById.get(issueIds.raw_done!)).toBe("done");
    expect(expectedById.get(issueIds.raw_todo!)).toBe("todo");
    expect(expectedById.get(issueIds.unassigned_ip!)).toBe("in_progress");
    expect(expectedById.get(issueIds.user_assigned_ip!)).toBe("in_progress");
    expect(expectedById.get(issueIds.active_run!)).toBe("in_progress");
    expect(expectedById.get(issueIds.active_recovery!)).toBe("blocked");
    expect(expectedById.get(issueIds.replay_hold!)).toBe("blocked");
    expect(expectedById.get(issueIds.replay_hold_with_conv!)).toBe("todo");
    expect(expectedById.get(issueIds.replay_hold_legacy!)).toBe("todo");
    expect(expectedById.get(issueIds.pending_exec_state!)).toBe("in_review");
    expect(expectedById.get(issueIds.active_interaction!)).toBe("in_review");
    expect(expectedById.get(issueIds.historical_question!)).toBe("todo");
    expect(expectedById.get(issueIds.scheduled_monitor!)).toBe("monitoring");
    expect(expectedById.get(issueIds.stale_in_progress!)).toBe("todo");

    // 1. Text search (n > 0)
    const textSearch = parseTaskSearch("broadterm");
    const textRows = await db.execute(sql`
      ${taskSearchCtes(companyId, textSearch, true, undefined, undefined, { includeDisplayStatus: true })}
      SELECT m.id, m.display_status AS "displayStatus" FROM matched m
    `) as unknown as Array<{ id: string; displayStatus: string }>;
    expect(textRows.length).toBe(referenceRows.length);
    for (const row of textRows) {
      expect(row.displayStatus, `text search mismatch for ${row.id}`).toBe(expectedById.get(row.id));
    }

    // 2. Empty-query search (n === 0)
    const emptySearch = parseTaskSearch("");
    const emptyRows = await db.execute(sql`
      ${taskSearchCtes(companyId, emptySearch, true, undefined, undefined, { includeDisplayStatus: true })}
      SELECT m.id, m.display_status AS "displayStatus" FROM matched m
    `) as unknown as Array<{ id: string; displayStatus: string }>;
    expect(emptyRows.length).toBe(referenceRows.length);
    for (const row of emptyRows) {
      expect(row.displayStatus, `empty search mismatch for ${row.id}`).toBe(expectedById.get(row.id));
    }

    // 3. companySearchService end-to-end (results + displayStatus facet counts + displayStatus filter)
    const service = companySearchService(db);
    const fullResp = await service.search(companyId, companySearchQuerySchema.parse({ q: "broadterm", limit: 50 }));
    const expectedFacetCounts: Record<string, number> = {};
    for (const status of expectedById.values()) {
      expectedFacetCounts[status] = (expectedFacetCounts[status] ?? 0) + 1;
    }
    expect(fullResp.filterOptionCounts.displayStatus).toEqual(expectedFacetCounts);
    for (const item of fullResp.results) {
      if (item.issue) {
        expect(item.issue.displayStatus).toBe(expectedById.get(item.issue.id));
      }
    }

    const blockedOnly = await service.search(
      companyId,
      companySearchQuerySchema.parse({ q: "broadterm", displayStatus: ["blocked"], limit: 50 }),
    );
    const blockedIds = blockedOnly.results.map((r) => r.id).sort();
    expect(blockedIds).toEqual([issueIds.active_recovery!, issueIds.replay_hold!].sort());
  });

  it("avoids per-row correlated SubPlans on heartbeat_runs, issue_recovery_actions, and issue_thread_interactions in EXPLAIN", async () => {
    const textSearch = parseTaskSearch("broadterm");
    const explainRows = await db.execute(sql`
      EXPLAIN (FORMAT JSON)
      ${taskSearchCtes(companyId, textSearch, true, undefined, undefined, { includeDisplayStatus: true })}
      SELECT m.id, m.display_status, ${taskSearchScore(textSearch)} AS score
      FROM matched m
      ORDER BY score DESC, m.updated_at DESC, m.id DESC
      LIMIT 25
    `) as unknown as Array<{ "QUERY PLAN": Array<{ Plan: ExplainNode }> }>;

    const rootPlan = explainRows[0]?.["QUERY PLAN"]?.[0]?.Plan;
    expect(rootPlan).toBeDefined();

    const correlatedDisplaySubplans = findCorrelatedSubplansOnTables(
      rootPlan,
      new Set(["heartbeat_runs", "issue_recovery_actions", "issue_thread_interactions"]),
    );
    expect(correlatedDisplaySubplans).toEqual([]);

    const allNodes = collectPlanNodes(rootPlan);
    const cteNames = new Set(allNodes.map((n) => n["CTE Name"]).filter(Boolean));
    expect(cteNames.has("display_active_runs")).toBe(true);
    expect(cteNames.has("display_active_recoveries")).toBe(true);
    expect(cteNames.has("display_replay_holds")).toBe(true);
    expect(cteNames.has("display_pending_interactions")).toBe(true);
  });
});
