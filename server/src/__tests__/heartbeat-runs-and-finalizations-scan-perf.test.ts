import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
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
import { healthRoutes } from "../routes/health.js";
import { DELIVERY_QUEUES } from "../services/delivery-work-notifications.js";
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

function maxScannedRowsOnRelation(plan: unknown, relationName: string): number {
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
      const filterRemoved = typeof node["Rows Removed by Filter"] === "number" ? node["Rows Removed by Filter"] : 0;
      const recheckRemoved =
        typeof node["Rows Removed by Index Recheck"] === "number" ? node["Rows Removed by Index Recheck"] : 0;
      max = Math.max(max, (node["Actual Rows"] + filterRemoved + recheckRemoved) * loops);
    }
    for (const child of Object.values(node)) walk(child);
  }
  walk(plan);
  return max;
}

function maxLoopsOnRelation(plan: unknown, relationName: string): number {
  let max = 0;
  function walk(value: unknown) {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      for (const item of value) walk(item);
      return;
    }
    const node = value as Record<string, unknown>;
    if (node["Relation Name"] === relationName && typeof node["Actual Loops"] === "number") {
      max = Math.max(max, node["Actual Loops"]);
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
  const runners = new Map<string, (signal: AbortSignal) => Promise<void>>();
  const coordinator = {
    register(queue: string, handler: { run: (signal: AbortSignal) => Promise<void> }) {
      runners.set(queue, handler.run);
      return {
        wake: () => {},
        stop: async () => {},
      };
    },
  } as unknown as ReturnType<typeof createDeliveryWorkCoordinator>;
  return {
    coordinator,
    async runQueue(queue: string) {
      const run = runners.get(queue);
      if (!run) throw new Error(`Queue ${queue} not registered`);
      await run(new AbortController().signal);
    },
  };
}

describe("heartbeat_runs and native_run_finalizations scan performance", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: Db;
  let companyId: string;
  let agentId: string;
  let issueId: string;
  let idleIssueId: string;
  let activeRunId: string;
  let companyScopedRunId: string;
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
    idleIssueId = randomUUID();
    activeRunId = randomUUID();
    companyScopedRunId = randomUUID();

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
    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        title: "High-history task",
        status: "in_progress",
        assigneeAgentId: agentId,
      },
      {
        id: idleIssueId,
        companyId,
        title: "Idle task",
        status: "todo",
      },
    ]);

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

    // Seed 1 active running run for issueId and 1 company-scoped run for isolated projection reuse testing
    await db.insert(heartbeatRuns).values([
      {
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
      },
      {
        id: companyScopedRunId,
        companyId,
        agentId,
        scopeKind: "company",
        issueId: null,
        nativeIssueId: null,
        status: "succeeded",
        runtimeMode: "native",
        startedAt: new Date(now - 5_000),
        finishedAt: new Date(now - 1_000),
        createdAt: new Date(now - 5_000),
        updatedAt: new Date(now - 1_000),
      },
    ]);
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
    const idleIssue = {
      id: idleIssueId,
      companyId,
      status: "todo",
      assigneeAgentId: null,
      executionRunId: null,
    };

    // Capture SQL on warmup call
    const { queries, result: firstRuns } = await captureClientQueries(db, () => presence.liveRuns(issue));
    expect(firstRuns.map((r) => r.id)).toEqual([activeRunId]);

    const liveRunQuery = queries.find((q) => q.query.includes('"heartbeat_runs"') && q.query.includes("('queued', 'running')"));
    expect(liveRunQuery).toBeDefined();

    // Under force_generic_plan, literal status IN ('queued', 'running') hits a partial
    // active-status index and scans only the active row (counting filtered/rechecked rows too).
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
    expect(maxScannedRowsOnRelation(plan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    // Warm presenceForIssues as well
    const batchResult = await presence.presenceForIssues(companyId, [issue]);
    expect(batchResult.get(issueId)?.liveRuns.map((r) => r.id)).toEqual([activeRunId]);

    // Repeat calls on idleIssue exercise liveRunsForIssueStatement and liveRunsForIssuesStatement
    // directly with zero downstream projection queries, proving 0 repeat Drizzle select AST builds.
    const selectSpy = vi.spyOn(db, "select");
    try {
      expect(await presence.liveRuns(idleIssue)).toEqual([]);
      const idleBatch = await presence.presenceForIssues(companyId, [idleIssue]);
      expect(idleBatch.get(idleIssueId)?.liveRuns).toEqual([]);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("executionProjectionsForRuns reuses prepared statements for heartbeat_runs and native_run_finalizations", async () => {
    // Warm prepared statements on companyScopedRunId (no issueId/queuedRuns, so only
    // executionProjectionRunsStatement and executionProjectionCoordinatorsStatement execute).
    const first = await executionProjectionsForRuns(db, companyId, [companyScopedRunId]);
    expect(first.has(companyScopedRunId)).toBe(true);

    const selectSpy = vi.spyOn(db, "select");
    try {
      const { queries, result: second } = await captureClientQueries(db, () =>
        executionProjectionsForRuns(db, companyId, [companyScopedRunId]),
      );
      expect(second.has(companyScopedRunId)).toBe(true);
      expect(queries.some((q) => q.query.includes('"heartbeat_runs"'))).toBe(true);
      expect(queries.some((q) => q.query.includes('"native_run_finalizations"'))).toBe(true);
      expect(selectSpy).not.toHaveBeenCalled();
    } finally {
      selectSpy.mockRestore();
    }
  });

  it("pendingNativeRecoveryNotices drives from issue_recovery_actions partial index and never executes native_run_finalizations or heartbeat_runs scans when empty", async () => {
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
    expect(maxLoopsOnRelation(plan, "native_run_finalizations")).toBe(0);
    expect(maxLoopsOnRelation(plan, "heartbeat_runs")).toBe(0);
    expect(maxScannedRowsOnRelation(plan, "native_run_finalizations")).toBe(0);
    expect(maxScannedRowsOnRelation(plan, "heartbeat_runs")).toBe(0);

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

  it("idle-retry-schedule, active-run-silence, live-recovery-work, and /health avoid heartbeat_runs Seq Scans and reuse prepared statements", async () => {
    // 1. Contrast baseline: parameterized status = $1 without company_id forces Seq Scan under force_generic_plan
    const baselinePlan = await explainPinned(
      db,
      { query: `select id from heartbeat_runs where status = $1`, params: ["running"] },
    );
    expect(planHasSeqScanOn(baselinePlan, "heartbeat_runs")).toBe(true);

    // 2. idle-retry-schedule emits literal status = 'scheduled_retry' and avoids Seq Scan
    const { queries: idleQueries } = await captureClientQueries(db, () =>
      readIdleRetrySchedule(db, Date.now(), () => ({ reconciled: true, revision: "1" })),
    );
    const idleQuery = idleQueries.find((q) => q.query.includes("'scheduled_retry'"));
    expect(idleQuery).toBeDefined();
    const idlePlan = await explainPinned(db, idleQuery!, { disableSeqScan: true });
    expect(planHasSeqScanOn(idlePlan, "heartbeat_runs")).toBe(false);
    expect(maxScannedRowsOnRelation(idlePlan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    // 3. registerActiveRunSilenceWork: invoke real registered load(), verify plan + prepared reuse
    const fakeCoord = makeFakeCoordinator();
    const silenceWork = registerActiveRunSilenceWork(
      db,
      fakeCoord.coordinator,
      {
        reader: {} as never,
        scan: async () => {},
        suspicionThresholdMs: 60 * 60_000,
        enabled: async () => true,
      },
      () => true,
    );
    const { queries: silenceQueries } = await captureClientQueries(db, () =>
      fakeCoord.runQueue(DELIVERY_QUEUES.activeRunSilence),
    );
    const silenceQuery = silenceQueries.find((q) => q.query.includes('"heartbeat_runs"'));
    expect(silenceQuery).toBeDefined();
    const silencePlan = await explainPinned(db, silenceQuery!, { disableSeqScan: true });
    expect(planHasSeqScanOn(silencePlan, "heartbeat_runs")).toBe(false);
    expect(maxScannedRowsOnRelation(silencePlan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    const silenceSelectSpy = vi.spyOn(db, "select");
    try {
      silenceWork.refresh("*");
      await fakeCoord.runQueue(DELIVERY_QUEUES.activeRunSilence);
      expect(silenceSelectSpy).not.toHaveBeenCalled();
    } finally {
      silenceSelectSpy.mockRestore();
      await silenceWork.stop();
    }

    // 4. registerLiveRecoveryWork: invoke real native, question, and active queues; verify plans + prepared reuse
    const liveCoord = makeFakeCoordinator();
    const liveWork = registerLiveRecoveryWork(
      db,
      liveCoord.coordinator,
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
    const liveQueues = [
      DELIVERY_QUEUES.nativeProcessSessions,
      DELIVERY_QUEUES.nativeQuestionCancellations,
      DELIVERY_QUEUES.activeExecutionRecovery,
    ] as const;
    const { queries: liveQueries } = await captureClientQueries(db, async () => {
      for (const q of liveQueues) await liveCoord.runQueue(q);
    });
    const activeRecoveryQuery = liveQueries.find(
      (q) => q.query.includes('"heartbeat_runs"') && q.query.includes("= 'running'"),
    );
    expect(activeRecoveryQuery).toBeDefined();
    const activeRecoveryPlan = await explainPinned(db, activeRecoveryQuery!, { disableSeqScan: true });
    expect(planHasSeqScanOn(activeRecoveryPlan, "heartbeat_runs")).toBe(false);
    expect(maxScannedRowsOnRelation(activeRecoveryPlan, "heartbeat_runs")).toBeLessThanOrEqual(2);

    const liveSelectSpy = vi.spyOn(db, "select");
    try {
      liveWork.wake();
      for (const q of liveQueues) await liveCoord.runQueue(q);
      expect(liveSelectSpy).not.toHaveBeenCalled();
    } finally {
      liveSelectSpy.mockRestore();
      await liveWork.stop();
    }

    // 5. /health route: invoke real healthRoutes with devServer status enabled and verify active-run count plan + prepared reuse
    const statusDir = await fs.mkdtemp(path.join(os.tmpdir(), "l4-health-perf-"));
    const statusFile = path.join(statusDir, "dev-server-status.json");
    const prevStatusFile = process.env.PAPERCLIP_DEV_SERVER_STATUS_FILE;
    const prevToken = process.env.PAPERCLIP_DEV_SERVER_STATUS_TOKEN;
    process.env.PAPERCLIP_DEV_SERVER_STATUS_FILE = statusFile;
    process.env.PAPERCLIP_DEV_SERVER_STATUS_TOKEN = "perf-health-token";
    try {
      await fs.writeFile(
        statusFile,
        JSON.stringify({
          enabled: true,
          restartRequired: false,
          restartReason: null,
          pendingChangedPaths: [],
          lastChangedAt: null,
          restarting: false,
        }),
      );
      const app = express();
      app.use((req, _res, next) => {
        (req as unknown as { actor: unknown }).actor = { type: "none", source: "none" };
        next();
      });
      app.use(
        "/health",
        healthRoutes(db, {
          deploymentMode: "authenticated",
          deploymentExposure: "private",
          authReady: true,
          companyDeletionEnabled: true,
          serverInfo: {
            processStartedAt: "2026-03-20T11:00:00.000Z",
            git: { available: false, unavailableReason: "git_unavailable" },
          },
        }),
      );

      const { queries: healthQueries } = await captureClientQueries(db, async () => {
        const res = await request(app)
          .get("/health")
          .set("X-Paperclip-Dev-Server-Status-Token", "perf-health-token");
        expect(res.status).toBe(200);
        expect(res.body.devServer?.activeRunCount).toBe(1);
      });
      const healthCountQuery = healthQueries.find(
        (q) => q.query.includes('"heartbeat_runs"') && q.query.includes("('queued', 'running')"),
      );
      expect(healthCountQuery).toBeDefined();
      const healthPlan = await explainPinned(db, healthCountQuery!, { disableSeqScan: true });
      expect(planHasSeqScanOn(healthPlan, "heartbeat_runs")).toBe(false);
      expect(maxScannedRowsOnRelation(healthPlan, "heartbeat_runs")).toBeLessThanOrEqual(2);

      // Repeat /health call must not rebuild a heartbeat_runs select AST
      const selectTables: unknown[] = [];
      const origSelect = db.select.bind(db);
      const healthSelectSpy = vi.spyOn(db, "select").mockImplementation((...args: Parameters<typeof db.select>) => {
        const builder = origSelect(...args);
        const origFrom = builder.from.bind(builder);
        builder.from = ((table: unknown) => {
          selectTables.push(table);
          return origFrom(table as never);
        }) as typeof builder.from;
        return builder;
      });
      try {
        const res2 = await request(app)
          .get("/health")
          .set("X-Paperclip-Dev-Server-Status-Token", "perf-health-token");
        expect(res2.status).toBe(200);
        expect(res2.body.devServer?.activeRunCount).toBe(1);
        expect(selectTables).not.toContain(heartbeatRuns);
      } finally {
        healthSelectSpy.mockRestore();
      }
    } finally {
      if (prevStatusFile === undefined) delete process.env.PAPERCLIP_DEV_SERVER_STATUS_FILE;
      else process.env.PAPERCLIP_DEV_SERVER_STATUS_FILE = prevStatusFile;
      if (prevToken === undefined) delete process.env.PAPERCLIP_DEV_SERVER_STATUS_TOKEN;
      else process.env.PAPERCLIP_DEV_SERVER_STATUS_TOKEN = prevToken;
      await fs.rm(statusDir, { recursive: true, force: true });
    }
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
