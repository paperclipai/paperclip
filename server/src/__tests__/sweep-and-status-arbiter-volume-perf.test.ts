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
  companies,
  completionContracts,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issueRelations,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  statusDecisionEffects,
  statusDecisions,
  workAssessments,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { findPendingNativeStatusEffects, registerNativePendingEffectWork } from "../services/native-runtime/native-pending-effect-work.js";
import { nativeStatusReassessmentWork } from "../services/native-runtime/native-status-reassessment-work.js";
import { assignedWorkSweep } from "../services/recovery/assigned-work-sweep.js";
import { recoveryService } from "../services/recovery/service.js";
import { registerIssueRecoveryWork } from "../services/recovery/work.js";

function createTestCoordinator() {
  const tasks = new Map<string, {
    run: (signal: AbortSignal) => Promise<unknown>;
    onSettled?: (hints?: ReadonlySet<string>) => void;
    onStop?: () => void;
  }>();
  const coordinator = {
    register(queue: string, task: {
      run: (signal: AbortSignal) => Promise<unknown>;
      onSettled?: (hints?: ReadonlySet<string>) => void;
      onStop?: () => void;
    }) {
      tasks.set(queue, task);
      return {
        wake: () => undefined,
        stop: async () => { task.onStop?.(); },
      };
    },
    nextWakeAt: () => null,
    stop: async () => undefined,
  };
  return {
    coordinator: coordinator as unknown as Parameters<typeof registerIssueRecoveryWork>[1],
    async runQueue(queue: string, hints?: string[]) {
      const task = tasks.get(queue);
      if (!task) throw new Error(`Unknown queue ${queue}`);
      if (hints) task.onSettled?.(new Set(hints));
      await task.run(new AbortController().signal);
    },
  };
}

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
  Plans?: ExplainPlanNode[];
};

function collectRelationMetrics(root: ExplainPlanNode, relationName: string) {
  let rowsExamined = 0;
  let seqScans = 0;
  const indexes = new Set<string>();
  const collectChildIndexes = (node: ExplainPlanNode) => {
    if (node["Index Name"]) indexes.add(node["Index Name"]);
    node.Plans?.forEach(collectChildIndexes);
  };
  const visit = (node: ExplainPlanNode) => {
    if (node["Relation Name"] === relationName) {
      const loops = node["Actual Loops"] ?? 1;
      rowsExamined += loops * (
        (node["Actual Rows"] ?? 0)
        + (node["Rows Removed by Filter"] ?? 0)
        + (node["Rows Removed by Index Recheck"] ?? 0)
      );
      if (node["Node Type"] === "Seq Scan") seqScans += 1;
      if (node["Index Name"]) indexes.add(node["Index Name"]);
      if (node["Node Type"] === "Bitmap Heap Scan") node.Plans?.forEach(collectChildIndexes);
    }
    node.Plans?.forEach(visit);
  };
  visit(root);
  return { rowsExamined, seqScans, indexes: [...indexes] };
}

describeEmbeddedPostgres("sweep and status arbiter query volume regressions", () => {
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let capture = false;
  const capturedQueries: Array<{ query: string; parameters: unknown[] }> = [];

  async function explainCaptured(entry: { query: string; parameters: unknown[] }): Promise<ExplainPlanNode> {
    const result = await db.$client.unsafe(
      `explain (analyze, format json) ${entry.query}`,
      entry.parameters as never[],
    );
    const plan = (result[0] as unknown as { "QUERY PLAN": Array<{ Plan: ExplainPlanNode }> })["QUERY PLAN"][0]!.Plan;
    return plan;
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-sweep-arbiter-vol-");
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
  }, 60_000);

  afterEach(async () => {
    capture = false;
    capturedQueries.length = 0;
    await db.execute(sql`truncate companies cascade`);
  });

  afterAll(async () => {
    await db?.$client.end();
    await tempDb?.cleanup();
  });

  async function seedNativeHistory(opts: { runCount: number; addPendingEffectOnLast?: boolean }) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Sweep Perf Co",
      issuePrefix: `SP${companyId.slice(0, 5)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Native Worker",
      adapterType: "paperclip_runner",
      status: "idle",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Native History Task",
      status: "in_progress",
      statusVersion: opts.runCount,
      assigneeAgentId: agentId,
    });
    const [contract] = await db.insert(completionContracts).values({
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "paperclip.completion-contract.v1",
      policyVersion: "test",
      risk: "standard",
      completionAuthority: "server_arbiter",
      incompleteCriteriaPolicy: "preserve_non_terminal",
      contractJson: { revision: "test", objective: "Work", criteria: [] },
      canonicalSha256: randomUUID().replaceAll("-", ""),
      createdByActorType: "system",
      createdByActorId: "test",
    }).returning({ id: completionContracts.id });

    let lastDecisionId: string | null = null;
    let lastRunId: string | null = null;
    for (let i = 1; i <= opts.runCount; i++) {
      const runId = randomUUID();
      const resultId = randomUUID();
      const assessmentId = randomUUID();
      const decisionId = randomUUID();
      const createdAt = new Date(Date.now() - (opts.runCount - i + 1) * 60_000);

      await db.insert(heartbeatRuns).values({
        id: runId,
        companyId,
        agentId,
        invocationSource: "assignment",
        status: "succeeded",
        runtimeMode: "native",
        nativeIssueId: issueId,
        completionContractId: contract!.id,
        contextSnapshot: { issueId },
        createdAt,
        startedAt: createdAt,
        finishedAt: new Date(createdAt.getTime() + 5_000),
      });
      await db.insert(nativeRunResults).values({
        id: resultId,
        companyId,
        issueId,
        runId,
        completionContractId: contract!.id,
        turnId: `turn-${i}`,
        serverFingerprint: `fp-${i}-${randomUUID()}`,
        canonicalSha256: `sha-${i}-${randomUUID().replaceAll("-", "")}`,
        schemaStatus: "accepted",
        resultJson: {
          result: { schema: "paperclip.run_result.v1", reportedWorkDisposition: "yielded", summary: "ok" },
          terminal: { state: "succeeded", reportedWorkDisposition: "yielded" },
        },
        createdAt,
      });
      await db.insert(workAssessments).values({
        id: assessmentId,
        companyId,
        issueId,
        runId,
        contractId: contract!.id,
        resultId,
        triggerKind: "run_result",
        triggerActorCompanyId: companyId,
        policyVersion: "v1",
        priorIssueStatus: "in_progress",
        priorStatusVersion: i - 1,
        priorDecisionId: lastDecisionId,
        assessmentJson: { attentionRequests: [] },
        inputDigest: `input-${i}-${randomUUID()}`,
        createdAt,
      });
      await db.insert(statusDecisions).values({
        id: decisionId,
        companyId,
        issueId,
        runId,
        assessmentId,
        decisionVersion: i,
        policyVersion: "v1",
        fromStatus: "in_progress",
        toStatus: "in_progress",
        reasonCode: "live_continuation_registered",
        decisionJson: { statusAction: "transition", projectedStatusVersion: i },
        decisionDigest: `digest-${i}-${randomUUID()}`,
        applicationState: "applied",
        appliedAt: createdAt,
        createdAt,
      });
      await db.insert(nativeRunFinalizations).values({
        runId,
        companyId,
        issueId,
        phase: "committed",
        resultId,
        assessmentId,
        decisionId,
        createdAt,
        updatedAt: createdAt,
      });
      await db.insert(statusDecisionEffects).values({
        companyId,
        issueId,
        decisionId,
        ordinal: 0,
        effectKind: "enqueue_continuation",
        targetType: "agent_wakeup_request",
        idempotencyKey: `eff-${i}-${randomUUID()}`,
        payload: {},
        deliveryState: opts.addPendingEffectOnLast && i === opts.runCount ? "pending" : "delivered",
        deliveredAt: opts.addPendingEffectOnLast && i === opts.runCount ? null : createdAt,
      });
      lastDecisionId = decisionId;
      lastRunId = runId;
    }

    await db.update(issues).set({ lastStatusDecisionId: lastDecisionId }).where(eq(issues.id, issueId));
    await db.execute(sql`analyze native_run_finalizations, status_decisions, status_decision_effects, work_assessments, heartbeat_runs, issues`);
    return { companyId, agentId, issueId, lastDecisionId: lastDecisionId!, lastRunId: lastRunId! };
  }

  it("short-circuits native-pending-effect-work via partial index without scanning native_run_finalizations when empty", async () => {
    const { companyId } = await seedNativeHistory({ runCount: 50, addPendingEffectOnLast: false });

    capturedQueries.length = 0;
    capture = true;
    const emptyRows = await findPendingNativeStatusEffects(db, { companyId });
    capture = false;

    expect(emptyRows).toEqual([]);
    // Only the partial-index precheck on `status_decision_effects` ran; zero queries touched `native_run_finalizations`.
    expect(capturedQueries).toHaveLength(1);
    expect(capturedQueries[0]?.query).toMatch(/"status_decision_effects"/i);
    expect(capturedQueries.some((q) => /"native_run_finalizations"/i.test(q.query))).toBe(false);

    // Seed a single pending effect and verify it is found accurately via `decision_id IN (...)` without `EXISTS`.
    const seeded = await seedNativeHistory({ runCount: 20, addPendingEffectOnLast: true });
    capturedQueries.length = 0;
    capture = true;
    const pendingRows = await findPendingNativeStatusEffects(db, { companyId: seeded.companyId });
    capture = false;

    expect(pendingRows.map((r) => r.id)).toEqual([seeded.lastRunId]);
    expect(capturedQueries).toHaveLength(2);
    expect(capturedQueries[1]?.query).not.toMatch(/\bexists\s*\(\s*select\b/i);

    const harness = createTestCoordinator();
    const worker = registerNativePendingEffectWork(db, harness.coordinator, () => true);
    await worker.stop();
  });

  it("avoids per-row status_decision_effects probes and prunes superseded runs in nativeStatusReassessmentWork", async () => {
    const { companyId, issueId, lastDecisionId, lastRunId } = await seedNativeHistory({
      runCount: 40,
      addPendingEffectOnLast: false,
    });

    capturedQueries.length = 0;
    capture = true;
    const entries = await nativeStatusReassessmentWork(db).load({ companyId, issueId });
    capture = false;

    expect(entries).toEqual([]);
    // 1 partial-index precheck on `status_decision_effects` + 1 candidate query that omits `NOT EXISTS (... status_decision_effects ...)`.
    expect(capturedQueries).toHaveLength(2);
    expect(capturedQueries[0]?.query).toMatch(/"status_decision_effects"/i);
    expect(capturedQueries[1]?.query).not.toMatch(/"status_decision_effects"/i);
    // Superseded historical runs are pruned by `prior_decision_id is distinct from last_status_decision_id`.
    expect(capturedQueries[1]?.query).toMatch(/prior_decision_id.*is distinct from/i);

    // Correctness: changing the issue status makes the latest run a reassessment candidate.
    await db.update(issues).set({ status: "blocked", statusVersion: 41 }).where(eq(issues.id, issueId));
    const afterChange = await nativeStatusReassessmentWork(db).load({ companyId, issueId });
    expect(afterChange.map((e) => e.id)).toEqual([lastRunId]);

    // Correctness: adding a pending effect for that decision excludes it from reassessment.
    await db.insert(statusDecisionEffects).values({
      companyId,
      issueId,
      decisionId: lastDecisionId,
      ordinal: 1,
      effectKind: "enqueue_continuation",
      targetType: "agent_wakeup_request",
      idempotencyKey: `pending-${randomUUID()}`,
      payload: {},
      deliveryState: "pending",
    });
    const withPendingEffect = await nativeStatusReassessmentWork(db).load({ companyId, issueId });
    expect(withPendingEffect).toEqual([]);
  });

  it("eliminates full-table scans of historical resolved issue_recovery_actions during reconcileActiveRecoveryActions", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Recovery Actions Perf Co",
      issuePrefix: `RA${companyId.slice(0, 5)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Recovery Agent",
      adapterType: "paperclip_runner",
      status: "idle",
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
    });

    const historicalIssueIds: string[] = [];
    for (let i = 0; i < 200; i++) {
      historicalIssueIds.push(randomUUID());
    }
    await db.insert(issues).values(
      historicalIssueIds.map((id, idx) => ({
        id,
        companyId,
        title: `Done task ${idx}`,
        status: "done",
        assigneeAgentId: agentId,
      })),
    );
    await db.insert(issueRecoveryActions).values(
      historicalIssueIds.map((sourceIssueId, idx) => ({
        companyId,
        sourceIssueId,
        kind: "stranded_assigned_issue",
        status: "resolved",
        ownerType: "board",
        cause: "run_failed",
        fingerprint: `hist-${idx}`,
        outcome: "restored",
        nextAction: "Historical resolved recovery action payload text for realistic row width",
        evidence: { latestRunId: randomUUID(), routingPolicy: "board_escalation_no_takeover_v1" },
        resolvedAt: new Date(Date.now() - 3_600_000),
      })),
    );

    // One blocked issue with a resolved board-owned 'blocked' outcome and a waiting dependent issue.
    const blockedIssueId = randomUUID();
    const waiterIssueId = randomUUID();
    await db.insert(issues).values([
      { id: blockedIssueId, companyId, title: "Blocked blocker", status: "blocked", assigneeAgentId: agentId },
      { id: waiterIssueId, companyId, title: "Waiting dependent", status: "todo", assigneeAgentId: agentId },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockedIssueId,
      relatedIssueId: waiterIssueId,
      type: "blocks",
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: blockedIssueId,
      kind: "stranded_assigned_issue",
      status: "resolved",
      ownerType: "board",
      cause: "run_failed",
      fingerprint: "stalled-blocker",
      outcome: "blocked",
      nextAction: "Review failure and retry",
      evidence: {},
      resolvedAt: new Date(),
    });

    await db.execute(sql`analyze issue_recovery_actions, issues, issue_relations`);

    const woken: Array<{ agentId: string; reason: string; issueId: unknown }> = [];
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, opts) => {
        woken.push({ agentId: targetAgentId, reason: opts?.reason ?? "", issueId: opts?.payload?.issueId });
        return { id: randomUUID() } as never;
      },
    });

    capturedQueries.length = 0;
    capture = true;
    const result = await recovery.reconcileActiveRecoveryActions({ companyId });
    capture = false;

    // Correctness: waiter of stalled blocked issue was woken!
    expect(result.blockerStallWakes).toBe(1);
    expect(woken).toHaveLength(1);
    expect(woken[0]?.issueId).toBe(waiterIssueId);

    // Performance: previously ran 8 queries on `issue_recovery_actions` scanning all 201 rows 6+ times (>1,200 rows read).
    // Now we combine pending wake scans, skip duplicate setup_failed scans, and split readStalls into indexed active + blocked-issue lookups.
    const recoveryActionQueries = capturedQueries.filter((q) => /"issue_recovery_actions"/i.test(q.query));
    expect(recoveryActionQueries.length).toBeLessThanOrEqual(5);
    let totalRecoveryRowsExamined = 0;
    for (const q of recoveryActionQueries) {
      const plan = await explainCaptured(q);
      totalRecoveryRowsExamined += collectRelationMetrics(plan, "issue_recovery_actions").rowsExamined;
    }
    // Only the single coalesced pending-wake scan touches the 201 historical resolved rows;
    // the active/escalated and blocked-issue stall queries stay indexed (<250 rows total vs >1,200 before).
    expect(totalRecoveryRowsExamined).toBeLessThan(250);
  });

  it("batches assigned-work-sweep loadFacts across a batch and uses the active partial index for agent_wakeup_requests", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Assigned Work Batch Co",
      issuePrefix: `AW${companyId.slice(0, 5)}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Batch Agent",
      adapterType: "paperclip_runner",
      status: "idle",
      runtimeConfig: { heartbeat: { wakeOnDemand: true } },
    });

    const issueIds: string[] = [];
    for (let i = 0; i < 15; i++) issueIds.push(randomUUID());
    await db.insert(issues).values(
      issueIds.map((id, idx) => ({
        id,
        companyId,
        title: `Assigned task ${idx}`,
        status: "in_progress",
        assigneeAgentId: agentId,
        createdAt: new Date(Date.now() - 10 * 60_000),
        updatedAt: new Date(Date.now() - 10 * 60_000),
      })),
    );
    // Seed 150 historical completed wakeup requests across these issues so non-partial index scans are expensive.
    await db.insert(agentWakeupRequests).values(
      Array.from({ length: 150 }, (_, idx) => ({
        companyId,
        agentId,
        source: "automation",
        status: "completed",
        payload: { issueId: issueIds[idx % issueIds.length], padding: "x".repeat(512) },
        finishedAt: new Date(Date.now() - 30 * 60_000),
      })),
    );
    await db.execute(sql`analyze issues, agent_wakeup_requests, agents`);

    const enqueued: string[] = [];
    const sweep = assignedWorkSweep(db, {
      enqueueWakeup: async (_agentId, opts) => {
        enqueued.push(String(opts.payload.issueId));
        return { id: randomUUID() };
      },
    });

    // 1. Verify listSuspects uses the active partial index on agent_wakeup_requests (0 historical completed rows examined).
    capturedQueries.length = 0;
    capture = true;
    const suspects = await sweep.listSuspects({ companyId }, null, 50);
    capture = false;
    expect(suspects).toHaveLength(15);
    expect(capturedQueries).toHaveLength(1);
    const listSuspectsPlan = await explainCaptured(capturedQueries[0]!);
    const wakeMetrics = collectRelationMetrics(listSuspectsPlan, "agent_wakeup_requests");
    expect(wakeMetrics.rowsExamined).toBe(0);
    expect(wakeMetrics.seqScans).toBe(0);

    // 2. Verify registerIssueRecoveryWork batches loadFacts across the 15 suspects in a single pass.
    // Give each issue a paused session goal so listSuspects lets them through and evaluateAssignedWork returns 'ok'
    // (pure read-path batching measurement without mutating).
    const { agentTaskSessions } = await import("@paperclipai/db");
    await db.insert(agentTaskSessions).values(
      issueIds.map((id) => ({
        companyId,
        agentId,
        adapterType: "paperclip_runner",
        taskKey: id,
        goalStatus: "paused",
        goalDesiredState: "paused",
      })),
    );

    const harness = createTestCoordinator();
    const reg = registerIssueRecoveryWork(
      db,
      harness.coordinator,
      {
        stranded: async () => undefined,
        orphanBlockers: async () => undefined,
        recoveryActions: async () => undefined,
        dependencies: async () => ({ enqueueFailed: 0 }),
        locks: async () => undefined,
        watchdogs: async () => ({ incomplete: 0 }),
        schedulingSuppressed: async () => false,
        assignedWork: sweep,
      },
      () => true,
    );

    // Run one pass of the assignedWork worker for this company.
    capturedQueries.length = 0;
    capture = true;
    await harness.runQueue("assigned-work-invariant", [JSON.stringify({ companyId, everyTask: true })]);
    capture = false;
    await reg.stop();

    // Before batching: 15 issues * ~28 queries = ~420 SELECT queries.
    // After batching: 1 loadIssues + 1 batched loadFacts (~18 queries) + small overhead < 60 queries!
    expect(capturedQueries.length).toBeLessThan(65);
    expect(enqueued).toEqual([]);
  });
});
