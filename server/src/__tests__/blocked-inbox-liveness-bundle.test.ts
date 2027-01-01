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
import { createPreloadedBlockerGraphBuilder } from "../services/issue-blocker-attention-probe.js";
import { issueService } from "../services/issues.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

describeEmbeddedPostgres("blocked inbox liveness bundle, reachable pending-finalize scoping, and blocker-graph parity", () => {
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

  it("bundles auxiliary liveness queries, scopes done-workspace finalize checks to reachable blockers with O(1) bind params, and preserves exact parity and Date parsing", async () => {
    const companyId = randomUUID();
    const workerId = randomUUID();
    const now = new Date("2026-12-31T12:00:00.000Z");
    const approvalCreatedAt = new Date("2026-12-31T11:11:00.000Z");
    const interactionCreatedAt = new Date("2026-12-31T11:22:00.000Z");
    const handoffCreatedAt = new Date("2026-12-31T11:33:00.000Z");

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

    // 1. Multi-depth stalled chain + explicit-and-child duplicate edge + cycle:
    // stalledLeaf -> cyclicMidA <-> cyclicMidB -> blockedRootStalled (with cyclicMidB also a child of blockedRootStalled)
    const stalledLeafId = randomUUID();
    const cyclicMidAId = randomUUID();
    const cyclicMidBId = randomUUID();
    const blockedRootStalledId = randomUUID();

    // 2. Covered explicit blocker chain via active run: liveLeaf -> blockedRootCoveredRun
    const liveLeafId = randomUUID();
    const blockedRootCoveredRunId = randomUUID();
    const liveRunId = randomUUID();

    // 3. Covered parent via open non-hidden harness child (`harnessKind = 'subagent'`) with active wake
    const blockedParentWithHarnessChildId = randomUUID();
    const harnessChildId = randomUUID();

    // 3b. Covered parent -> open harness child -> hidden explicit blocker with queued wake (no wake on harness child itself!)
    const blockedParentViaHarnessHiddenWakeId = randomUUID();
    const harnessChildBlockedByHiddenId = randomUUID();
    const hiddenBlockerWithWakeUnderHarnessId = randomUUID();

    // 4. Blocked by hidden non-done explicit blocker (unassigned -> needs_attention)
    const hiddenBlockerId = randomUUID();
    const blockedByHiddenId = randomUUID();

    // 5. Multi-depth `done` pending-finalize workspace blocker at depth 2:
    // donePendingFinalizeBlocker (running finalize) -> intermediateBlockedId -> blockedByPendingFinalizeId
    const pendingFinalizeWorkspaceId = randomUUID();
    const donePendingFinalizeBlockerId = randomUUID();
    const finalizeRunId = randomUUID();
    const intermediateBlockedId = randomUUID();
    const blockedByPendingFinalizeId = randomUUID();

    // 6. Blocked by `done` workspace blocker whose workspace_finalize succeeded (no remaining blocker -> needs_attention on self)
    const settledWorkspaceId = randomUUID();
    const doneSettledBlockerId = randomUUID();
    const blockedAfterSettledId = randomUUID();

    // 7. Unrelated `done` workspace blocker on an already-`done` consumer task (MUST NOT be queried!)
    const unrelatedWorkspaceId = randomUUID();
    const unrelatedDoneWorkspaceBlockerId = randomUUID();
    const unrelatedDoneConsumerId = randomUUID();

    // 8. External wait description on unmonitored blocked task
    const externalWaitBlockedId = randomUUID();

    // 9. Auxiliary bundled queries: pending approval, pending interaction, board-escalated recovery action,
    // missing disposition handoff, and scheduled-retry-covered handoff
    const awaitingApprovalIssueId = randomUUID();
    const pendingApprovalId = randomUUID();
    const awaitingInteractionIssueId = randomUUID();
    const pendingInteractionId = randomUUID();
    const recoveryActionId = randomUUID();
    const recoveryCoveredLeafId = randomUUID();
    const blockedByRecoveryCoveredId = randomUUID();
    const missingDispositionIssueId = randomUUID();
    const scheduledRetryCoveredIssueId = randomUUID();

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
      {
        id: unrelatedWorkspaceId,
        companyId,
        name: "unrelated-ws",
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
        id: cyclicMidAId,
        companyId,
        issueNumber: 2,
        identifier: "BLB-2",
        title: "Cyclic intermediate A",
        status: "blocked",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:02:00.000Z"),
      },
      {
        id: blockedRootStalledId,
        companyId,
        issueNumber: 3,
        identifier: "BLB-3",
        title: "Blocked root on deep cyclic chain",
        status: "blocked",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:05:00.000Z"),
      },
      {
        id: cyclicMidBId,
        companyId,
        issueNumber: 4,
        identifier: "BLB-4",
        title: "Cyclic intermediate B (both child and explicit blocker)",
        status: "blocked",
        priority: "high",
        parentId: blockedRootStalledId,
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:04:00.000Z"),
      },
      {
        id: liveLeafId,
        companyId,
        issueNumber: 5,
        identifier: "BLB-5",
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
        issueNumber: 6,
        identifier: "BLB-6",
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
        issueNumber: 7,
        identifier: "BLB-7",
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
        issueNumber: 8,
        identifier: "BLB-8",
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
        id: blockedParentViaHarnessHiddenWakeId,
        companyId,
        issueNumber: 25,
        identifier: "BLB-25",
        title: "Parent covered by wake on hidden blocker behind harness child",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:22:00.000Z"),
      },
      {
        id: harnessChildBlockedByHiddenId,
        companyId,
        issueNumber: 26,
        identifier: "BLB-26",
        title: "Harness child blocked by hidden task with wake",
        status: "blocked",
        priority: "medium",
        parentId: blockedParentViaHarnessHiddenWakeId,
        harnessKind: "subagent",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:22:30.000Z"),
      },
      {
        id: hiddenBlockerWithWakeUnderHarnessId,
        companyId,
        issueNumber: 27,
        identifier: "BLB-27",
        title: "Hidden leaf with queued wake discovered via harness child",
        status: "todo",
        priority: "medium",
        hiddenAt: now,
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:23:00.000Z"),
      },
      {
        id: hiddenBlockerId,
        companyId,
        issueNumber: 9,
        identifier: "BLB-9",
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
        issueNumber: 10,
        identifier: "BLB-10",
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
        issueNumber: 11,
        identifier: "BLB-11",
        title: "Done blocker still finalizing workspace at depth 2",
        status: "done",
        priority: "medium",
        assigneeAgentId: workerId,
        executionWorkspaceId: pendingFinalizeWorkspaceId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:30:00.000Z"),
      },
      {
        id: intermediateBlockedId,
        companyId,
        issueNumber: 12,
        identifier: "BLB-12",
        title: "Intermediate task waiting on workspace finalize",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:30:30.000Z"),
      },
      {
        id: blockedByPendingFinalizeId,
        companyId,
        issueNumber: 13,
        identifier: "BLB-13",
        title: "Root waiting on depth-2 workspace finalize",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:31:00.000Z"),
      },
      {
        id: doneSettledBlockerId,
        companyId,
        issueNumber: 14,
        identifier: "BLB-14",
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
        issueNumber: 15,
        identifier: "BLB-15",
        title: "Still marked blocked after blocker finalized",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:36:00.000Z"),
      },
      {
        id: unrelatedDoneWorkspaceBlockerId,
        companyId,
        issueNumber: 16,
        identifier: "BLB-16",
        title: "Unrelated historical done workspace blocker",
        status: "done",
        priority: "low",
        assigneeAgentId: workerId,
        executionWorkspaceId: unrelatedWorkspaceId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T09:00:00.000Z"),
      },
      {
        id: unrelatedDoneConsumerId,
        companyId,
        issueNumber: 17,
        identifier: "BLB-17",
        title: "Already completed historical consumer",
        status: "done",
        priority: "low",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T09:05:00.000Z"),
      },
      {
        id: externalWaitBlockedId,
        companyId,
        issueNumber: 18,
        identifier: "BLB-18",
        title: "Waiting on customer credentials",
        description: "External Owner: Partner Ops\nExternal Action: Grant S3 bucket access",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:40:00.000Z"),
      },
      {
        id: awaitingApprovalIssueId,
        companyId,
        issueNumber: 19,
        identifier: "BLB-19",
        title: "Task awaiting pending board approval",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:45:00.000Z"),
      },
      {
        id: awaitingInteractionIssueId,
        companyId,
        issueNumber: 20,
        identifier: "BLB-20",
        title: "Task awaiting pending confirmation interaction",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:46:00.000Z"),
      },
      {
        id: recoveryCoveredLeafId,
        companyId,
        issueNumber: 21,
        identifier: "BLB-21",
        title: "Hidden leaf covered by active agent-owned recovery action",
        status: "todo",
        priority: "medium",
        hiddenAt: now,
        assigneeAgentId: null,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:47:00.000Z"),
      },
      {
        id: blockedByRecoveryCoveredId,
        companyId,
        issueNumber: 22,
        identifier: "BLB-22",
        title: "Blocked on recovery-covered leaf",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:48:00.000Z"),
      },
      {
        id: missingDispositionIssueId,
        companyId,
        issueNumber: 23,
        identifier: "BLB-23",
        title: "Task missing disposition after successful run",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:49:00.000Z"),
      },
      {
        id: scheduledRetryCoveredIssueId,
        companyId,
        issueNumber: 24,
        identifier: "BLB-24",
        title: "Task with handoff covered by scheduled retry",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: workerId,
        createdAt: now,
        updatedAt: new Date("2026-12-31T10:50:00.000Z"),
      },
    ]);

    const nowIso = now.toISOString();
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
      { companyId, issueId: stalledLeafId, relatedIssueId: cyclicMidAId, type: "blocks" },
      { companyId, issueId: cyclicMidAId, relatedIssueId: cyclicMidBId, type: "blocks" },
      { companyId, issueId: cyclicMidBId, relatedIssueId: cyclicMidAId, type: "blocks" },
      // Duplicate explicit `blocks` + child edge on (blockedRootStalledId, cyclicMidBId)
      { companyId, issueId: cyclicMidBId, relatedIssueId: blockedRootStalledId, type: "blocks" },
      { companyId, issueId: liveLeafId, relatedIssueId: blockedRootCoveredRunId, type: "blocks" },
      { companyId, issueId: hiddenBlockerId, relatedIssueId: blockedByHiddenId, type: "blocks" },
      { companyId, issueId: hiddenBlockerWithWakeUnderHarnessId, relatedIssueId: harnessChildBlockedByHiddenId, type: "blocks" },
      { companyId, issueId: donePendingFinalizeBlockerId, relatedIssueId: intermediateBlockedId, type: "blocks" },
      { companyId, issueId: intermediateBlockedId, relatedIssueId: blockedByPendingFinalizeId, type: "blocks" },
      { companyId, issueId: doneSettledBlockerId, relatedIssueId: blockedAfterSettledId, type: "blocks" },
      { companyId, issueId: unrelatedDoneWorkspaceBlockerId, relatedIssueId: unrelatedDoneConsumerId, type: "blocks" },
      { companyId, issueId: recoveryCoveredLeafId, relatedIssueId: blockedByRecoveryCoveredId, type: "blocks" },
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
      {
        id: randomUUID(),
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        nativeIssueId: scheduledRetryCoveredIssueId,
        status: "scheduled_retry",
        contextSnapshot: { issueId: scheduledRetryCoveredIssueId },
        createdAt: now,
      },
      {
        id: randomUUID(),
        companyId,
        agentId: workerId,
        scopeKind: "issue",
        status: "running",
        contextSnapshot: { recoveryActionId },
        createdAt: now,
      },
    ]);
    await db.execute(sql`UPDATE ${issues} SET execution_run_id = ${liveRunId}::uuid WHERE id = ${liveLeafId}::uuid`);
    await db.execute(sql`UPDATE ${issues} SET execution_run_id = ${finalizeRunId}::uuid WHERE id = ${donePendingFinalizeBlockerId}::uuid`);

    await db.insert(agentWakeupRequests).values([
      {
        id: randomUUID(),
        companyId,
        agentId: workerId,
        source: "assignment",
        reason: "subagent_turn",
        status: "queued",
        payload: { issueId: harnessChildId },
        requestedAt: now,
      },
      {
        id: randomUUID(),
        companyId,
        agentId: workerId,
        source: "assignment",
        reason: "hidden_blocker_turn",
        status: "queued",
        payload: { issueId: hiddenBlockerWithWakeUnderHarnessId },
        requestedAt: now,
      },
    ]);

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
      {
        id: randomUUID(),
        companyId,
        executionWorkspaceId: unrelatedWorkspaceId,
        issueId: unrelatedDoneWorkspaceBlockerId,
        phase: "workspace_finalize",
        status: "running",
        startedAt: now,
        createdAt: now,
      },
    ]);

    await db.insert(approvals).values({
      id: pendingApprovalId,
      companyId,
      type: "hire_agent",
      status: "pending",
      payload: { name: "Analyst" },
      createdAt: approvalCreatedAt,
      updatedAt: approvalCreatedAt,
    });
    await db.insert(issueApprovals).values({
      companyId,
      issueId: awaitingApprovalIssueId,
      approvalId: pendingApprovalId,
    });

    await db.insert(issueThreadInteractions).values({
      id: pendingInteractionId,
      companyId,
      issueId: awaitingInteractionIssueId,
      kind: "request_confirmation",
      status: "pending",
      continuationPolicy: "wake_assignee",
      createdByAgentId: workerId,
      title: "Confirm migration plan",
      payload: { version: 1, prompt: "Proceed?" },
      createdAt: interactionCreatedAt,
      updatedAt: interactionCreatedAt,
    });

    await db.insert(issueRecoveryActions).values({
      id: recoveryActionId,
      companyId,
      sourceIssueId: recoveryCoveredLeafId,
      kind: "execution_recovery",
      status: "active",
      ownerType: "agent",
      ownerAgentId: workerId,
      cause: "stalled_blocker",
      fingerprint: "blb-recovery-covered",
      nextAction: "Agent executing recovery run",
      createdAt: now,
      updatedAt: now,
    });

    await db.insert(activityLog).values([
      {
        id: randomUUID(),
        companyId,
        actorType: "system",
        actorId: "system",
        action: "issue.successful_run_handoff_required",
        entityType: "issue",
        entityId: missingDispositionIssueId,
        createdAt: handoffCreatedAt,
      },
      {
        id: randomUUID(),
        companyId,
        actorType: "system",
        actorId: "system",
        action: "issue.successful_run_handoff_required",
        entityType: "issue",
        entityId: scheduledRetryCoveredIssueId,
        createdAt: handoffCreatedAt,
      },
    ]);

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
    // while proving captureClientQueries observes `admitted_roots` on the direct DB graph path.
    expect(countCapture.queries.filter((q) => q.query.includes("admitted_roots"))).toHaveLength(0);
    expect(listCapture.queries.filter((q) => q.query.includes("admitted_roots"))).toHaveLength(0);

    // Unrelated done workspace blocker on an already-done consumer MUST NOT be fetched or checked:
    for (const q of [...countCapture.queries, ...listCapture.queries]) {
      const serializedParams = JSON.stringify(q.params);
      expect(serializedParams).not.toContain(unrelatedDoneWorkspaceBlockerId);
      expect(serializedParams).not.toContain(unrelatedWorkspaceId);
    }
    // Every count query and every liveness / workspace_operations query on list uses O(1) <= 10 bind parameters:
    for (const q of countCapture.queries) {
      expect(q.params.length).toBeLessThanOrEqual(10);
    }
    for (const q of listCapture.queries) {
      if (
        q.query.includes("_blocked_inbox_liveness_bundle") ||
        q.query.includes("_blocked_inbox_active_wakes") ||
        q.query.includes("workspace_operations")
      ) {
        expect(q.params.length).toBeLessThanOrEqual(10);
      }
    }

    const directControlRoots = [
      { id: cyclicMidAId, companyId, parentId: null, identifier: "BLB-2", title: "Cyclic intermediate A", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedRootStalledId, companyId, parentId: null, identifier: "BLB-3", title: "Blocked root on deep cyclic chain", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: cyclicMidBId, companyId, parentId: blockedRootStalledId, identifier: "BLB-4", title: "Cyclic intermediate B", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedRootCoveredRunId, companyId, parentId: null, identifier: "BLB-6", title: "Blocked on live run", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedParentWithHarnessChildId, companyId, parentId: null, identifier: "BLB-7", title: "Parent waiting on harness child", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedParentViaHarnessHiddenWakeId, companyId, parentId: null, identifier: "BLB-25", title: "Parent covered by wake on hidden blocker behind harness child", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedByHiddenId, companyId, parentId: null, identifier: "BLB-10", title: "Blocked by hidden task", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: intermediateBlockedId, companyId, parentId: null, identifier: "BLB-12", title: "Intermediate task waiting on workspace finalize", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedByPendingFinalizeId, companyId, parentId: null, identifier: "BLB-13", title: "Root waiting on depth-2 workspace finalize", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedAfterSettledId, companyId, parentId: null, identifier: "BLB-15", title: "Still marked blocked after blocker finalized", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
      { id: blockedByRecoveryCoveredId, companyId, parentId: null, identifier: "BLB-22", title: "Blocked on recovery-covered leaf", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null },
    ];
    const directRecursiveControl = await captureClientQueries(db, () =>
      svc.listBlockerAttention(companyId, directControlRoots),
    );
    expect(directRecursiveControl.queries.some((q) => q.query.includes("admitted_roots"))).toBe(true);

    // 2. Metered statement and wait-wave budget:
    expect(countStatements).toBe(countCapture.queries.length);
    expect(countStatements).toBeGreaterThanOrEqual(6);
    expect(countStatements).toBeLessThanOrEqual(11);
    expect(countWaits).toBeLessThanOrEqual(6);
    expect(countWaits).toBeLessThan(countStatements);

    expect(listStatements).toBe(listCapture.queries.length);
    expect(listStatements).toBeGreaterThanOrEqual(8);
    expect(listStatements).toBeLessThanOrEqual(17);
    expect(listWaits).toBeLessThanOrEqual(8);
    expect(listWaits).toBeLessThan(listStatements);

    // 3. Every executed query on BOTH count and list plans cleanly under SET plan_cache_mode = force_generic_plan
    for (const q of [...countCapture.queries, ...listCapture.queries]) {
      const plan = await explainGenericPlanTree(db, q);
      expect(Number(plan["Actual Total Time"] ?? 0)).toBeGreaterThanOrEqual(0);
    }

    // 4. Semantic parity across all covered, stalled, multi-depth, cyclic, and auxiliary cases:
    const fullList = await svc.list(companyId, {
      attention: "blocked",
      includeBlockedBy: true,
      includeBlockedInboxAttention: true,
      limit: 300,
    });
    expect(fullList.length).toBe(countCapture.result);

    const byId = new Map(
      fullList.map((row) => [
        row.id,
        row as typeof row & {
          blockerAttention?: unknown;
          blockedInboxAttention: {
            state: string;
            approvalId?: string | null;
            interactionId?: string | null;
            stoppedSinceAt: string | null;
          };
        },
      ]),
    );

    // Covered cases MUST NOT appear:
    expect(byId.has(blockedRootCoveredRunId)).toBe(false);
    expect(byId.has(blockedParentWithHarnessChildId)).toBe(false);
    expect(byId.has(blockedParentViaHarnessHiddenWakeId)).toBe(false);
    expect(byId.has(intermediateBlockedId)).toBe(false);
    expect(byId.has(blockedByPendingFinalizeId)).toBe(false);
    expect(byId.has(blockedByRecoveryCoveredId)).toBe(false);
    expect(byId.has(scheduledRetryCoveredIssueId)).toBe(false);

    // Actionable / stalled / decision / disposition / external-wait cases MUST appear with exact Date parsing:
    expect(byId.has(cyclicMidAId)).toBe(true);
    expect(byId.has(cyclicMidBId)).toBe(true);
    expect(byId.has(blockedRootStalledId)).toBe(true);
    expect(byId.has(blockedByHiddenId)).toBe(true);
    expect(byId.has(blockedAfterSettledId)).toBe(true);

    const approvalRow = byId.get(awaitingApprovalIssueId);
    expect(approvalRow?.blockedInboxAttention.state).toBe("awaiting_decision");
    expect(approvalRow?.blockedInboxAttention.approvalId).toBe(pendingApprovalId);
    expect(approvalRow?.blockedInboxAttention.stoppedSinceAt).toBe(approvalCreatedAt.toISOString());

    const interactionRow = byId.get(awaitingInteractionIssueId);
    expect(interactionRow?.blockedInboxAttention.state).toBe("awaiting_decision");
    expect(interactionRow?.blockedInboxAttention.interactionId).toBe(pendingInteractionId);
    expect(interactionRow?.blockedInboxAttention.stoppedSinceAt).toBe(interactionCreatedAt.toISOString());

    const dispositionRow = byId.get(missingDispositionIssueId);
    expect(dispositionRow?.blockedInboxAttention.state).toBe("missing_disposition");
    expect(dispositionRow?.blockedInboxAttention.stoppedSinceAt).toBe(handoffCreatedAt.toISOString());

    const extRow = byId.get(externalWaitBlockedId);
    expect(extRow?.blockedInboxAttention.state).toBe("external_wait");
    expect(extRow?.description ?? "").not.toContain("Partner Ops");

    // Exact blockerAttention parity across every root in directControlRoots:
    for (const root of directControlRoots) {
      const directState = directRecursiveControl.result.get(root.id);
      if (byId.has(root.id)) {
        expect(byId.get(root.id)?.blockerAttention).toEqual(directState);
      } else {
        expect(directState?.state).toBe("covered");
      }
    }
  });

  it("signals { status: 'capped' } when walkRowCap, maxEdges, or maxNodes is reached and falls back cleanly to canonical DB BFS", async () => {
    const companyId = randomUUID();
    const workerId = randomUUID();
    const now = new Date("2026-12-31T12:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Blocked Cap Fallback Co",
      issuePrefix: "BCF",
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

    const leafId = randomUUID();
    const midId = randomUUID();
    const rootId = randomUUID();
    await db.insert(issues).values([
      { id: leafId, companyId, issueNumber: 1, identifier: "BCF-1", title: "Leaf", status: "todo", priority: "high", assigneeAgentId: null, createdAt: now, updatedAt: now },
      { id: midId, companyId, issueNumber: 2, identifier: "BCF-2", title: "Mid", status: "blocked", priority: "high", assigneeAgentId: workerId, createdAt: now, updatedAt: now },
      { id: rootId, companyId, issueNumber: 3, identifier: "BCF-3", title: "Root", status: "blocked", priority: "high", assigneeAgentId: workerId, createdAt: now, updatedAt: now },
    ]);
    await db.insert(issueRelations).values([
      { companyId, issueId: leafId, relatedIssueId: midId, type: "blocks" },
      { companyId, issueId: midId, relatedIssueId: rootId, type: "blocks" },
    ]);

    const makeNode = (id: string, status = "blocked") => ({
      id,
      companyId,
      parentId: null,
      identifier: null,
      title: id,
      status,
      executionRunId: null,
      executionWorkspaceId: null,
      assigneeAgentId: null,
      assigneeUserId: null,
    });

    // 1. Tight maxNodes cap (`maxNodes: 2`) trips `walkRowCap` / `maxNodes` on a 3-node chain -> `{ status: "capped" }`
    const cappedByNodesBuilder = createPreloadedBlockerGraphBuilder({
      companyId,
      maxDepth: 8,
      maxNodes: 2,
      graphIssues: [makeNode(leafId, "todo"), makeNode(midId), makeNode(rootId)],
      openHarnessChildrenRows: [],
      extraExplicitBlockerRows: [],
      graphRelations: [
        { blockerIssueId: leafId, blockedIssueId: midId },
        { blockerIssueId: midId, blockedIssueId: rootId },
      ],
    });
    expect(cappedByNodesBuilder([{ id: rootId, companyId, status: "blocked" }])).toEqual({
      status: "capped",
    });

    // 2. Dense bipartite edges exceeding `maxEdges = maxNodes * 2` (`maxNodes: 4` -> `maxEdges: 8`) -> `{ status: "capped" }`
    const n1 = randomUUID();
    const n2 = randomUUID();
    const n3 = randomUUID();
    const r1 = randomUUID();
    const r2 = randomUUID();
    const r3 = randomUUID();
    const denseBuilder = createPreloadedBlockerGraphBuilder({
      companyId,
      maxDepth: 8,
      maxNodes: 4,
      graphIssues: [makeNode(n1, "todo"), makeNode(n2, "todo"), makeNode(n3, "todo"), makeNode(r1), makeNode(r2), makeNode(r3)],
      openHarnessChildrenRows: [],
      extraExplicitBlockerRows: [],
      graphRelations: [r1, r2, r3].flatMap((r) =>
        [n1, n2, n3].map((n) => ({ blockerIssueId: n, blockedIssueId: r })),
      ),
    });
    expect(
      denseBuilder([
        { id: r1, companyId, status: "blocked" },
        { id: r2, companyId, status: "blocked" },
        { id: r3, companyId, status: "blocked" },
      ]),
    ).toEqual({ status: "capped" });

    // 3. Passing `preloadedGraph: { status: "capped" }` into `listBlockerAttentionBatch` triggers
    // canonical depth-by-depth DB BFS fallback and produces the exact same classification as recursive SQL:
    const svc = issueService(db);
    const rootInput = [{ id: rootId, companyId, parentId: null, identifier: "BCF-3", title: "Root", status: "blocked", assigneeAgentId: workerId, assigneeUserId: null }];
    const fallbackBatch = await svc.listBlockerAttentionBatch(companyId, rootInput, db, {
      preloadedGraph: { status: "capped" },
    });
    const canonicalBatch = await svc.listBlockerAttentionBatch(companyId, rootInput, db);
    expect(fallbackBatch.attention.get(rootId)).toEqual(canonicalBatch.attention.get(rootId));
    expect(fallbackBatch.attention.get(rootId)?.terminalBlockerIssueId).toBe(leafId);
  });
});
