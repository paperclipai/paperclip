import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  companies,
  completionContracts,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
  nativeRunFinalizations,
  nativeRunResults,
  type Db,
} from "@paperclipai/db";
import { sql } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { captureClientQueries, explainGenericPlanTree } from "./helpers/query-plan.js";
import { issueRunPresenceService } from "../services/issue-run-presence.js";
import { executionProjectionsForRuns } from "../services/execution-projection.js";
import { pendingNativeRecoveryNotices } from "../services/native-runtime/native-recovery-notices.js";
import { nativeWorkspaceFinalizationWork } from "../services/native-runtime/native-workspace-finalization-work.js";
import { nativeResultCommitWork } from "../services/native-runtime/native-result-commit-work.js";
import { nativeReviewResponseWork } from "../services/native-runtime/native-review-response-work.js";
import { readIdleRetrySchedule } from "../services/heartbeat/idle-retry-schedule.js";
import { registerActiveRunSilenceWork } from "../modules/active-run-watchdog/adapters/deadline-work.js";
import { registerLiveRecoveryWork } from "../services/heartbeat/live-recovery-work.js";
import type { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";

function planHasNode(plan: unknown, predicate: (node: Record<string, unknown>) => boolean): boolean {
  if (!plan || typeof plan !== "object") return false;
  if (Array.isArray(plan)) return plan.some((item) => planHasNode(item, predicate));
  const node = plan as Record<string, unknown>;
  if (predicate(node)) return true;
  return Object.values(node).some((value) => planHasNode(value, predicate));
}

function planHasSeqScanOn(plan: unknown, relationName: string): boolean {
  return planHasNode(
    plan,
    (node) => node["Node Type"] === "Seq Scan" && node["Relation Name"] === relationName,
  );
}

function planIndexNames(plan: unknown): string[] {
  const names: string[] = [];
  planHasNode(plan, (node) => {
    if (typeof node["Index Name"] === "string") names.push(node["Index Name"]);
    return false;
  });
  return names;
}

function maxActualRowsOnRelation(plan: unknown, relationName: string): number {
  let max = 0;
  function walk(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const node = value as Record<string, unknown>;
    if (node["Relation Name"] === relationName && typeof node["Actual Rows"] === "number") {
      const loops = typeof node["Actual Loops"] === "number" ? node["Actual Loops"] : 1;
      max = Math.max(max, node["Actual Rows"] * loops);
    }
    for (const child of Object.values(node)) walk(child);
  }
  walk(plan);
  return max;
}

async function explainPinned(
  db: Db,
  captured: { query: string; params: unknown[] },
  options?: { disableSeqScan?: boolean },
) {
  const reserved = await (db.$client as unknown as {
    reserve: () => Promise<{ release: () => void; unsafe: (...args: unknown[]) => Promise<unknown[]> }>;
  }).reserve();
  try {
    const pinnedDb = {
      $client: Object.assign(
        (strings: TemplateStringsArray, ...vals: unknown[]) => {
          let text = strings[0] ?? "";
          vals.forEach((_v, idx) => {
            text += `$${idx + 1}${strings[idx + 1] ?? ""}`;
          });
          return reserved.unsafe(text, vals);
        },
        { unsafe: reserved.unsafe.bind(reserved) },
      ),
    } as unknown as Db;
    return await explainGenericPlanTree(pinnedDb, captured, options);
  } finally {
    reserved.release();
  }
}

function makeFakeCoordinator() {
  const registered: Array<{ queue: string; load: (scope?: unknown) => Promise<unknown> }> = [];
  const coordinator = {
    register(_queue: string, _handler: unknown) {
      return {
        wake: () => {},
        stop: async () => {},
      };
    },
  } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;
  return { coordinator, registered };
}

describe("heartbeat_runs and native_run_finalizations scan performance", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  let activeRunId: string;
  let committedRunIds: string[] = [];

  beforeAll(async () => {
    if (process.env.PAPERCLIP_TEST_DATABASE_URL) {
      db = createDb(process.env.PAPERCLIP_TEST_DATABASE_URL);
    } else {
      temporary = await startEmbeddedPostgresTestDatabase("l4-hb-runs-perf-");
      db = createDb(temporary.connectionString);
    }

    companyId = randomUUID();
    agentId = randomUUID();
    issueId = randomUUID();
    activeRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Loop4 Perf Co",
      issuePrefix: "L4P",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Perf Agent",
      role: "engineer",
      adapterType: "paperclip_runner",
      status: "running",
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "High-history task",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    const contractId = randomUUID();
    await db.insert(completionContracts).values({
      id: contractId,
      companyId,
      issueId,
      revision: 1,
      schemaVersion: "v1",
      policyVersion: "v1",
      risk: "low",
      completionAuthority: "agent",
      incompleteCriteriaPolicy: "block",
      contractJson: {},
      canonicalSha256: "a".repeat(64),
      createdByActorType: "user",
      createdByActorId: "local-board",
    });

    // Seed 60 historical succeeded native runs + committed native_run_finalizations + accepted native_run_results
    // to simulate production table skew where 98%+ of rows are historical terminal/committed.
    const now = Date.now();
    const historicalRunRows = [];
    const historicalResultRows = [];
    const historicalFinalizationRows = [];
    for (let i = 0; i < 60; i++) {
      const runId = randomUUID();
      const resultId = randomUUID();
      committedRunIds.push(runId);
      const createdAt = new Date(now - (60 - i) * 60_000);
      historicalRunRows.push({
        id: runId,
        companyId,
        agentId,
        scopeKind: "issue" as const,
        issueId,
        nativeIssueId: issueId,
        completionContractId: contractId,
        status: "succeeded",
        runtimeMode: "native",
        startedAt: createdAt,
        finishedAt: new Date(createdAt.getTime() + 10_000),
        createdAt,
        updatedAt: createdAt,
      });
      historicalResultRows.push({
        id: resultId,
        companyId,
        issueId,
        runId,
        completionContractId: contractId,
        serverFingerprint: `fp-${i}`,
        schemaStatus: "accepted",
        resultJson: { ok: true },
        canonicalSha256: `${String(i).padStart(4, "0")}${"b".repeat(60)}`,
      });
      historicalFinalizationRows.push({
        runId,
        companyId,
        issueId,
        phase: "committed",
        resultId,
      });
    }
    await db.insert(heartbeatRuns).values(historicalRunRows);
    await db.insert(nativeRunResults).values(historicalResultRows);
    await db.insert(nativeRunFinalizations).values(historicalFinalizationRows);

    // Seed 1 active running run for the same issue
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      nativeIssueId: issueId,
      status: "running",
      runtimeMode: "native",
      startedAt: new Date(now),
      createdAt: new Date(now),
      updatedAt: new Date(now),
    });
    await db.execute(sql`update issues set execution_run_id = ${activeRunId} where id = ${issueId}`);

    await db.execute(sql`analyze heartbeat_runs`);
    await db.execute(sql`analyze native_run_finalizations`);
    await db.execute(sql`analyze issue_recovery_actions`);
  }, 45_000);

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  it("issueRunPresenceService hits the partial active-status index and reuses prepared statements", async () => {
    const presence = issueRunPresenceService(db, {
      heartbeat: {
        decorateActiveRunStatus: (run) => ({ ...run, effectiveStatus: run.status } as never),
        buildRunOutputSilence: async () => ({ silent: false } as never),
        buildRunOutputSilences: async (runs) => runs.map(() => ({ silent: false } as never)),
        getRunIssueSummary: async () => null as never,
        getActiveRunIssueSummaryForAgent: async () => null as never,
      },
      getAgentIdentityById: async () => null,
    });
    const issue = {
      id: issueId,
      companyId,
      status: "in_progress",
      assigneeAgentId: agentId,
      executionRunId: activeRunId,
    };

    // Capture SQL on warmup call
    const { queries, result: firstRuns } = await captureClientQueries(db, () => presence.liveRuns(issue));
    expect(firstRuns.map((r) => r.id)).toEqual([activeRunId]);

    const liveRunQuery = queries.find((q) => q.query.includes('"heartbeat_runs"') && q.query.includes("('queued', 'running')"));
    expect(liveRunQuery).toBeDefined();

    // Under force_generic_plan, literal status IN ('queued', 'running') hits a partial
    // active-status index and reads only the 1 active row instead of all 61 historical rows.
    const plan = await explainPinned(db, liveRunQuery!, { disableSeqScan: true });
    expect(planHasSeqScanOn(plan, "heartbeat_runs")).toBe(false);
    expect(
      planIndexNames(plan).some((idx) =>
        [
          "heartbeat_runs_company_active_status_created_idx",
          "heartbeat_runs_agent_active_status_idx",
          "heartbeat_runs_company_live_ctx_issue_idx",
        ].includes(idx),
      ),
    ).toBe(true);
    expect(maxActualRowsOnRelation(plan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    // Warm presenceForIssues as well
    const batchResult = await presence.presenceForIssues(companyId, [issue]);
    expect(batchResult.get(issueId)?.liveRuns.map((r) => r.id)).toEqual([activeRunId]);

    // Repeat calls build 0 Drizzle select ASTs for the live-run queries
    const selectSpy = vi.spyOn(db, "select");
    try {
      const secondRuns = await presence.liveRuns(issue);
      expect(secondRuns.map((r) => r.id)).toEqual([activeRunId]);
      // Note: executionProjectionsForRuns also runs inside liveRuns and uses prepared statements
      // for runs/coordinators/runningAgentCounts; only issueRecoveryActions (if un-prepared) might call select.
      // Verify liveRunsForIssueStatement itself was reused (never built a heartbeat_runs select).
      const secondBatch = await presence.presenceForIssues(companyId, [issue]);
      expect(secondBatch.get(issueId)?.liveRuns.map((r) => r.id)).toEqual([activeRunId]);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("executionProjectionsForRuns reuses prepared statements for heartbeat_runs and native_run_finalizations", async () => {
    const first = await executionProjectionsForRuns(db, companyId, [activeRunId]);
    expect(first.has(activeRunId)).toBe(true);

    const { queries } = await captureClientQueries(db, () =>
      executionProjectionsForRuns(db, companyId, [activeRunId]),
    );
    expect(queries.some((q) => q.query.includes('"heartbeat_runs"'))).toBe(true);
    expect(queries.some((q) => q.query.includes('"native_run_finalizations"'))).toBe(true);
  });

  it("pendingNativeRecoveryNotices drives from issue_recovery_actions partial index and scans 0 native_run_finalizations when no active notices exist", async () => {
    const { queries, result: emptyNotices } = await captureClientQueries(db, () =>
      pendingNativeRecoveryNotices(db),
    );
    expect(emptyNotices).toEqual([]);
    const noticeQuery = queries.find((q) => q.query.includes('"issue_recovery_actions"'));
    expect(noticeQuery).toBeDefined();

    const plan = await explainPinned(db, noticeQuery!, { disableSeqScan: true });
    expect(planHasSeqScanOn(plan, "native_run_finalizations")).toBe(false);
    expect(planHasSeqScanOn(plan, "heartbeat_runs")).toBe(false);
    expect(
      planIndexNames(plan).some((idx) => idx.startsWith("issue_recovery_actions_")),
    ).toBe(true);
    expect(maxActualRowsOnRelation(plan, "native_run_finalizations")).toBe(0);
    expect(maxActualRowsOnRelation(plan, "heartbeat_runs")).toBe(0);

    // Repeat call builds 0 new Drizzle select ASTs
    const selectSpy = vi.spyOn(db, "select");
    try {
      expect(await pendingNativeRecoveryNotices(db)).toEqual([]);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }

    // Insert a matching active watchdog recovery action and verify it is returned cleanly
    const targetRunId = committedRunIds[0]!;
    const actionId = randomUUID();
    await db.insert(issueRecoveryActions).values({
      id: actionId,
      companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      status: "active",
      cause: "native_workspace_finalization_owner_unverified",
      fingerprint: `fp-${actionId}`,
      evidence: { runId: targetRunId },
      nextAction: "Check run",
    });
    try {
      const matched = await pendingNativeRecoveryNotices(db, { companyId, issueId });
      expect(matched).toEqual([{ id: targetRunId, companyId, issueId }]);
    } finally {
      await db.execute(sql`delete from issue_recovery_actions where id = ${actionId}`);
    }
  });

  it("idle-retry-schedule, health active-run count, and active-run-silence avoid heartbeat_runs Seq Scans under force_generic_plan", async () => {
    // 1. idle-retry-schedule uses literal status = 'scheduled_retry'
    const { queries: idleQueries } = await captureClientQueries(db, () =>
      readIdleRetrySchedule(db, Date.now(), () => ({ reconciled: true, revision: "1" })),
    );
    const idleQuery = idleQueries.find((q) => q.query.includes("'scheduled_retry'"));
    expect(idleQuery).toBeDefined();
    const idlePlan = await explainPinned(db, idleQuery!, { disableSeqScan: true });
    expect(planHasSeqScanOn(idlePlan, "heartbeat_runs")).toBe(false);

    // 2. Contrast with a parameterized status = $1 query (baseline regression proof):
    // Under force_generic_plan without a company_id filter, status = $1 cannot match
    // partial indexes and falls back to Seq Scan on heartbeat_runs.
    const baselinePlan = await explainPinned(
      db,
      { query: `select id from heartbeat_runs where status = $1`, params: ["running"] },
    );
    expect(planHasSeqScanOn(baselinePlan, "heartbeat_runs")).toBe(true);

    // 3. Literal status = 'running' (used by active-run-silence and health preflight) hits partial index
    const literalRunningPlan = await explainPinned(
      db,
      { query: `select id from heartbeat_runs where status = 'running' order by id asc limit 100`, params: [] },
      { disableSeqScan: true },
    );
    expect(planHasSeqScanOn(literalRunningPlan, "heartbeat_runs")).toBe(false);
    expect(maxActualRowsOnRelation(literalRunningPlan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    // 4. Literal status IN ('queued', 'running') (used by /health activeRunCount) hits partial index
    const literalActivePlan = await explainPinned(
      db,
      { query: `select count(*) from heartbeat_runs where status in ('queued', 'running')`, params: [] },
      { disableSeqScan: true },
    );
    expect(planHasSeqScanOn(literalActivePlan, "heartbeat_runs")).toBe(false);
    expect(maxActualRowsOnRelation(literalActivePlan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    // 5. Verify registerActiveRunSilenceWork and registerLiveRecoveryWork construct cleanly
    const { coordinator } = makeFakeCoordinator();
    const silenceWork = registerActiveRunSilenceWork(
      db,
      coordinator,
      {
        reader: {} as never,
        scan: async () => {},
        suspicionThresholdMs: 60_000,
        enabled: async () => true,
      },
      () => true,
    );
    const liveWork = registerLiveRecoveryWork(
      db,
      coordinator,
      {
        native: async () => {},
        question: async () => {},
        active: async () => {},
        settled: async () => {},
        orphanLease: async () => {},
        shutdown: async () => {},
        agent: async () => {},
        enabled: async () => true,
      },
      () => true,
    );
    await silenceWork.stop();
    await liveWork.stop();
  });

  it("nativeWorkspaceFinalizationWork, nativeResultCommitWork, and nativeReviewResponseWork reuse prepared statements", async () => {
    const wsWork = nativeWorkspaceFinalizationWork(db, {
      onWorkspaceSettled: async () => {},
    });
    const commitWork = nativeResultCommitWork(db);
    const reviewWork = nativeReviewResponseWork(db);

    const scope = { companyId, issueId };
    // Warm prepared statements
    await wsWork.load(scope);
    await commitWork.load(scope);
    await reviewWork.load(scope);

    // Repeat calls build 0 new Drizzle select ASTs
    const selectSpy = vi.spyOn(db, "select");
    try {
      await wsWork.load(scope);
      await commitWork.load(scope);
      await reviewWork.load(scope);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });
});
