import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@ai-sdk/openai", () => ({
  createOpenAI: vi.fn(() => vi.fn()),
}));
vi.mock("@ai-sdk/anthropic", () => ({}));
vi.mock("@ai-sdk/google", () => ({}));
vi.mock("@ai-sdk/xai", () => ({}));
vi.mock("@ai-sdk/amazon-bedrock", () => ({}));
vi.mock("@openrouter/ai-sdk-provider", () => ({
  createOpenRouter: vi.fn(() => vi.fn()),
}));

import {
  agents,
  agentWakeupRequests,
  approvals,
  companies,
  createDb,
  heartbeatRuns,
  issueApprovals,
  issueRecoveryActions,
  issueRelations,
  issues,
  issueThreadInteractions,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { recoveryService } from "../services/recovery/service.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

type ExplainPlanNode = {
  "Node Type"?: string;
  "Index Name"?: string;
  "Relation Name"?: string;
  "Actual Rows"?: number;
  "Actual Loops"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: ExplainPlanNode[];
};

function collectPlanMetrics(root: ExplainPlanNode) {
  let wakeupRowsExamined = 0;
  let runRowsExamined = 0;
  let sharedHitBlocks = 0;
  let sharedReadBlocks = 0;
  const wakeupIndexes = new Set<string>();
  const runIndexes = new Set<string>();

  const visit = (node: ExplainPlanNode) => {
    const loops = node["Actual Loops"] ?? 1;
    const examined =
      loops *
      ((node["Actual Rows"] ?? 0) +
        (node["Rows Removed by Filter"] ?? 0) +
        (node["Rows Removed by Index Recheck"] ?? 0));
    if (node["Relation Name"] === "agent_wakeup_requests") {
      wakeupRowsExamined += examined;
      if (node["Index Name"]) wakeupIndexes.add(node["Index Name"]);
    }
    if (node["Relation Name"] === "heartbeat_runs") {
      runRowsExamined += examined;
      if (node["Index Name"]) runIndexes.add(node["Index Name"]);
    }
    if (node["Shared Hit Blocks"] !== undefined) {
      sharedHitBlocks = Math.max(sharedHitBlocks, node["Shared Hit Blocks"]);
    }
    if (node["Shared Read Blocks"] !== undefined) {
      sharedReadBlocks = Math.max(sharedReadBlocks, node["Shared Read Blocks"]);
    }
    node.Plans?.forEach(visit);
  };
  visit(root);

  return {
    wakeupRowsExamined,
    runRowsExamined,
    sharedHitBlocks: root["Shared Hit Blocks"] ?? sharedHitBlocks,
    sharedReadBlocks: root["Shared Read Blocks"] ?? sharedReadBlocks,
    wakeupIndexes: [...wakeupIndexes],
    runIndexes: [...runIndexes],
  };
}

describeEmbeddedPostgres("reconcileActiveRecoveryActions readiness batching", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let capture = false;
  const capturedQueries: Array<{ query: string; parameters: unknown[] }> = [];

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-readiness-batch-");
    db = createDb(tempDb.connectionString, {
      maxConnections: 6,
      idleTimeoutSeconds: 0,
      maxLifetimeSeconds: 0,
    });
    db.$client.options.onnotice = () => {};
    db.$client.options.debug = (_connection, query, parameters) => {
      if (capture && /^\s*(select|with)\b/i.test(query)) {
        capturedQueries.push({ query, parameters: [...parameters] });
      }
    };
  }, 30_000);

  afterEach(async () => {
    capture = false;
    capturedQueries.length = 0;
    await db.execute(sql`truncate companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await tempDb?.cleanup();
  });

  async function seedBase() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Recovery Batch Test",
      issuePrefix: `RB${companyId.slice(0, 6)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Worker",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    return { companyId, agentId };
  }

  async function seedActiveAction(input: {
    companyId: string;
    agentId: string;
    issueId: string;
    label: string;
    ownerType?: "board" | "agent";
    wakePolicyType?: string;
  }) {
    const ownerType = input.ownerType ?? "board";
    const [action] = await db
      .insert(issueRecoveryActions)
      .values({
        companyId: input.companyId,
        sourceIssueId: input.issueId,
        kind: "stranded_assigned_issue",
        status: "active",
        ownerType,
        ownerAgentId: ownerType === "agent" ? input.agentId : null,
        cause: "stranded_assigned_issue",
        fingerprint: `fp-${input.label}-${randomUUID()}`,
        evidence: { systemRecovery: {} },
        nextAction: "review",
        wakePolicy: input.wakePolicyType ? { type: input.wakePolicyType } : null,
        attemptCount: 0,
        maxAttempts: ownerType === "board" ? null : 5,
      })
      .returning();
    return action!;
  }

  it("batches readiness checks across active recovery actions into one indexed query", async () => {
    const { companyId, agentId } = await seedBase();
    const noiseIssueId = randomUUID();
    await db.insert(issues).values({
      id: noiseIssueId,
      companyId,
      title: "Noise Issue",
      status: "in_progress",
    });

    const actionCount = 25;
    for (let i = 0; i < actionCount; i += 1) {
      const issueId = randomUUID();
      await db.insert(issues).values({
        id: issueId,
        companyId,
        title: `Board Escalated ${i}`,
        status: "todo",
      });
      await seedActiveAction({
        companyId,
        agentId,
        issueId,
        label: `board-${i}`,
        ownerType: "board",
      });
    }

    const nullIssueActiveWakeCount = 100;
    await db.execute(sql`insert into agent_wakeup_requests (company_id, agent_id, source, status, payload)
      select ${companyId}::uuid, ${agentId}::uuid, 'on_demand',
        case when n <= 250 then 'queued' else 'completed' end,
        case when n <= ${nullIssueActiveWakeCount}
          then jsonb_build_object('taskId', ${noiseIssueId}::text)
          else jsonb_build_object('issueId', ${noiseIssueId}::text)
        end
      from generate_series(1, 5000) n`);
    await db.execute(sql`insert into heartbeat_runs (company_id, agent_id, issue_id, status, context_snapshot)
      select ${companyId}::uuid, ${agentId}::uuid, ${noiseIssueId}::uuid,
        case when n <= 100 then 'queued' else 'succeeded' end,
        jsonb_build_object('issueId', ${noiseIssueId}::text)
      from generate_series(1, 5000) n`);
    await db.execute(sql`analyze agent_wakeup_requests`);
    await db.execute(sql`analyze heartbeat_runs`);
    await db.execute(sql`analyze issues`);
    await db.execute(sql`analyze issue_relations`);
    await db.execute(sql`analyze issue_thread_interactions`);
    await db.execute(sql`analyze issue_approvals`);
    await db.execute(sql`analyze approvals`);

    const startedAt = performance.now();
    capture = true;
    const result = await recoveryService(db, {
      enqueueWakeup: vi.fn().mockResolvedValue(true),
    }).reconcileActiveRecoveryActions({ companyId });
    capture = false;
    const elapsedMs = performance.now() - startedAt;

    expect(result.resolved).toBe(0);
    expect(result.requeued).toBe(0);

    const readinessQueries = capturedQueries.filter(
      ({ query }) =>
        !/issue_blocker_stalled:/.test(query) &&
        (/from "agent_wakeup_requests"/.test(query) ||
          /from "heartbeat_runs"/.test(query) ||
          (/from "issue_relations"/.test(query) && /"hasBlocker"/.test(query)) ||
          /where \("issues"\."company_id" = \$1 and "issues"\."parent_id"/.test(query)),
    );

    let totalWakeupRowsExamined = 0;
    let totalRunRowsExamined = 0;
    let totalSharedHitBlocks = 0;
    let totalSharedReadBlocks = 0;
    const wakeupIndexes = new Set<string>();
    const runIndexes = new Set<string>();

    for (const stmt of readinessQueries) {
      const explained = await db.$client.unsafe(
        "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) " + stmt.query,
        stmt.parameters as never[],
      );
      const plan = (explained[0]!["QUERY PLAN"] as Array<{ Plan: ExplainPlanNode }>)[0]!.Plan;
      const metrics = collectPlanMetrics(plan);
      totalWakeupRowsExamined += metrics.wakeupRowsExamined;
      totalRunRowsExamined += metrics.runRowsExamined;
      totalSharedHitBlocks += metrics.sharedHitBlocks;
      totalSharedReadBlocks += metrics.sharedReadBlocks;
      metrics.wakeupIndexes.forEach((idx) => wakeupIndexes.add(idx));
      metrics.runIndexes.forEach((idx) => runIndexes.add(idx));
    }

    process.stdout.write(
      JSON.stringify({
        activeRecoveryReadinessBatch: {
          actionCount,
          readinessQueryCount: readinessQueries.length,
          totalSelectCount: capturedQueries.length,
          elapsedMs: Number(elapsedMs.toFixed(2)),
          totalWakeupRowsExamined,
          totalRunRowsExamined,
          totalSharedHitBlocks,
          totalSharedReadBlocks,
          wakeupIndexes: [...wakeupIndexes],
          runIndexes: [...runIndexes],
        },
      }) + "\n",
    );

    expect(readinessQueries.length).toBe(1);
    expect(totalWakeupRowsExamined).toBeLessThanOrEqual(nullIssueActiveWakeCount);
    expect(totalRunRowsExamined).toBeLessThanOrEqual(actionCount);
    expect(wakeupIndexes.has("agent_wakeup_requests_company_active_issue_idx")).toBe(true);
    expect(wakeupIndexes.has("agent_wakeup_requests_company_active_null_issue_idx")).toBe(true);
    expect(runIndexes.has("heartbeat_runs_company_live_ctx_issue_idx")).toBe(true);
  }, 60_000);

  it("preserves exact resolution semantics across blockers, interactions, approvals, children, runs, and wakes", async () => {
    const { companyId, agentId } = await seedBase();

    const blockedByActiveIssueId = randomUUID();
    const activeBlockerId = randomUUID();
    const blockedByDoneIssueId = randomUUID();
    const doneBlockerId = randomUUID();
    const pendingInteractionIssueId = randomUUID();
    const answeredInteractionIssueId = randomUUID();
    const pendingApprovalIssueId = randomUUID();
    const approvedApprovalIssueId = randomUUID();
    const boardWithBlockerIssueId = randomUUID();
    const boardBlockerId = randomUUID();
    const runIssueIdMatchId = randomUUID();
    const runTaskIdMatchId = randomUUID();
    const runSameActionId = randomUUID();
    const wakeIssueIdMatchId = randomUUID();
    const wakeTaskIdMatchId = randomUUID();
    const wakeIssueIdOverridesTaskId = randomUUID();
    const wakeSameActionId = randomUUID();
    const openHealthyChildParentId = randomUUID();
    const openHealthyChildId = randomUUID();
    const hiddenChildParentId = randomUUID();
    const hiddenChildId = randomUUID();
    const monitorFutureIssueId = randomUUID();

    await db.insert(issues).values([
      { id: blockedByActiveIssueId, companyId, title: "Blocked by active", status: "todo" },
      { id: activeBlockerId, companyId, title: "Active blocker", status: "in_progress" },
      { id: blockedByDoneIssueId, companyId, title: "Blocked by done", status: "todo" },
      { id: doneBlockerId, companyId, title: "Done blocker", status: "done" },
      { id: pendingInteractionIssueId, companyId, title: "Pending interaction", status: "todo" },
      { id: answeredInteractionIssueId, companyId, title: "Answered interaction", status: "todo" },
      { id: pendingApprovalIssueId, companyId, title: "Pending approval", status: "todo" },
      { id: approvedApprovalIssueId, companyId, title: "Approved approval", status: "todo" },
      { id: boardWithBlockerIssueId, companyId, title: "Board with blocker", status: "todo" },
      { id: boardBlockerId, companyId, title: "Board blocker", status: "todo" },
      { id: runIssueIdMatchId, companyId, title: "Run issueId match", status: "todo" },
      { id: runTaskIdMatchId, companyId, title: "Run taskId match", status: "todo" },
      { id: runSameActionId, companyId, title: "Run same action", status: "todo" },
      { id: wakeIssueIdMatchId, companyId, title: "Wake issueId match", status: "todo" },
      { id: wakeTaskIdMatchId, companyId, title: "Wake taskId match", status: "todo" },
      { id: wakeIssueIdOverridesTaskId, companyId, title: "Wake issueId overrides taskId", status: "todo" },
      { id: wakeSameActionId, companyId, title: "Wake same action", status: "todo" },
      { id: openHealthyChildParentId, companyId, title: "Open healthy child parent", status: "todo" },
      { id: openHealthyChildId, companyId, title: "Open healthy child", status: "todo", parentId: openHealthyChildParentId },
      { id: hiddenChildParentId, companyId, title: "Hidden child parent", status: "todo" },
      { id: hiddenChildId, companyId, title: "Hidden child", status: "todo", parentId: hiddenChildParentId, hiddenAt: new Date("2026-01-01T00:00:00Z") },
      { id: monitorFutureIssueId, companyId, title: "Monitor future", status: "todo", monitorNextCheckAt: new Date("2099-01-01T00:00:00Z") },
    ]);

    await db.insert(issueRelations).values([
      { companyId, issueId: activeBlockerId, relatedIssueId: blockedByActiveIssueId, type: "blocks" },
      { companyId, issueId: doneBlockerId, relatedIssueId: blockedByDoneIssueId, type: "blocks" },
      { companyId, issueId: boardBlockerId, relatedIssueId: boardWithBlockerIssueId, type: "blocks" },
    ]);

    await db.insert(issueThreadInteractions).values([
      { companyId, issueId: pendingInteractionIssueId, kind: "ask_user_questions", status: "pending", payload: { version: 1, questions: [] } },
      { companyId, issueId: answeredInteractionIssueId, kind: "ask_user_questions", status: "answered", payload: { version: 1, questions: [] } },
    ]);

    const pendingApprovalId = randomUUID();
    const approvedApprovalId = randomUUID();
    await db.insert(approvals).values([
      { id: pendingApprovalId, companyId, type: "hire_agent", status: "pending", payload: {} },
      { id: approvedApprovalId, companyId, type: "hire_agent", status: "approved", payload: {} },
    ]);
    await db.insert(issueApprovals).values([
      { companyId, issueId: pendingApprovalIssueId, approvalId: pendingApprovalId },
      { companyId, issueId: approvedApprovalIssueId, approvalId: approvedApprovalId },
    ]);

    const aBlockedActive = await seedActiveAction({ companyId, agentId, issueId: blockedByActiveIssueId, label: "blocked-active", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });
    const aBlockedDone = await seedActiveAction({ companyId, agentId, issueId: blockedByDoneIssueId, label: "blocked-done", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });
    const aPendingInteraction = await seedActiveAction({ companyId, agentId, issueId: pendingInteractionIssueId, label: "pending-interaction", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });
    const aAnsweredInteraction = await seedActiveAction({ companyId, agentId, issueId: answeredInteractionIssueId, label: "answered-interaction", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });
    const aPendingApproval = await seedActiveAction({ companyId, agentId, issueId: pendingApprovalIssueId, label: "pending-approval", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });
    const aApprovedApproval = await seedActiveAction({ companyId, agentId, issueId: approvedApprovalIssueId, label: "approved-approval", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });
    const aBoardWithBlocker = await seedActiveAction({ companyId, agentId, issueId: boardWithBlockerIssueId, label: "board-blocker", ownerType: "board" });
    const aRunIssueId = await seedActiveAction({ companyId, agentId, issueId: runIssueIdMatchId, label: "run-issue-id", ownerType: "board" });
    const aRunTaskId = await seedActiveAction({ companyId, agentId, issueId: runTaskIdMatchId, label: "run-task-id", ownerType: "board" });
    const aRunSameAction = await seedActiveAction({ companyId, agentId, issueId: runSameActionId, label: "run-same-action", ownerType: "board" });
    const aWakeIssueId = await seedActiveAction({ companyId, agentId, issueId: wakeIssueIdMatchId, label: "wake-issue-id", ownerType: "board" });
    const aWakeTaskId = await seedActiveAction({ companyId, agentId, issueId: wakeTaskIdMatchId, label: "wake-task-id", ownerType: "board" });
    const aWakeIssueOverridesTask = await seedActiveAction({ companyId, agentId, issueId: wakeIssueIdOverridesTaskId, label: "wake-override", ownerType: "board" });
    const aWakeSameAction = await seedActiveAction({ companyId, agentId, issueId: wakeSameActionId, label: "wake-same-action", ownerType: "board" });
    const aHealthyChild = await seedActiveAction({ companyId, agentId, issueId: openHealthyChildParentId, label: "healthy-child", ownerType: "board" });
    const aHiddenChild = await seedActiveAction({ companyId, agentId, issueId: hiddenChildParentId, label: "hidden-child", ownerType: "board" });
    const aMonitorFuture = await seedActiveAction({ companyId, agentId, issueId: monitorFutureIssueId, label: "monitor-future", ownerType: "agent", wakePolicyType: "bounded_recovery_owner" });

    await db.insert(heartbeatRuns).values([
      { companyId, agentId, scopeKind: "issue", status: "queued", contextSnapshot: { issueId: runIssueIdMatchId } },
      { companyId, agentId, scopeKind: "issue", status: "scheduled_retry", contextSnapshot: { taskId: runTaskIdMatchId } },
      { companyId, agentId, scopeKind: "issue", status: "running", contextSnapshot: { issueId: runSameActionId, recoveryActionId: aRunSameAction.id } },
      { companyId, agentId, scopeKind: "issue", status: "queued", contextSnapshot: { issueId: openHealthyChildId } },
      { companyId, agentId, scopeKind: "issue", status: "queued", contextSnapshot: { issueId: hiddenChildId } },
    ]);

    await db.insert(agentWakeupRequests).values([
      { companyId, agentId, source: "on_demand", status: "queued", payload: { issueId: wakeIssueIdMatchId } },
      { companyId, agentId, source: "on_demand", status: "deferred_issue_execution", payload: { taskId: wakeTaskIdMatchId } },
      { companyId, agentId, source: "on_demand", status: "claimed", payload: { issueId: randomUUID(), taskId: wakeIssueIdOverridesTaskId } },
      { companyId, agentId, source: "on_demand", status: "queued", payload: { issueId: wakeSameActionId, recoveryActionId: aWakeSameAction.id } },
    ]);

    await recoveryService(db, {
      enqueueWakeup: vi.fn().mockResolvedValue(true),
    }).reconcileActiveRecoveryActions({ companyId });

    const allActions = await db
      .select({
        id: issueRecoveryActions.id,
        status: issueRecoveryActions.status,
        resolutionNote: issueRecoveryActions.resolutionNote,
      })
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.companyId, companyId));
    const byId = new Map(allActions.map((row) => [row.id, row]));

    expect(byId.get(aBlockedActive.id)).toMatchObject({ status: "resolved", resolutionNote: "durable_path_restored:blocker" });
    expect(byId.get(aBlockedDone.id)?.status).toBe("active");
    expect(byId.get(aPendingInteraction.id)).toMatchObject({ status: "resolved", resolutionNote: "durable_path_restored:interaction" });
    expect(byId.get(aAnsweredInteraction.id)?.status).toBe("active");
    expect(byId.get(aPendingApproval.id)).toMatchObject({ status: "resolved", resolutionNote: "durable_path_restored:approval" });
    expect(byId.get(aApprovedApproval.id)?.status).toBe("active");
    expect(byId.get(aBoardWithBlocker.id)?.status).toBe("active");
    expect(byId.get(aRunIssueId.id)).toMatchObject({ status: "resolved", resolutionNote: "new_source_execution_path" });
    expect(byId.get(aRunTaskId.id)).toMatchObject({ status: "resolved", resolutionNote: "new_source_execution_path" });
    expect(byId.get(aRunSameAction.id)?.status).toBe("active");
    expect(byId.get(aWakeIssueId.id)).toMatchObject({ status: "resolved", resolutionNote: "new_source_execution_path" });
    expect(byId.get(aWakeTaskId.id)).toMatchObject({ status: "resolved", resolutionNote: "new_source_execution_path" });
    expect(byId.get(aWakeIssueOverridesTask.id)?.status).toBe("active");
    expect(byId.get(aWakeSameAction.id)?.status).toBe("active");
    expect(byId.get(aHealthyChild.id)).toMatchObject({ status: "resolved", resolutionNote: "durable_path_restored:healthy_child" });
    expect(byId.get(aHiddenChild.id)?.status).toBe("active");
    expect(byId.get(aMonitorFuture.id)).toMatchObject({ status: "resolved", resolutionNote: "durable_path_restored:monitor" });
  }, 60_000);

  it("resolves a system-owned manual_retry recovery action when a newer run succeeds, and keeps it active when only an older run succeeded or a later run failed", async () => {
    const { companyId, agentId } = await seedBase();
    const recoveredIssueId = randomUUID();
    const stillWaitingIssueId = randomUUID();
    const reFailedIssueId = randomUUID();
    const latestFailedRunId = randomUUID();
    const actionCreatedAt = new Date("2026-12-29T17:41:29.745Z");
    const olderRunCreatedAt = new Date("2026-12-29T16:08:58.264Z");
    const newerRunCreatedAt = new Date("2026-12-29T17:41:52.850Z");
    const reFailedRunCreatedAt = new Date("2026-12-29T17:45:00.000Z");

    await db.insert(issues).values([
      { id: recoveredIssueId, companyId, title: "Chat recovered after outbox retry", status: "in_review", assigneeAgentId: agentId },
      { id: stillWaitingIssueId, companyId, title: "Task still waiting for manual retry", status: "blocked", assigneeAgentId: agentId },
      { id: reFailedIssueId, companyId, title: "Task succeeded once then failed again", status: "blocked", assigneeAgentId: agentId },
    ]);

    const [recoveredAction, waitingAction, reFailedAction] = await db
      .insert(issueRecoveryActions)
      .values([
        {
          companyId,
          sourceIssueId: recoveredIssueId,
          kind: "stranded_assigned_issue",
          status: "active",
          ownerType: "system",
          cause: "environment_provider_unavailable",
          fingerprint: `source_scoped_recovery:${companyId}:${recoveredIssueId}:environment_provider_unavailable`,
          evidence: { latestRunErrorCode: "environment_provider_unavailable" },
          nextAction: "The sandbox service was unavailable, so no agent work started. Press Retry once it is available again.",
          wakePolicy: { type: "manual_retry", reason: "environment_provider_unavailable", preservesSourceAssignee: true },
          createdAt: actionCreatedAt,
          updatedAt: actionCreatedAt,
        },
        {
          companyId,
          sourceIssueId: stillWaitingIssueId,
          kind: "stranded_assigned_issue",
          status: "active",
          ownerType: "system",
          cause: "environment_provider_unavailable",
          fingerprint: `source_scoped_recovery:${companyId}:${stillWaitingIssueId}:environment_provider_unavailable`,
          evidence: { latestRunErrorCode: "environment_provider_unavailable" },
          nextAction: "The sandbox service was unavailable, so no agent work started. Press Retry once it is available again.",
          wakePolicy: { type: "manual_retry", reason: "environment_provider_unavailable", preservesSourceAssignee: true },
          createdAt: actionCreatedAt,
          updatedAt: actionCreatedAt,
        },
        {
          // Reused by upsertSourceScoped after a newer failure: createdAt stays at T1,
          // while updatedAt/lastAttemptAt and evidence.latestRunId reflect the new failure at T3.
          companyId,
          sourceIssueId: reFailedIssueId,
          kind: "stranded_assigned_issue",
          status: "active",
          ownerType: "system",
          cause: "environment_provider_unavailable",
          fingerprint: `source_scoped_recovery:${companyId}:${reFailedIssueId}:environment_provider_unavailable`,
          evidence: { latestRunId: latestFailedRunId, latestRunErrorCode: "environment_provider_unavailable" },
          nextAction: "The sandbox service was unavailable, so no agent work started. Press Retry once it is available again.",
          wakePolicy: { type: "manual_retry", reason: "environment_provider_unavailable", preservesSourceAssignee: true },
          createdAt: actionCreatedAt,
          updatedAt: reFailedRunCreatedAt,
          lastAttemptAt: reFailedRunCreatedAt,
        },
      ])
      .returning();

    await db.insert(heartbeatRuns).values([
      {
        companyId,
        agentId,
        issueId: recoveredIssueId,
        scopeKind: "issue",
        status: "succeeded",
        createdAt: newerRunCreatedAt,
        startedAt: newerRunCreatedAt,
        finishedAt: new Date("2026-12-29T17:42:39.513Z"),
        contextSnapshot: { issueId: recoveredIssueId },
      },
      {
        companyId,
        agentId,
        issueId: stillWaitingIssueId,
        scopeKind: "issue",
        status: "succeeded",
        createdAt: olderRunCreatedAt,
        startedAt: olderRunCreatedAt,
        finishedAt: new Date("2026-12-29T16:11:14.719Z"),
        contextSnapshot: { issueId: stillWaitingIssueId },
      },
      {
        companyId,
        agentId,
        issueId: reFailedIssueId,
        scopeKind: "issue",
        status: "succeeded",
        createdAt: newerRunCreatedAt,
        startedAt: newerRunCreatedAt,
        finishedAt: new Date("2026-12-29T17:42:39.513Z"),
        contextSnapshot: { issueId: reFailedIssueId },
      },
      {
        id: latestFailedRunId,
        companyId,
        agentId,
        issueId: reFailedIssueId,
        scopeKind: "issue",
        status: "failed",
        errorCode: "environment_provider_unavailable",
        createdAt: reFailedRunCreatedAt,
        startedAt: reFailedRunCreatedAt,
        finishedAt: new Date("2026-12-29T17:45:30.000Z"),
        contextSnapshot: { issueId: reFailedIssueId },
      },
    ]);

    const enqueueWakeup = vi.fn().mockResolvedValue(true);
    await recoveryService(db, { enqueueWakeup }).reconcileActiveRecoveryActions({ companyId });

    const rows = await db
      .select({
        id: issueRecoveryActions.id,
        status: issueRecoveryActions.status,
        outcome: issueRecoveryActions.outcome,
        resolutionNote: issueRecoveryActions.resolutionNote,
      })
      .from(issueRecoveryActions)
      .where(eq(issueRecoveryActions.companyId, companyId));
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect(byId.get(recoveredAction!.id)).toMatchObject({
      status: "resolved",
      outcome: "restored",
      resolutionNote: "new_source_execution_path",
    });
    expect(byId.get(waitingAction!.id)?.status).toBe("active");
    expect(byId.get(reFailedAction!.id)?.status).toBe("active");
    expect(enqueueWakeup).not.toHaveBeenCalled();
  }, 60_000);
});
