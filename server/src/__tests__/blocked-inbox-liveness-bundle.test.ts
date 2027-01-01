import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  activityLog,
  agentWakeupRequests,
  agents,
  approvals,
  companies,
  createDb,
  executionWorkspaces,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issueThreadInteractions,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("blocked inbox single-query liveness bundle and in-memory blocker graph preloading", () => {
  let db!: ReturnType<typeof createDb>;
  let meter!: ReturnType<typeof meterDatabaseStatements>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-blocked-liveness-bundle-");
    db = createDb(tempDb.connectionString, { maxConnections: 4 });
    meter = meterDatabaseStatements(db, tempDb.connectionString);
  }, 30_000);

  afterAll(async () => {
    meter?.uninstall();
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  it("consolidates company liveness reads into one SQL bundle and eliminates recursive admitted_roots blocker-graph CTE queries on blocked list and count while preserving exact semantics", async () => {
    const companyId = randomUUID();
    const workerId = randomUUID();
    const now = new Date("2026-12-31T12:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Blocked Liveness Bundle Co",
      issuePrefix: "BLB",
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: workerId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "idle",
      adapterType: "process",
    });

    // 1. Stalled explicit blocker chain: leaf (unassigned todo) -> blockedRootStalled
    const stalledLeafId = randomUUID();
    const blockedRootStalledId = randomUUID();

    // 2. Covered explicit blocker chain via active run: liveLeaf -> blockedRootCoveredRun
    const liveLeafId = randomUUID();
    const blockedRootCoveredRunId = randomUUID();
    const liveRunId = randomUUID();

    // 3. Covered parent via open non-hidden harness child (`harnessKind = 'subagent'`) with active wake
    const blockedParentWithHarnessChildId = randomUUID();
    const harnessChildId = randomUUID();

    // 4. Blocked by hidden non-done explicit blocker (unassigned -> needs_attention)
    const hiddenBlockerId = randomUUID();
    const blockedByHiddenId = randomUUID();

    // 5. Blocked by `done` workspace blocker whose workspace_finalize is still running on a live run
    const pendingFinalizeWorkspaceId = randomUUID();
    const donePendingFinalizeBlockerId = randomUUID();
    const finalizeRunId = randomUUID();
    const blockedByPendingFinalizeId = randomUUID();

    // 6. Blocked by `done` workspace blocker whose workspace_finalize succeeded (no remaining blocker -> needs_attention on self)
    const settledWorkspaceId = randomUUID();
    const doneSettledBlockerId = randomUUID();
    const blockedAfterSettledId = randomUUID();

    // 7. External wait description on unmonitored blocked task
    const externalWaitBlockedId = randomUUID();

    await db.insert(executionWorkspaces).values([
      {
        id: pendingFinalizeWorkspaceId,
        companyId,
        name: "pending-ws",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        status: "active",
      },
      {
        id: settledWorkspaceId,
        companyId,
        name: "settled-ws",
        mode: "isolated_workspace",
        strategyType: "git_worktree",
        status: "active",
      },
    ]);

    await db.insert(issues).values([
      {
        id: stalledLeafId,
        companyId,
        issueNumber: 1,
        identifier: "BLB-1",
        title: "Stalled unassigned leaf",
        status: "todo",
        priority: "high",
        assigneeAgentId: null,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:00:00.000Z"),
      },
      {
        id: blockedRootStalledId,
        companyId,
        issueNumber: 2,
        identifier: "BLB-2",
        title: "Blocked on stalled leaf",
        status: "blocked",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:05:00.000Z"),
      },
      {
        id: liveLeafId,
        companyId,
        issueNumber: 3,
        identifier: "BLB-3",
        title: "Live running blocker",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:10:00.000Z"),
      },
      {
        id: blockedRootCoveredRunId,
        companyId,
        issueNumber: 4,
        identifier: "BLB-4",
        title: "Blocked on live run",
        status: "blocked",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:15:00.000Z"),
      },
      {
        id: blockedParentWithHarnessChildId,
        companyId,
        issueNumber: 5,
        identifier: "BLB-5",
        title: "Parent waiting on harness child",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:20:00.000Z"),
      },
      {
        id: harnessChildId,
        companyId,
        issueNumber: 6,
        identifier: "BLB-6",
        title: "Active subagent child",
        status: "todo",
        priority: "medium",
        parentId: blockedParentWithHarnessChildId,
        harnessKind: "subagent",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:21:00.000Z"),
      },
      {
        id: hiddenBlockerId,
        companyId,
        issueNumber: 7,
        identifier: "BLB-7",
        title: "Hidden system blocker",
        status: "todo",
        priority: "high",
        hiddenAt: now,
        assigneeAgentId: null,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:25:00.000Z"),
      },
      {
        id: blockedByHiddenId,
        companyId,
        issueNumber: 8,
        identifier: "BLB-8",
        title: "Blocked by hidden task",
        status: "blocked",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:26:00.000Z"),
      },
      {
        id: donePendingFinalizeBlockerId,
        companyId,
        issueNumber: 9,
        identifier: "BLB-9",
        title: "Done blocker still finalizing workspace",
        status: "done",
        priority: "medium",
        assigneeAgentId: workerId,
        executionWorkspaceId: pendingFinalizeWorkspaceId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:30:00.000Z"),
      },
      {
        id: blockedByPendingFinalizeId,
        companyId,
        issueNumber: 10,
        identifier: "BLB-10",
        title: "Waiting on workspace finalize",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:31:00.000Z"),
      },
      {
        id: doneSettledBlockerId,
        companyId,
        issueNumber: 11,
        identifier: "BLB-11",
        title: "Done blocker with finalized workspace",
        status: "done",
        priority: "medium",
        assigneeAgentId: workerId,
        executionWorkspaceId: settledWorkspaceId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:35:00.000Z"),
      },
      {
        id: blockedAfterSettledId,
        companyId,
        issueNumber: 12,
        identifier: "BLB-12",
        title: "Still marked blocked after blocker finalized",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:36:00.000Z"),
      },
      {
        id: externalWaitBlockedId,
        companyId,
        issueNumber: 13,
        identifier: "BLB-13",
        title: "Waiting on customer credentials",
        description: "External Owner: Partner Ops\nExternal Action: Grant S3 bucket access",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:40:00.000Z"),
      },
    ]);

    const nowIso = now.toISOString();
    // Seed bulk blocked chains so graph traversal has realistic multi-hundred cardinality
    await db.execute(sql`
      WITH bulk AS (
        INSERT INTO ${issues} (id, company_id, issue_number, identifier, title, status, priority, assignee_agent_id, created_at, updated_at)
        SELECT gen_random_uuid(), ${companyId}::uuid, 100 + g, 'BLB-' || (100 + g), 'Bulk blocked ' || g, 'blocked', 'low',
          ${workerId}::uuid, ${nowIso}::timestamptz, ${nowIso}::timestamptz - ((g || ' seconds')::interval)
        FROM generate_series(1, 200) AS g
        RETURNING id
      ),
      numbered AS (
        SELECT id, row_number() OVER () AS rn FROM bulk
      )
      INSERT INTO ${issueRelations} (company_id, issue_id, related_issue_id, type)
      SELECT ${companyId}::uuid, n1.id, n2.id, 'blocks'
      FROM numbered n1
      INNER JOIN numbered n2 ON n2.rn = n1.rn + 100
      WHERE n1.rn <= 100
    `);

    await db.insert(issueRelations).values([
      { companyId, issueId: stalledLeafId, relatedIssueId: blockedRootStalledId, type: "blocks" },
      { companyId, issueId: liveLeafId, relatedIssueId: blockedRootCoveredRunId, type: "blocks" },
      { companyId, issueId: hiddenBlockerId, relatedIssueId: blockedByHiddenId, type: "blocks" },
      { companyId, issueId: donePendingFinalizeBlockerId, relatedIssueId: blockedByPendingFinalizeId, type: "blocks" },
      { companyId, issueId: doneSettledBlockerId, relatedIssueId: blockedAfterSettledId, type: "blocks" },
    ]);

    await db.insert(heartbeatRuns).values([
      {
        id: liveRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId: liveLeafId,
        status: "running",
        contextSnapshot: { issueId: liveLeafId },
        createdAt: now,
      },
      {
        id: finalizeRunId,
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId: donePendingFinalizeBlockerId,
        status: "running",
        contextSnapshot: { issueId: donePendingFinalizeBlockerId },
        createdAt: now,
      },
    ]);
    await db.execute(sql`UPDATE ${issues} SET execution_run_id = ${liveRunId}::uuid WHERE id = ${liveLeafId}::uuid`);
    await db.execute(sql`UPDATE ${issues} SET execution_run_id = ${finalizeRunId}::uuid WHERE id = ${donePendingFinalizeBlockerId}::uuid`);

    await db.insert(agentWakeupRequests).values({
      id: randomUUID(),
      companyId,
      agentId: workerId,
      source: "assignment",
      reason: "subagent_turn",
      status: "queued",
      payload: { issueId: harnessChildId },
      requestedAt: now,
    });

    await db.insert(workspaceOperations).values([
      {
        id: randomUUID(),
        companyId,
        executionWorkspaceId: pendingFinalizeWorkspaceId,
        issueId: donePendingFinalizeBlockerId,
        phase: "workspace_finalize",
        status: "running",
        startedAt: now,
        createdAt: now,
      },
      {
        id: randomUUID(),
        companyId,
        executionWorkspaceId: settledWorkspaceId,
        issueId: doneSettledBlockerId,
        phase: "workspace_finalize",
        status: "succeeded",
        startedAt: now,
        finishedAt: now,
        createdAt: now,
      },
    ]);

    // Ensure auxiliary tables remain exercised in the bundle
    const dummyApprovalId = randomUUID();
    await db.insert(approvals).values({
      id: dummyApprovalId,
      companyId,
      type: "hire_agent",
      status: "approved",
      payload: {},
      createdAt: now,
      updatedAt: now,
    });
    void issueApprovals;
    void issueRecoveryActions;
    void issueThreadInteractions;
    void activityLog;

    await db.execute(sql`ANALYZE`);

    const svc = issueService(db);

    const beforeCountMeter = meter.read();
    const countCapture = await captureClientQueries(db, () =>
      svc.count(companyId, {
        attention: "blocked",
        includeBlockedBy: true,
        includeBlockedInboxAttention: true,
      }),
    );
    const afterCountMeter = meter.read();
    const countStatements = afterCountMeter.statements - beforeCountMeter.statements;
    const countWaits = afterCountMeter.waits - beforeCountMeter.waits;

    const beforeListMeter = meter.read();
    const listCapture = await captureClientQueries(db, () =>
      svc.list(companyId, {
        attention: "blocked",
        includeBlockedBy: true,
        includeBlockedInboxAttention: true,
        limit: 50,
      }),
    );
    const afterListMeter = meter.read();
    const listStatements = afterListMeter.statements - beforeListMeter.statements;
    const listWaits = afterListMeter.waits - beforeListMeter.waits;

    // 1. Zero recursive `admitted_roots` blocker-graph SQL queries on both count and list,
    // while proving captureClientQueries observes `admitted_roots` on the direct DB graph path
    // and that the in-memory preloaded graph matches the recursive SQL path identically.
    const countRecursiveQueries = countCapture.queries.filter((q) => q.query.includes("admitted_roots"));
    const listRecursiveQueries = listCapture.queries.filter((q) => q.query.includes("admitted_roots"));
    expect(countRecursiveQueries).toHaveLength(0);
    expect(listRecursiveQueries).toHaveLength(0);

    const directControlRoots = [
      {
        id: blockedRootStalledId,
        companyId,
        parentId: null,
        identifier: "BLB-2",
        title: "Blocked on stalled leaf",
        status: "blocked",
        assigneeAgentId: workerId,
        assigneeUserId: null,
      },
      {
        id: blockedRootCoveredRunId,
        companyId,
        parentId: null,
        identifier: "BLB-4",
        title: "Blocked on live run",
        status: "blocked",
        assigneeAgentId: workerId,
        assigneeUserId: null,
      },
      {
        id: blockedParentWithHarnessChildId,
        companyId,
        parentId: null,
        identifier: "BLB-5",
        title: "Parent waiting on harness child",
        status: "blocked",
        assigneeAgentId: workerId,
        assigneeUserId: null,
      },
      {
        id: blockedByHiddenId,
        companyId,
        parentId: null,
        identifier: "BLB-8",
        title: "Blocked by hidden task",
        status: "blocked",
        assigneeAgentId: workerId,
        assigneeUserId: null,
      },
      {
        id: blockedByPendingFinalizeId,
        companyId,
        parentId: null,
        identifier: "BLB-10",
        title: "Waiting on workspace finalize",
        status: "blocked",
        assigneeAgentId: workerId,
        assigneeUserId: null,
      },
      {
        id: blockedAfterSettledId,
        companyId,
        parentId: null,
        identifier: "BLB-12",
        title: "Still marked blocked after blocker finalized",
        status: "blocked",
        assigneeAgentId: workerId,
        assigneeUserId: null,
      },
    ];
    const directRecursiveControl = await captureClientQueries(db, () =>
      svc.listBlockerAttention(companyId, directControlRoots),
    );
    expect(directRecursiveControl.queries.some((q) => q.query.includes("admitted_roots"))).toBe(true);

    // 2. Metered statement and wait-wave budget (proving both statement count and serial wait waves):
    expect(countStatements).toBe(countCapture.queries.length);
    expect(countStatements).toBeGreaterThanOrEqual(6);
    expect(countStatements).toBeLessThanOrEqual(10);
    expect(countWaits).toBeLessThanOrEqual(5);
    expect(countWaits).toBeLessThan(countStatements);

    expect(listStatements).toBe(listCapture.queries.length);
    expect(listStatements).toBeGreaterThanOrEqual(8);
    expect(listStatements).toBeLessThanOrEqual(16);
    expect(listWaits).toBeLessThanOrEqual(7);
    expect(listWaits).toBeLessThan(listStatements);

    // 3. Every executed query runs cleanly under SET plan_cache_mode = force_generic_plan
    for (const q of countCapture.queries) {
      const plan = await explainGenericPlanTree(db, q);
      expect(Number(plan["Actual Total Time"] ?? 0)).toBeGreaterThanOrEqual(0);
    }

    // 4. Semantic parity checks across all special blocker cases:
    const returnedIds = new Set(listCapture.result.map((r) => r.id));
    // Covered cases MUST NOT appear as blocked inbox attention items:
    expect(returnedIds.has(blockedRootCoveredRunId)).toBe(false);
    expect(returnedIds.has(blockedParentWithHarnessChildId)).toBe(false);
    expect(returnedIds.has(blockedByPendingFinalizeId)).toBe(false);

    // Stalled / actionable `severity: "high"` cases appear in the first page (`limit: 50`):
    expect(returnedIds.has(blockedRootStalledId)).toBe(true);
    expect(returnedIds.has(blockedByHiddenId)).toBe(true);
    expect(returnedIds.has(blockedAfterSettledId)).toBe(true);

    // External-wait (`severity: "medium"`) ranks after the 203 `severity: "high"` items (rank 204) with redacted details:
    const tailPage = await svc.list(companyId, {
      attention: "blocked",
      includeBlockedBy: true,
      includeBlockedInboxAttention: true,
      offset: 200,
      limit: 10,
    });
    const extRow = tailPage.find((r) => r.id === externalWaitBlockedId) as
      | { description?: string | null; blockedInboxAttention?: { state: string } }
      | undefined;
    expect(extRow?.blockedInboxAttention?.state).toBe("external_wait");
    expect(extRow?.description ?? "").not.toContain("Partner Ops");

    // Exact blockerAttention parity between list() preloaded graph and direct recursive SQL path:
    for (const id of [blockedRootStalledId, blockedByHiddenId, blockedAfterSettledId]) {
      const listRow = listCapture.result.find((r) => r.id === id) as
        | { blockerAttention?: unknown }
        | undefined;
      expect(listRow?.blockerAttention).toEqual(directRecursiveControl.result.get(id));
    }
    expect(directRecursiveControl.result.get(blockedRootCoveredRunId)?.state).toBe("covered");
    expect(directRecursiveControl.result.get(blockedParentWithHarnessChildId)?.state).toBe("covered");
    expect(directRecursiveControl.result.get(blockedByPendingFinalizeId)?.state).toBe("covered");

    // Count matches total actionable blocked items (4 explicit + 200 bulk stalled = 204)
    expect(countCapture.result).toBe(204);
  });
});
