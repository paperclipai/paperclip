import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests,
  agents,
  applyPendingMigrations,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  projects,
} from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";
import { healthRoutes } from "../routes/health.js";
import { deliverConversationComments } from "../services/agent-conversations.js";
import { createHeartbeatQueue } from "../services/heartbeat/queue.js";
import { nativeRestartRecoverySummary } from "../services/native-runtime/native-restart-recovery.js";
import { automaticRetryWakeSource, reserveAutomaticRunCreation } from "../services/recovery/automatic-retry-admission.js";
import { DELIVERY_QUEUES, subscribeDeliveryWork } from "../services/delivery-work-notifications.js";
import { automaticRunBrake } from "../services/recovery/automatic-run-brake.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { resolveExternalTestDatabaseUrl } from "./helpers/external-test-database.js";
import { createHeartbeatQueueTestDependencies } from "./helpers/heartbeat-queue.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import { captureClientQueries, captureTransactionQueries, explainGenericPlan, explainGenericPlanTree, flattenRawPlan } from "./helpers/query-plan.js";

const externalDatabaseUrl = resolveExternalTestDatabaseUrl("PAPERCLIP_INGRESS_QUEUE_DB_TEST_DATABASE_URL");
const support = externalDatabaseUrl ? { supported: true } : await getEmbeddedPostgresTestSupport();

describe("GET /health parallel query execution and auth redaction", () => {
  it("runs bootstrap admin check and native recovery summary concurrently", async () => {
    const events: string[] = [];
    let releaseRoleQuery!: () => void;
    let releaseRecoveryQuery!: () => void;
    const roleGate = new Promise<void>((resolve) => {
      releaseRoleQuery = resolve;
    });
    const recoveryGate = new Promise<void>((resolve) => {
      releaseRecoveryQuery = resolve;
    });

    let selectCalls = 0;
    const fakeDb = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select: vi.fn(() => {
        selectCalls += 1;
        const callIndex = selectCalls;
        return {
          from: () => ({
            where: () => {
              if (callIndex === 1) {
                events.push("role:start");
                const p = roleGate.then(() => {
                  events.push("role:end");
                  return [{ count: 1 }];
                });
                return p;
              }
              return {
                groupBy: () => {
                  events.push("recovery:start");
                  return recoveryGate.then(() => {
                    events.push("recovery:end");
                    return [{ state: "blocked", count: 7 }];
                  });
                },
              };
            },
          }),
        };
      }),
    };

    const app = express();
    app.use((req, _res, next) => {
      (req as unknown as { actor: { type: string } }).actor = { type: "board" };
      next();
    });
    app.use(
      "/health",
      healthRoutes(fakeDb as never, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authReady: true,
        companyDeletionEnabled: true,
        runtimeEnv: {},
      }),
    );

    const pending = request(app).get("/health").then((res) => res);
    await vi.waitFor(() => {
      expect(events).toContain("role:start");
      expect(events).toContain("recovery:start");
    });
    // Both queries started before either resolved — proving parallel execution.
    expect(events).toEqual(["role:start", "recovery:start"]);

    releaseRoleQuery();
    releaseRecoveryQuery();

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.body.bootstrapStatus).toBe("ready");
    expect(res.body.nativeRecovery).toEqual({ blocked: 7 });
  });

  it("keeps nativeRecovery redacted for unauthenticated callers in authenticated mode", async () => {
    const select = vi.fn(() => ({
      from: () => ({
        where: () => Promise.resolve([{ count: 1 }]),
      }),
    }));
    const fakeDb = {
      execute: vi.fn().mockResolvedValue([{ "?column?": 1 }]),
      select,
    };

    const app = express();
    app.use(
      "/health",
      healthRoutes(fakeDb as never, {
        deploymentMode: "authenticated",
        deploymentExposure: "private",
        authReady: true,
        companyDeletionEnabled: true,
        runtimeEnv: {},
      }),
    );

    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
    expect(res.body.nativeRecovery).toBeUndefined();
    expect(res.body.bootstrapStatus).toBe("ready");
    expect(select).toHaveBeenCalledTimes(1);
  });
});

describe.skipIf(!support.supported)("native_run_finalizations partial indexes and conversation projectId propagation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const createdCompanyIds: string[] = [];

  async function cleanupCompanyData(companyId: string) {
    await db.execute(sql`DELETE FROM native_run_finalizations WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM issue_comments WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM heartbeat_runs WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM agent_wakeup_requests WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM issues WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM projects WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM agents WHERE company_id = ${companyId}::uuid`);
    await db.execute(sql`DELETE FROM companies WHERE id = ${companyId}::uuid`);
  }

  beforeAll(async () => {
    if (externalDatabaseUrl) await applyPendingMigrations(externalDatabaseUrl);
    database = externalDatabaseUrl
      ? { connectionString: externalDatabaseUrl, cleanup: async () => {} }
      : await startEmbeddedPostgresTestDatabase("ingress-queue-db-perf-");
    db = createDb(database.connectionString, { maxConnections: 4 });
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    try {
      for (const companyId of createdCompanyIds) {
        await cleanupCompanyData(companyId).catch(() => {});
      }
    } finally {
      await db?.$client.end();
      await database?.cleanup();
    }
  });

  it("uses partial indexes for nativeRestartRecoverySummary and controller-instance-lease probes", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const activeBootId = randomUUID();
    const activeLeaseOwner = `native-executor:${randomUUID()}`;
    const baselineSummary = await nativeRestartRecoverySummary(db);

    await db.insert(companies).values({
      id: companyId,
      name: "Index Proof Co",
      issuePrefix: `IP${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Index Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Index proof issue",
      status: "in_progress",
      assigneeAgentId: agentId,
    });

    // Seed 2,000 settled committed rows (recovery_state NULL, lease_owner NULL)
    // plus a small set of recovery/active rows so Postgres planner evaluates realistic selectivity.
    const totalRows = 2_000;
    const runValues = Array.from({ length: totalRows }, () => ({
      id: randomUUID(),
      companyId,
      agentId,
      scopeKind: "issue" as const,
      issueId,
      nativeIssueId: issueId,
      status: "succeeded",
      runtimeMode: "native",
    }));

    const chunkSize = 500;
    for (let i = 0; i < runValues.length; i += chunkSize) {
      await db.insert(heartbeatRuns).values(runValues.slice(i, i + chunkSize));
    }

    const finalizationValues = runValues.map((run, idx) => ({
      runId: run.id,
      companyId,
      issueId,
      phase: idx < 5 ? "observed" : "committed",
      recoveryState: idx < 3 ? "blocked" : idx === 3 ? "awaiting_evidence" : null,
      controllerBootId: idx < 2 ? activeBootId : randomUUID(),
      leaseOwner: idx === 0 ? activeLeaseOwner : null,
      leaseHolder: idx === 0 ? { token: activeLeaseOwner, bootId: activeBootId } : null,
    }));

    for (let i = 0; i < finalizationValues.length; i += chunkSize) {
      await db.insert(nativeRunFinalizations).values(finalizationValues.slice(i, i + chunkSize));
    }

    await db.execute(sql`ANALYZE native_run_finalizations`);

    // 1. nativeRestartRecoverySummary uses native_run_finalizations_recovery_state_idx
    const { result: summary, queries: summaryQueries } = await captureClientQueries(db, () =>
      nativeRestartRecoverySummary(db),
    );
    expect(summary.blocked).toBe((baselineSummary.blocked ?? 0) + 3);
    expect(summary.awaiting_evidence).toBe((baselineSummary.awaiting_evidence ?? 0) + 1);
    const summaryQuery = summaryQueries.find((q) => q.query.includes("native_run_finalizations"));
    expect(summaryQuery).toBeDefined();
    const summaryPlan = await explainGenericPlan(db, summaryQuery!);
    expect(summaryPlan.some((node) => node.index === "native_run_finalizations_recovery_state_idx")).toBe(true);
    expect(summaryPlan.some((node) => node.type === "Seq Scan" && node.relation === "native_run_finalizations")).toBe(false);

    // 2. controller-instance-lease active controller_boot_id probe uses partial index
    const bootPlan = await explainGenericPlan(db, {
      query: `select 1 from native_run_finalizations where controller_boot_id = $1 and phase not in ('committed', 'terminal_failure', 'applied') limit 1`,
      params: [activeBootId],
    });
    expect(bootPlan.some((node) => node.index === "native_run_finalizations_active_controller_boot_idx")).toBe(true);
    expect(bootPlan.some((node) => node.type === "Seq Scan" && node.relation === "native_run_finalizations")).toBe(false);

    // 3. controller-instance-lease active lease_owner probe uses partial index
    const leasePlan = await explainGenericPlan(db, {
      query: `select 1 from native_run_finalizations where lease_owner is not null and lease_holder->>'token' = lease_owner and lease_holder->>'bootId' = $1 limit 1`,
      params: [activeBootId],
    });
    expect(leasePlan.some((node) => node.index === "native_run_finalizations_active_lease_owner_idx")).toBe(true);
    expect(leasePlan.some((node) => node.type === "Seq Scan" && node.relation === "native_run_finalizations")).toBe(false);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("propagates projectId in deliverConversationComments contextSnapshot", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const projectId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const userId = `user-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Conv Project Co",
      issuePrefix: `CP${companyId.slice(0, 5).toUpperCase()}`,
    });
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Chat Project",
      status: "in_progress",
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Chat Agent",
      role: "engineer",
      status: "idle",
      adapterType: "paperclip_runner",
      adapterConfig: {},
      runtimeConfig: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      title: "Agent Chat",
      status: "todo",
      assigneeAgentId: agentId,
      conversationAgentId: agentId,
      conversationUserId: userId,
      conversationState: "active",
    });
    await db.execute(sql`
      INSERT INTO issue_comments (id, company_id, issue_id, author_user_id, author_type, client_request_id, body)
      VALUES (${randomUUID()}::uuid, ${companyId}::uuid, ${issueId}::uuid, ${userId}, 'user', ${`req-${randomUUID()}`}, 'hello fast path')
    `);

    const enqueued: Array<{ agentId: string; contextSnapshot: Record<string, unknown> }> = [];
    const outcome = await deliverConversationComments(
      db,
      { id: issueId, companyId, conversationAgentId: agentId, projectId },
      async (targetAgentId, options) => {
        enqueued.push({ agentId: targetAgentId, contextSnapshot: options.contextSnapshot });
        await db.insert(agentWakeupRequests).values({
          companyId,
          agentId: targetAgentId,
          source: options.source,
          triggerDetail: options.triggerDetail,
          reason: options.reason,
          payload: options.payload,
          status: "queued",
          requestedByActorType: options.requestedByActorType,
          requestedByActorId: options.requestedByActorId,
          idempotencyKey: options.idempotencyKey,
        });
      },
    );

    expect(outcome).toBe("delivered");
    expect(enqueued).toHaveLength(1);
    expect(enqueued[0]?.contextSnapshot.projectId).toBe(projectId);
    expect(enqueued[0]?.contextSnapshot.issueId).toBe(issueId);

    const [wake] = await db
      .select({ idempotencyKey: agentWakeupRequests.idempotencyKey })
      .from(agentWakeupRequests)
      .where(and(eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, agentId)));
    expect(wake?.idempotencyKey).toMatch(/^conversation-comment:/);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("deduplicates agent, invokability, and issue lock updates while keeping dependency checks fresh at claim time", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const wakeId = randomUUID();
    const runId = randomUUID();
    const userId = `user-${randomUUID()}`;

    await db.insert(companies).values({
      id: companyId,
      name: "Claim Dedup Co",
      issuePrefix: `CD${companyId.slice(0, 5).toUpperCase()}`,
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Claim Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: {},
      })
      .returning();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Claim dedup issue",
      status: "todo",
      assigneeAgentId: agentId,
      createdByUserId: userId,
    });
    await db.insert(agentWakeupRequests).values({
      id: wakeId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId },
      status: "queued",
      requestedByActorType: "user",
      requestedByActorId: userId,
      runId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      scopeKind: "issue",
      issueId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      responsibleUserId: userId,
      wakeupRequestId: wakeId,
      contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_commented" },
    });

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent!);
    deps.issuesSvc.listDependencyReadiness.mockResolvedValue(
      new Map([[issueId, {
        issueId,
        isDependencyReady: true,
        blockerIssueIds: [],
        unresolvedBlockerCount: 0,
        unresolvedBlockerIssueIds: [],
        pendingFinalizeBlockerIssueIds: [],
        allBlockersDone: true,
      }]]),
    );
    const queue = createHeartbeatQueue(db, deps);

    const { result: claimed, queries } = await captureClientQueries(db, () =>
      queue.startNextQueuedRunForAgent(agentId),
    );

    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.id).toBe(runId);
    expect(claimed[0]?.status).toBe("running");
    expect(claimed[0]?.startedAt).toBeInstanceOf(Date);
    expect(deps.executeRun).toHaveBeenCalledWith(runId);

    // Deduplication assertions:
    // 1. Agent fetched once in claimQueuedRunsForAgent and reused in claimQueuedRun + post-claim.
    expect(deps.getAgent).toHaveBeenCalledTimes(1);
    // 2. Invokability evaluated from the single listCompanyAgentOrgRows call, not a redundant getAgentInvokability call.
    expect(deps.getAgentInvokability).toHaveBeenCalledTimes(0);
    // 3. Single-candidate fast path skips redundant batch-sorting dependency & dispatch-history queries,
    //    keeping only the fresh authoritative claim-time dependency check inside claimQueuedRun.
    expect(deps.issuesSvc.listDependencyReadiness).toHaveBeenCalledTimes(1);
    expect(queries.some((q) => /origin_chain/i.test(q.query))).toBe(false);
    // 4. Issue execution lock stamped once inside the claim transaction (no redundant post-claim UPDATE issues).
    const issueUpdates = queries.filter((q) => /^\s*update\s+"issues"\s+set/i.test(q.query));
    expect(issueUpdates.length).toBeLessThanOrEqual(1);

    // Verify durable DB state preserves atomic issue execution lock.
    const [updatedIssue] = await db
      .select({ executionRunId: issues.executionRunId })
      .from(issues)
      .where(and(eq(issues.id, issueId), eq(issues.companyId, companyId)));
    expect(updatedIssue?.executionRunId).toBe(runId);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("preserves priority dispatch ordering when multiple runs are queued for the same agent", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const userId = randomUUID();
    const lowIssueId = randomUUID();
    const highIssueId = randomUUID();
    const lowRunId = randomUUID();
    const highRunId = randomUUID();
    const now = new Date();
    const earlier = new Date(now.getTime() - 5_000);

    await db.insert(companies).values({
      id: companyId,
      name: "Queue Multi Order Co",
      issuePrefix: `QMO${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Queue Multi Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      })
      .returning();
    await db.insert(issues).values([
      {
        id: lowIssueId,
        companyId,
        title: "Low priority task",
        status: "todo",
        priority: "low",
        assigneeAgentId: agentId,
        responsibleUserId: userId,
      },
      {
        id: highIssueId,
        companyId,
        title: "Critical priority task",
        status: "todo",
        priority: "critical",
        assigneeAgentId: agentId,
        responsibleUserId: userId,
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: lowRunId,
        companyId,
        agentId,
        status: "queued",
        invocationSource: "assignment",
        createdAt: earlier,
        responsibleUserId: userId,
        contextSnapshot: { issueId: lowIssueId, taskKey: lowIssueId, wakeReason: "issue_assigned" },
      },
      {
        id: highRunId,
        companyId,
        agentId,
        status: "queued",
        invocationSource: "assignment",
        createdAt: now,
        responsibleUserId: userId,
        contextSnapshot: { issueId: highIssueId, taskKey: highIssueId, wakeReason: "issue_assigned" },
      },
    ]);

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent!);
    deps.issuesSvc.listDependencyReadiness.mockResolvedValue(
      new Map([
        [lowIssueId, {
          issueId: lowIssueId,
          isDependencyReady: true,
          blockerIssueIds: [],
          unresolvedBlockerCount: 0,
          unresolvedBlockerIssueIds: [],
          pendingFinalizeBlockerIssueIds: [],
          allBlockersDone: true,
        }],
        [highIssueId, {
          issueId: highIssueId,
          isDependencyReady: true,
          blockerIssueIds: [],
          unresolvedBlockerCount: 0,
          unresolvedBlockerIssueIds: [],
          pendingFinalizeBlockerIssueIds: [],
          allBlockersDone: true,
        }],
      ]),
    );
    const queue = createHeartbeatQueue(db, deps);
    const claimed = await queue.startNextQueuedRunForAgent(agentId);

    // With maxConcurrentRuns=1 and 2 queued runs, the multi-candidate dispatcher must claim
    // the critical-priority run first even though the low-priority run was queued earlier.
    expect(claimed).toHaveLength(1);
    expect(claimed[0]?.id).toBe(highRunId);
    expect(deps.issuesSvc.listDependencyReadiness).toHaveBeenCalledTimes(2);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("skips external-bot gate when the agent queue is empty", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Queue Empty Gate Co",
      issuePrefix: `QEG${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Queue Empty Gate Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      })
      .returning();

    const deps = createHeartbeatQueueTestDependencies(db);
    deps.getAgent.mockResolvedValue(agent!);
    const queue = createHeartbeatQueue(db, deps);

    const claimed = await queue.startNextQueuedRunForAgent(agentId);
    expect(claimed).toEqual([]);
    expect(deps.canStartNewExternalBotWork).not.toHaveBeenCalled();
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it("releases the automatic run brake reservation when the concurrent queued-run row fetch fails or finds no queued row", async () => {
    const companyId = randomUUID();
    createdCompanyIds.push(companyId);
    const agentId = randomUUID();
    const issueId = randomUUID();
    const runId = randomUUID();
    const userId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Queue Reservation Release Co",
      issuePrefix: `QRR${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agent] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Queue Reservation Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { maxConcurrentRuns: 1 } },
      })
      .returning();
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Reservation release test task",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: userId,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      status: "queued",
      invocationSource: "assignment",
      responsibleUserId: userId,
      contextSnapshot: { issueId, taskKey: issueId, wakeReason: "issue_assigned" },
    });

    const originalSelect = db.select.bind(db);

    // Case 1: Concurrent full queued-run row fetch rejects -> reservation must be released and no run started.
    const releaseOnError = vi.fn().mockResolvedValue(undefined);
    const reserveErrorSpy = vi
      .spyOn(automaticRunBrake, "reserveStart")
      .mockResolvedValueOnce({ held: false, release: releaseOnError });
    const selectErrorSpy = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      if (args.length === 0) {
        return {
          from: (table: unknown) => {
            if (table === heartbeatRuns) {
              return { where: () => Promise.reject(new Error("simulated queued row fetch failure")) };
            }
            return originalSelect().from(table as never);
          },
        } as never;
      }
      return (originalSelect as (...inner: unknown[]) => unknown)(...args) as never;
    }) as typeof db.select);
    try {
      const deps = createHeartbeatQueueTestDependencies(db);
      deps.getAgent.mockResolvedValue(agent!);
      const queue = createHeartbeatQueue(db, deps);
      await expect(queue.startNextQueuedRunForAgent(agentId)).rejects.toThrow(
        "simulated queued row fetch failure",
      );
      expect(releaseOnError).toHaveBeenCalledTimes(1);
      expect(deps.executeRun).not.toHaveBeenCalled();
    } finally {
      selectErrorSpy.mockRestore();
      reserveErrorSpy.mockRestore();
    }

    // Case 2: Concurrent full queued-run row fetch returns empty (run claimed/cancelled concurrently)
    // -> reservation must be released and no run started.
    const releaseOnMissing = vi.fn().mockResolvedValue(undefined);
    const reserveMissingSpy = vi
      .spyOn(automaticRunBrake, "reserveStart")
      .mockResolvedValueOnce({ held: false, release: releaseOnMissing });
    const selectMissingSpy = vi.spyOn(db, "select").mockImplementation(((...args: unknown[]) => {
      if (args.length === 0) {
        return {
          from: (table: unknown) => {
            if (table === heartbeatRuns) {
              return { where: () => Promise.resolve([]) };
            }
            return originalSelect().from(table as never);
          },
        } as never;
      }
      return (originalSelect as (...inner: unknown[]) => unknown)(...args) as never;
    }) as typeof db.select);
    try {
      const deps = createHeartbeatQueueTestDependencies(db);
      deps.getAgent.mockResolvedValue(agent!);
      const queue = createHeartbeatQueue(db, deps);
      const claimed = await queue.startNextQueuedRunForAgent(agentId);
      expect(claimed).toEqual([]);
      expect(releaseOnMissing).toHaveBeenCalledTimes(1);
      expect(deps.executeRun).not.toHaveBeenCalled();
    } finally {
      selectMissingSpy.mockRestore();
      reserveMissingSpy.mockRestore();
    }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  it("scopes outage deadline reads to the notified company with indexed tenant and global plans", async () => {
    const companyId = randomUUID(), otherCompanyId = randomUUID();
    await db.execute(sql`insert into scoped_outage_brakes(company_id, agent_id, opened, wake_at)
      select ${otherCompanyId} || '-' || (n % 256), 'agent-' || n, false, statement_timestamp() - interval '1 hour'
      from generate_series(1, 4096) n`);
    await db.execute(sql`insert into scoped_outage_brakes(company_id, agent_id, opened, wake_at)
      values (${companyId}, 'due', false, statement_timestamp() - interval '1 minute'),
             (${companyId}, 'future', false, statement_timestamp() + interval '1 hour')`);
    try {
      await db.execute(sql`analyze scoped_outage_brakes`);
      const tenant = await captureTransactionQueries(db, wrapped => automaticRetryWakeSource(wrapped).due({ companyId }));
      expect(tenant.result).toHaveLength(1);
      expect(tenant.result[0]).toMatchObject({ companyId, agentId: "due" });
      const tenantNext = await captureClientQueries(db, () => automaticRetryWakeSource(db).next({ companyId }));
      expect(tenantNext.result).toBe(tenant.result[0]!.wakeAt);
      const global = await captureTransactionQueries(db, wrapped => automaticRetryWakeSource(wrapped).due());
      expect(global.result).toHaveLength(256);
      expect(global.result.every(row => row.companyId.startsWith(otherCompanyId + "-"))).toBe(true);
      const globalNext = await captureClientQueries(db, () => automaticRetryWakeSource(db).next());
      expect(globalNext.result).toBe(global.result[0]!.wakeAt);
      for (const [capture, index] of [
        [tenant, "scoped_outage_brakes_company_wake_idx"],
        [tenantNext, "scoped_outage_brakes_company_wake_idx"],
        [global, "scoped_outage_brakes_wake_idx"],
        [globalNext, "scoped_outage_brakes_wake_idx"],
      ] as const) {
        const query = capture.queries.find(row => /select[\s\S]*from scoped_outage_brakes/i.test(row.query));
        expect(query).toBeDefined();
        const plan = flattenRawPlan(await explainGenericPlanTree(db, query!));
        const scans = plan.filter(node => node["Index Name"]);
        // PostgreSQL can use either composite index for a bounded company
        // lookup, including an index skip scan. Require an index condition on
        // company_id rather than pinning the optimizer to one valid plan.
        expect(scans.length, JSON.stringify(plan)).toBeGreaterThan(0);
        if (index === "scoped_outage_brakes_company_wake_idx") {
          expect(scans.every(node => /company_id/.test(String(node["Index Cond"]))), JSON.stringify(plan)).toBe(true);
        } else expect(scans.some(node => node["Index Name"] === index), JSON.stringify(plan)).toBe(true);
        expect(plan.some(node => node["Node Type"] === "Seq Scan" || node["Node Type"] === "Sort")).toBe(false);
        expect(plan.every(node => Number(node["Rows Removed by Filter"] ?? 0) === 0), JSON.stringify(plan)).toBe(true);
      }
      await automaticRetryWakeSource(db).acknowledge(tenant.result);
      expect(await automaticRetryWakeSource(db).next({ companyId })).toBeGreaterThan(Date.now());
      expect((await automaticRetryWakeSource(db).due()).every(row => row.companyId.startsWith(otherCompanyId + "-"))).toBe(true);
    } finally {
      await db.execute(sql`delete from scoped_outage_brakes where company_id=${companyId} or company_id like ${otherCompanyId + "-%"}`);
    }
  });

  it("acknowledges recovered microsecond deadlines in one batch and preserves replaced wakes", async () => {
    const companyId = randomUUID();
    const ids = Array.from({ length: 300 }, () => randomUUID());
    await db.execute(sql`insert into scoped_outage_brakes(company_id, agent_id, opened, wake_at)
      select ${companyId}, a, false, '2026-01-01T00:00:00.123456Z'::timestamptz
      from unnest(${sql.param(ids)}::text[]) a`);
    try {
      const source = automaticRetryWakeSource(db);
      const due = (await source.due()).filter(row => row.companyId === companyId);
      expect(due).toHaveLength(256);
      await db.execute(sql`update scoped_outage_brakes set wake_at='2026-01-01T00:00:00.123789Z'
        where company_id=${companyId} and agent_id=${due[0]!.agentId}`);
      const meter = meterDatabaseStatements(db, database!.connectionString);
      try {
        meter.startLog();
        await source.acknowledge(due);
        const statements = meter.stopLog();
        expect(statements.filter(row => /update scoped_outage_brakes/.test(row.sql))).toHaveLength(1);
        expect(statements.find(row => /update scoped_outage_brakes/.test(row.sql))?.parameters).toBe(1);
      } finally { meter.uninstall(); }
      expect((await source.due()).filter(row => row.companyId === companyId)).toHaveLength(45);
      await source.acknowledge((await source.due()).filter(row => row.companyId === companyId));
      expect((await source.due()).filter(row => row.companyId === companyId)).toEqual([]);
      expect(await source.next()).toBeNull();
    } finally {
      await db.execute(sql`delete from scoped_outage_brakes where company_id=${companyId}`);
    }
  });

  it("notifies dispatch on a committed company-only hold and retains rollback semantics", async () => {
    const companyId = randomUUID(), agentId = randomUUID();
    const wake = vi.fn();
    const stop = subscribeDeliveryWork(db, DELIVERY_QUEUES.queuedRunDispatch, wake);
    const person = vi.spyOn(automaticRunBrake, "isPersonWork").mockResolvedValue(false);
    const reserve = vi.spyOn(automaticRunBrake, "reserveCreation")
      .mockResolvedValue({ heldUntil: new Date(Date.now() + 60_000) });
    try {
      expect((await reserveAutomaticRunCreation(db, companyId, { issueId: randomUUID(), sourceRunId: null }, agentId, randomUUID())).heldUntil).not.toBeNull();
      expect(wake).toHaveBeenCalled();
      expect((await db.execute(sql`select wake_at from scoped_outage_brakes where company_id=${companyId}`))).toHaveLength(1);
      const [first] = [...await db.execute<{ wake_at: Date }>(sql`select wake_at from scoped_outage_brakes
        where company_id=${companyId} and agent_id=${agentId}`)];
      wake.mockClear();
      reserve.mockResolvedValue({ heldUntil: new Date(Date.now() + 120_000) });
      await reserveAutomaticRunCreation(db, companyId, { issueId: randomUUID(), sourceRunId: null }, agentId, randomUUID());
      expect(wake).not.toHaveBeenCalled();
      const [unchanged] = [...await db.execute<{ wake_at: Date }>(sql`select wake_at from scoped_outage_brakes
        where company_id=${companyId} and agent_id=${agentId}`)];
      expect(unchanged!.wake_at).toEqual(first!.wake_at);
      reserve.mockResolvedValue({ heldUntil: new Date(Date.now() + 30_000) });
      await expect(db.transaction(async tx => {
        await reserveAutomaticRunCreation(tx as unknown as typeof db, companyId,
          { issueId: randomUUID(), sourceRunId: null }, agentId, randomUUID());
        expect(wake).not.toHaveBeenCalled();
        throw new Error("rollback hold");
      })).rejects.toThrow("rollback hold");
      expect(wake).toHaveBeenCalled();
      const [rolledBack] = [...await db.execute<{ wake_at: Date }>(sql`select wake_at from scoped_outage_brakes
        where company_id=${companyId} and agent_id=${agentId}`)];
      expect(rolledBack!.wake_at).toEqual(first!.wake_at);
      wake.mockClear();
      await reserveAutomaticRunCreation(db, companyId, { issueId: randomUUID(), sourceRunId: null }, agentId, randomUUID());
      expect(wake).toHaveBeenCalled();
      const [earlier] = [...await db.execute<{ wake_at: Date }>(sql`select wake_at from scoped_outage_brakes
        where company_id=${companyId} and agent_id=${agentId}`)];
      expect(new Date(earlier!.wake_at).getTime()).toBeLessThan(new Date(first!.wake_at).getTime());
    } finally {
      stop(); person.mockRestore(); reserve.mockRestore();
      await db.execute(sql`delete from scoped_outage_brakes where company_id=${companyId}`);
    }
  });

});
