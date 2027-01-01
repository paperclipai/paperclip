import { createHash, randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  completionContracts,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environments,
  environmentLeases,
  heartbeatRuns,
  issues,
  nativeRunFinalizations,
  plugins,
  type Db,
} from "@paperclipai/db";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import {
  CHAT_CONTROL_RECOVERY_ADMISSION_KEY,
  chatControlRecoveryAdmission,
} from "../services/chat-control-recovery-stop.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { parseEnvironmentDriverConfig } from "../services/environment-config.js";
import {
  environmentService,
  isFastRotatedControllerFencedLease,
} from "../services/environments.js";
import { tryFastClearChatControlRecoveryDispatchGate } from "../services/heartbeat/chat-control-dispatch-fast-gate.js";
import { tryFastCommitWarmNativeRuntimeSelection } from "../services/heartbeat/runtime-selection-fast-commit.js";
import { legacyControllerBootId } from "../services/legacy-controller-lease.js";
import { registerAttachedTaskRunnerProbe } from "../services/native-runtime/attached-task-runners.js";
import {
  buildNativeExecutionInput,
  buildNativeRuntimeContext,
  ensureNativeCompletionContract,
  nativeCompletionContractLockKey,
  prefetchNativeCompletionContractCandidate,
} from "../services/native-runtime/index.js";
import { meterDatabaseStatements } from "./helpers/database-statement-meter.js";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const pgSupport = await getEmbeddedPostgresTestSupport();
const describePg = pgSupport.supported ? describe : describe.skip;

const pluginManifest: PaperclipPluginManifestV1 = {
  id: "paperclip-cloud.agent-computer-r3",
  apiVersion: 1,
  version: "0.0.1",
  displayName: "Agent Computer R3",
  description: "Round-3 warm lease rotation test plugin",
  author: "Paperclip",
  categories: ["workspace"],
  capabilities: ["environment.drivers.register"],
  entrypoints: { worker: "./worker.js" },
  environmentDrivers: [
    {
      driverKey: "tasks",
      displayName: "Tasks",
      configSchema: { type: "object", properties: {} },
      supportsTasks: true,
      warmTaskVersion: 1,
    },
  ],
};

describePg("Round-3 warm environment + runtime_selection single-statement fastpaths", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let db: ReturnType<typeof createDb>;
  let meter: ReturnType<typeof meterDatabaseStatements>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-warm-r3-fastpath-");
    db = createDb(database.connectionString);
    meter = meterDatabaseStatements(db, database.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await db?.$client.end({ timeout: 5 });
    await database?.cleanup();
  });

  it("rotates workspace-less (executionWorkspaceId=null) warm plugin leases in 1 DB wait with microsecond plugins.updated_at and purpose='run' fingerprint", async () => {
    const [companyId, agentId, environmentId, issueId, pluginId, run1Id, run2Id, run3Id, runStoppedId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const pluginKey = `paperclip-cloud.r3-${pluginId.slice(0, 8)}`;
    const provider = `plugin:${pluginKey}:tasks`;
    const taskId = `task-r3-${randomUUID().slice(0, 8)}`;
    const parsedConfig = parseEnvironmentDriverConfig({
      driver: "plugin",
      config: { pluginKey, driverKey: "tasks", runnerLifecycleMode: "warm" },
    }).config;
    const purpose = "run";
    const loginCommandKey = undefined;
    // Exact fingerprint formula including purpose + loginCommandKey
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify([
          parsedConfig,
          agentId,
          [],
          ...(purpose ? [purpose, loginCommandKey] : []),
        ]),
      )
      .digest("hex");

    const now = new Date();
    const farFuture = new Date("2099-01-01T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Warm R3 Lease Co",
      issuePrefix: `R3${companyId.slice(0, 4).toUpperCase()}`,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Warm R3 Coordinator",
      adapterType: "paperclip_runner",
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: `@paperclip-test/${pluginKey}`,
      version: "0.0.1",
      apiVersion: 1,
      categories: ["workspace"],
      manifestJson: { ...pluginManifest, id: pluginKey },
      status: "ready",
      installOrder: 1,
    });
    // Stamp explicit non-zero sub-millisecond microseconds (.123456Z) in Postgres!
    await db.execute(sql`
      UPDATE ${plugins}
      SET updated_at = '2026-06-15T10:20:30.123456Z'::timestamptz
      WHERE id = ${pluginId}::uuid
    `);
    const [storedPlugin] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
    expect(storedPlugin!.updatedAt.toISOString()).toBe("2026-06-15T10:20:30.123Z");

    await db.insert(environments).values({
      id: environmentId,
      name: "Coordinator Plugin Env",
      driver: "plugin",
      status: "active",
      config: { pluginKey, driverKey: "tasks", runnerLifecycleMode: "warm" },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId: null,
      executionWorkspaceId: null,
      title: "Coordinator Chat Without Workspace",
      status: "in_progress",
      priority: "medium",
    });
    await db.insert(heartbeatRuns).values([
      {
        id: run1Id,
        companyId,
        agentId,
        status: "succeeded",
        runtimeMode: "native",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: run2Id,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: run3Id,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "native",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: runStoppedId,
        companyId,
        agentId,
        status: "cancelled",
        runtimeMode: "native",
        createdAt: now,
        updatedAt: now,
      },
    ]);

    const envSvc = environmentService(db);
    const lease1 = await envSvc.acquireLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: run1Id,
      leasePolicy: "reuse_by_environment",
      provider,
      providerLeaseId: taskId,
      metadata: {
        driver: "plugin",
        pluginId,
        pluginKey,
        driverKey: "tasks",
        agentId,
        runnerTaskLease: true,
        runnerTaskFingerprint: fingerprint,
        purpose,
        loginCommandKey,
      },
    });
    await envSvc.releaseLease(lease1.id, "retained");

    meter.startLog();
    const before = meter.read();
    const lease2 = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: run2Id,
      agentId,
      pluginId,
      expectedPluginUpdatedAtIso: storedPlugin!.updatedAt.toISOString(),
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: {
        driver: "plugin",
        pluginId,
        pluginKey,
        driverKey: "tasks",
        agentId,
        runnerTaskLease: true,
        runnerTaskFingerprint: fingerprint,
        purpose,
        loginCommandKey,
      },
    });
    const after = meter.read();
    const logs = meter.stopLog();

    expect(lease2).not.toBeNull();
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);
    expect(after.transactions - before.transactions).toBe(0);
    expect(logs.some((entry) => /^\s*(begin|commit)\b/i.test(entry.sql))).toBe(false);
    expect(lease2!.executionWorkspaceId).toBeNull();
    expect(lease2!.metadata?.runnerTaskReused).toBe(true);
    expect(lease2!.metadata?.runnerTaskPreviousLeaseId).toBe(lease1.id);
    expect(lease2!.metadata?.purpose).toBe("run");
    expect(isFastRotatedControllerFencedLease(lease2)).toBe(true);
    // Slow-acquired leases (even if metadata carries runnerTaskReused=true) are NEVER marked fast-fenced.
    expect(isFastRotatedControllerFencedLease(lease1)).toBe(false);

    await envSvc.releaseLease(lease2!.id, "retained");

    // Fails closed when run is not running (e.g. cancelled before acquire), and
    // onBeforeSlowAcquire aborts slow fallback BEFORE environmentResumeLease RPC or acquireLease runs.
    const stoppedAttempt = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: runStoppedId,
      agentId,
      pluginId,
      expectedPluginUpdatedAtIso: storedPlugin!.updatedAt.toISOString(),
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: { driver: "plugin", pluginId, pluginKey, driverKey: "tasks", agentId },
    });
    expect(stoppedAttempt).toBeNull();

    const [envRow] = await db.select().from(environments).where(eq(environments.id, environmentId));
    const workerCallSpy = vi.fn(async (_id: string, method: string) => {
      if (method === "environmentResumeLease") {
        return { providerLeaseId: taskId, metadata: { claimantRunId: run3Id } };
      }
      throw new Error(`unexpected worker method: ${method}`);
    });
    const runtimeSvc = environmentRuntimeService(db, {
      pluginWorkerManager: {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["environmentResumeLease"], processToken: "tok" }),
        call: workerCallSpy,
      } as never,
    });
    await expect(
      runtimeSvc.acquireRunLease({
        purpose: "run",
        companyId,
        environment: envRow as never,
        issueId,
        agentId,
        heartbeatRunId: runStoppedId,
        persistedExecutionWorkspace: null,
        adapterType: "paperclip_runner",
        onBeforeSlowAcquire: async () => {
          throw new Error("controller_lease_lost_before_slow_acquire");
        },
      }),
    ).rejects.toThrow("controller_lease_lost_before_slow_acquire");
    expect(workerCallSpy).not.toHaveBeenCalled();
    const stoppedLeases = await db
      .select()
      .from(environmentLeases)
      .where(eq(environmentLeases.heartbeatRunId, runStoppedId));
    expect(stoppedLeases).toHaveLength(0);

    // Even when a live attached task runner is registered, a cancelled/stopped run or a run
    // that lost controller ownership NEVER invokes environmentResumeLease before failing the
    // authoritative run/controller ownership fence.
    const slowHookSpy = vi.fn(async () => {});
    const unregisterAttached = registerAttachedTaskRunnerProbe((id) => id === taskId);
    try {
      await expect(
        runtimeSvc.acquireRunLease({
          purpose: "run",
          companyId,
          environment: envRow as never,
          issueId,
          agentId,
          heartbeatRunId: runStoppedId,
          persistedExecutionWorkspace: null,
          adapterType: "paperclip_runner",
          onBeforeSlowAcquire: async () => {
            throw new Error("controller_lease_lost_on_attached_warm_run");
          },
        }),
      ).rejects.toThrow("controller_lease_lost_on_attached_warm_run");
      expect(workerCallSpy).not.toHaveBeenCalled();

      // Prime cached plugin driver on run2, then verify warm attached follow-up on run3
      // verifies fresh ownership + candidates in 1 wave without invoking onBeforeSlowAcquire.
      const primeAcquired = await runtimeSvc.acquireRunLease({
        purpose: "run",
        companyId,
        environment: envRow as never,
        issueId,
        agentId,
        heartbeatRunId: run2Id,
        persistedExecutionWorkspace: null,
        adapterType: "paperclip_runner",
        onBeforeSlowAcquire: slowHookSpy,
      });
      await envSvc.releaseLease(primeAcquired.lease.id, "retained");
      workerCallSpy.mockClear();
      slowHookSpy.mockClear();

      const preloadedBefore = meter.read();
      const fastRuntimeAcquired = await runtimeSvc.acquireRunLease({
        purpose: "run",
        companyId,
        environment: envRow as never,
        issueId,
        agentId,
        heartbeatRunId: run3Id,
        persistedExecutionWorkspace: null,
        adapterType: "paperclip_runner",
        onBeforeSlowAcquire: slowHookSpy,
      });
      const preloadedAfter = meter.read();
      expect(slowHookSpy).not.toHaveBeenCalled();
      expect(workerCallSpy).toHaveBeenCalledTimes(1);
      // 3 concurrent reads in 1 wave (active, candidates, run-owned fence; cached plugin = 0 DB reads)
      // + 1 atomic CTE rotation = 4 statements across 2 DB waves (no 4-wait controller tx!).
      expect(preloadedAfter.statements - preloadedBefore.statements).toBe(4);
      expect(preloadedAfter.waits - preloadedBefore.waits).toBe(2);
      expect(isFastRotatedControllerFencedLease(fastRuntimeAcquired.lease)).toBe(true);
      expect(fastRuntimeAcquired.lease.metadata?.providerMetadata).toEqual({ claimantRunId: run3Id });

      // While fastRuntimeAcquired holds the active lease (no retained lease remains),
      // a competing run never invokes environmentResumeLease on the already-rotated lease.
      workerCallSpy.mockClear();
      await expect(
        runtimeSvc.acquireRunLease({
          purpose: "run",
          companyId,
          environment: envRow as never,
          issueId,
          agentId,
          heartbeatRunId: run2Id,
          persistedExecutionWorkspace: null,
          adapterType: "paperclip_runner",
          onBeforeSlowAcquire: async () => {
            throw new Error("competing_run_blocked_before_provider_call");
          },
        }),
      ).rejects.toThrow("competing_run_blocked_before_provider_call");
      expect(workerCallSpy).not.toHaveBeenCalled();
      await envSvc.releaseLease(fastRuntimeAcquired.lease.id, "retained");
    } finally {
      unregisterAttached();
    }

    // Fails closed when plugins.updated_at advances by >= 1ms on another replica.
    await db.execute(sql`
      UPDATE ${plugins}
      SET updated_at = '2026-06-15T10:20:30.125999Z'::timestamptz
      WHERE id = ${pluginId}::uuid
    `);
    const stalePluginAttempt = await envSvc.tryFastRotateAttachedPluginTaskLease({
      companyId,
      environmentId,
      executionWorkspaceId: null,
      issueId,
      heartbeatRunId: run3Id,
      agentId,
      pluginId,
      expectedPluginUpdatedAtIso: storedPlugin!.updatedAt.toISOString(),
      driverKey: "tasks",
      provider,
      expectedProviderLeaseId: taskId,
      expectedFingerprint: fingerprint,
      checkSessionHandoff: false,
      overlayMetadata: { driver: "plugin", pluginId, pluginKey, driverKey: "tasks", agentId },
    });
    expect(stalePluginAttempt).toBeNull();
  });

  it("commits warm follow-up runtime_selection in 1 single-statement DB wait and falls back cleanly on contract lock contention or stale contract", async () => {
    const [companyId, agentId, issueId, prevRunId, warmRunId, contendedRunId, staleRunId] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];
    const sessionId = randomUUID();
    const prevRunnerInstanceId = randomUUID();
    const now = new Date();
    const farFuture = new Date("2099-01-01T00:00:00.000Z");

    await db.insert(companies).values({
      id: companyId,
      name: "Warm R3 Selection Co",
      issuePrefix: `RS${companyId.slice(0, 4).toUpperCase()}`,
    });
    const [agentRow] = await db
      .insert(agents)
      .values({
        id: agentId,
        companyId,
        name: "Warm R3 Agent",
        adapterType: "paperclip_runner",
      })
      .returning();
    const [issue] = await db
      .insert(issues)
      .values({
        id: issueId,
        companyId,
        title: "Warm Runtime Selection Issue",
        status: "in_progress",
        priority: "medium",
      })
      .returning();

    const contractIssue = {
      id: issue!.id,
      title: issue!.title,
      description: null,
      reviewPolicy: issue!.reviewPolicy,
      conversationAgentId: null,
      conversationUserId: null,
    };
    const ensuredContract = await ensureNativeCompletionContract({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Initial warm turn",
      immediateRequestSource: null,
    });
    const prefetchedCandidate = await prefetchNativeCompletionContractCandidate({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Initial warm turn",
      immediateRequestSource: null,
    });
    expect(prefetchedCandidate.needsInsert).toBe(false);

    const runtimeContext = await buildNativeRuntimeContext({
      db,
      agent: agentRow!,
      runId: warmRunId,
      runtimeConfig: {},
      runtimeSkillEntries: [],
      appTools: "disabled",
    });

    const buildExec = (runId: string) =>
      buildNativeExecutionInput({
        companyId,
        runId,
        agentId,
        issue: {
          id: issue!.id,
          identifier: "RS-1",
          title: issue!.title,
          description: null,
          workMode: issue!.workMode,
        },
        taskPrompt: "Follow-up prompt",
        initialCommunicationGuidance: null,
        wakePayload: undefined,
        turnContext: undefined,
        githubInstructionSkillKeys: [],
        resumedSession: true,
        previousTurn: null,
        conversationMode: true,
        workspace: {
          id: runId,
          cwd: "/tmp/warm-r3",
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        normalizedSessionId: sessionId,
        executionMode: "default",
        planningContext: null,
        provider: "acpx",
        acpxAgent: "antigravity",
        model: "gemini-2.5-pro",
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
        interactionResponses: [],
        completionContract: {
          id: ensuredContract.row.id,
          sha256: ensuredContract.row.canonicalSha256,
          schemaVersion: ensuredContract.row.schemaVersion,
          contract: ensuredContract.contract,
        },
        runtimeContext,
      });

    await db.insert(heartbeatRuns).values([
      {
        id: prevRunId,
        companyId,
        agentId,
        status: "succeeded",
        runtimeMode: "native",
        nativeSessionId: sessionId,
        nativeIssueId: issueId,
        runnerInstanceId: prevRunnerInstanceId,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: warmRunId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: contendedRunId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: staleRunId,
        companyId,
        agentId,
        status: "running",
        runtimeMode: "legacy",
        controllerBootId: legacyControllerBootId,
        controllerLeaseExpiresAt: farFuture,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    // needsInsert=false delegates directly to runSelectionTx (0 fast-path DB statements)
    // so contract freshness is verified post-lock in a separate statement.
    expect(prefetchedCandidate.needsInsert).toBe(false);
    const nonInsertBefore = meter.read();
    const nonInsertCommitted = await tryFastCommitWarmNativeRuntimeSelection(db, {
      companyId,
      agentId,
      issueId,
      runId: warmRunId,
      nativeSessionId: sessionId,
      nativeRunnerInstanceId: randomUUID(),
      nativeExecution: buildExec(warmRunId),
      nativeRuntimeResolution: {
        resolverVersion: "phase6-v1",
        reason: "paperclip_runner_native",
        profile: { backend: "acpx_runtime" },
      },
      prefetchedContractCandidate: prefetchedCandidate,
      completionContractId: ensuredContract.row.id,
      completionContractSha256: ensuredContract.row.canonicalSha256,
      previousNativeRun: {
        id: prevRunId,
        nativeSessionId: sessionId,
        runnerInstanceId: prevRunnerInstanceId,
        processPid: null,
        processGroupId: null,
        processStartedAt: null,
        processHostHash: null,
      },
      providerTraceRequested: false,
      providerTraceId: null,
      deliveredContinuationMessages: {},
      bootstrapDeliveredContinuationMessages: {},
      toolRefreshOnResume: false,
      providerResourceDisposition: "keep_running",
      nativeToolContractFingerprint: "fp-r3-test",
      nativeResumeCheckpoint: { sessionId },
    });
    const nonInsertAfter = meter.read();
    expect(nonInsertCommitted).toBe(false);
    expect(nonInsertAfter.statements - nonInsertBefore.statements).toBe(0);

    // Warm follow-up chat message (needsInsert=true) commits in 1 single-statement DB wait!
    const followUpCandidate = await prefetchNativeCompletionContractCandidate({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Follow-up chat turn message rev 2",
      immediateRequestSource: null,
    });
    expect(followUpCandidate.needsInsert).toBe(true);
    const buildFollowUpExec = (targetRunId: string, candidate = followUpCandidate) =>
      buildNativeExecutionInput({
        ...buildExec(targetRunId),
        companyId,
        runId: targetRunId,
        agentId,
        issue: {
          id: issue!.id,
          identifier: "RS-1",
          title: issue!.title,
          description: null,
          workMode: issue!.workMode,
        },
        taskPrompt: "Follow-up chat turn message rev 2",
        initialCommunicationGuidance: null,
        wakePayload: undefined,
        turnContext: undefined,
        githubInstructionSkillKeys: [],
        resumedSession: true,
        previousTurn: null,
        conversationMode: true,
        workspace: {
          id: targetRunId,
          cwd: "/tmp/warm-r3",
          repoUrl: null,
          repoRef: null,
          branchName: null,
        },
        normalizedSessionId: sessionId,
        executionMode: "default",
        planningContext: null,
        provider: "acpx",
        acpxAgent: "antigravity",
        model: "gemini-2.5-pro",
        lifecyclePolicy: { mode: "warm", idleTimeoutMs: 300_000 },
        interactionResponses: [],
        completionContract: {
          id: candidate.row.id,
          sha256: candidate.row.canonicalSha256,
          schemaVersion: candidate.row.schemaVersion,
          contract: candidate.contract,
        },
        runtimeContext,
      });

    meter.startLog();
    const before = meter.read();
    const committed = await tryFastCommitWarmNativeRuntimeSelection(db, {
      companyId,
      agentId,
      issueId,
      runId: warmRunId,
      nativeSessionId: sessionId,
      nativeRunnerInstanceId: randomUUID(),
      nativeExecution: buildFollowUpExec(warmRunId),
      nativeRuntimeResolution: {
        resolverVersion: "phase6-v1",
        reason: "paperclip_runner_native",
        profile: { backend: "acpx_runtime" },
      },
      prefetchedContractCandidate: followUpCandidate,
      completionContractId: followUpCandidate.row.id,
      completionContractSha256: followUpCandidate.row.canonicalSha256,
      previousNativeRun: {
        id: prevRunId,
        nativeSessionId: sessionId,
        runnerInstanceId: prevRunnerInstanceId,
        processPid: null,
        processGroupId: null,
        processStartedAt: null,
        processHostHash: null,
      },
      providerTraceRequested: false,
      providerTraceId: null,
      deliveredContinuationMessages: {},
      bootstrapDeliveredContinuationMessages: {},
      toolRefreshOnResume: false,
      providerResourceDisposition: "keep_running",
      nativeToolContractFingerprint: "fp-r3-test",
      nativeResumeCheckpoint: { sessionId },
    });
    const after = meter.read();
    const logs = meter.stopLog();

    expect(committed).toBe(true);
    expect(after.statements - before.statements).toBe(1);
    expect(after.waits - before.waits).toBe(1);
    expect(after.transactions - before.transactions).toBe(0);
    expect(logs.some((entry) => /^\s*(begin|commit)\b/i.test(entry.sql))).toBe(false);

    const [updatedRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, warmRunId));
    expect(updatedRun?.runtimeMode).toBe("native");
    expect(updatedRun?.controllerBootId).toBeNull();
    expect(updatedRun?.controllerLeaseExpiresAt).toBeNull();
    expect(updatedRun?.runnerInstanceId).toBe(prevRunnerInstanceId);
    expect(updatedRun?.nativeSessionId).toBe(sessionId);
    expect(updatedRun?.completionContractId).toBe(followUpCandidate.row.id);

    const [finalization] = await db
      .select()
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, warmRunId));
    expect(finalization?.phase).toBe("observed");

    // Hold the completion-contract advisory lock on another connection -> must return false immediately without blocking or mutating.
    const contendedCandidate = await prefetchNativeCompletionContractCandidate({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Contended follow-up turn message rev 3",
      immediateRequestSource: null,
    });
    expect(contendedCandidate.needsInsert).toBe(true);
    const lockDb = createDb(database!.connectionString);
    try {
      const lockKey = nativeCompletionContractLockKey(companyId, issueId);
      let releaseLock!: () => void;
      const lockHeld = new Promise<void>((resolve) => {
        let markAcquired!: () => void;
        void lockDb.transaction(async (tx) => {
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
          markAcquired();
          await new Promise<void>((done) => {
            releaseLock = done;
          });
        });
        markAcquired = resolve;
      });
      await lockHeld;
      try {
        const contendedCommitted = await tryFastCommitWarmNativeRuntimeSelection(db, {
          companyId,
          agentId,
          issueId,
          runId: contendedRunId,
          nativeSessionId: sessionId,
          nativeRunnerInstanceId: randomUUID(),
          nativeExecution: buildFollowUpExec(contendedRunId, contendedCandidate),
          nativeRuntimeResolution: {
            resolverVersion: "phase6-v1",
            reason: "paperclip_runner_native",
            profile: { backend: "acpx_runtime" },
          },
          prefetchedContractCandidate: contendedCandidate,
          completionContractId: contendedCandidate.row.id,
          completionContractSha256: contendedCandidate.row.canonicalSha256,
          previousNativeRun: {
            id: prevRunId,
            nativeSessionId: sessionId,
            runnerInstanceId: prevRunnerInstanceId,
            processPid: null,
            processGroupId: null,
            processStartedAt: null,
            processHostHash: null,
          },
          providerTraceRequested: false,
          providerTraceId: null,
          deliveredContinuationMessages: {},
          bootstrapDeliveredContinuationMessages: {},
          toolRefreshOnResume: false,
          providerResourceDisposition: "keep_running",
          nativeToolContractFingerprint: "fp-r3-test",
          nativeResumeCheckpoint: null,
        });
        expect(contendedCommitted).toBe(false);
        const [untouched] = await db
          .select()
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, contendedRunId));
        expect(untouched?.runtimeMode).toBe("legacy");
      } finally {
        releaseLock();
      }
    } finally {
      await lockDb.$client.end({ timeout: 5 });
    }

    // Advance completion_contracts revision concurrently after prefetch -> stale needsInsert=true candidate MUST return false with 0 mutations on run and finalizations!
    const staleCandidate = await prefetchNativeCompletionContractCandidate({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Stale prefetched message rev 3",
      immediateRequestSource: null,
    });
    expect(staleCandidate.needsInsert).toBe(true);
    const nextContract = await ensureNativeCompletionContract({
      db,
      companyId,
      issue: contractIssue,
      actorId: agentId,
      immediateRequest: "Concurrent winner message rev 3",
      immediateRequestSource: null,
    });
    expect(nextContract.row.revision).toBe(staleCandidate.row.revision);
    const staleCommitted = await tryFastCommitWarmNativeRuntimeSelection(db, {
      companyId,
      agentId,
      issueId,
      runId: staleRunId,
      nativeSessionId: sessionId,
      nativeRunnerInstanceId: randomUUID(),
      nativeExecution: buildFollowUpExec(staleRunId, staleCandidate),
      nativeRuntimeResolution: {
        resolverVersion: "phase6-v1",
        reason: "paperclip_runner_native",
        profile: { backend: "acpx_runtime" },
      },
      prefetchedContractCandidate: staleCandidate,
      completionContractId: staleCandidate.row.id,
      completionContractSha256: staleCandidate.row.canonicalSha256,
      previousNativeRun: {
        id: prevRunId,
        nativeSessionId: sessionId,
        runnerInstanceId: prevRunnerInstanceId,
        processPid: null,
        processGroupId: null,
        processStartedAt: null,
        processHostHash: null,
      },
      providerTraceRequested: false,
      providerTraceId: null,
      deliveredContinuationMessages: {},
      bootstrapDeliveredContinuationMessages: {},
      toolRefreshOnResume: false,
      providerResourceDisposition: "keep_running",
      nativeToolContractFingerprint: "fp-r3-test",
      nativeResumeCheckpoint: null,
    });
    expect(staleCommitted).toBe(false);
    const [untouchedStaleRun] = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, staleRunId));
    expect(untouchedStaleRun?.runtimeMode).toBe("legacy");
    expect(untouchedStaleRun?.runtimeModeResolvedAt).toBeNull();
    expect(untouchedStaleRun?.completionContractId).toBeNull();
    const staleFinalizations = await db
      .select()
      .from(nativeRunFinalizations)
      .where(eq(nativeRunFinalizations.runId, staleRunId));
    expect(staleFinalizations).toHaveLength(0);

    // Single-statement chat-control dispatch gate clears user comment wakes in 1 DB wait and falls back on system wakes!
    const userWakeId = randomUUID();
    const sysWakeId = randomUUID();
    const chatGateRunId = randomUUID();
    const sysGateRunId = randomUUID();
    await db.insert(agentWakeupRequests).values([
      {
        id: userWakeId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "comment",
        reason: "issue_comment_added",
        payload: { issueId },
        status: "claimed",
        requestedByActorType: "user",
        requestedByActorId: "user-r3",
      },
      {
        id: sysWakeId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_continuation_needed",
        payload: { issueId },
        status: "claimed",
        requestedByActorType: "system",
        requestedByActorId: null,
      },
    ]);
    const makeGateRunSeed = (id: string, wakeupRequestId: string) => ({
      id,
      companyId,
      agentId,
      invocationSource: "automation" as const,
      wakeupRequestId,
      status: "running" as const,
      runtimeMode: "native" as const,
      nativeIssueId: issueId,
      contextSnapshot: { issueId },
      runnerProfileJson: {
        [CHAT_CONTROL_RECOVERY_ADMISSION_KEY]: chatControlRecoveryAdmission(
          {
            id,
            companyId,
            agentId,
            wakeupRequestId,
            nativeIssueId: issueId,
            contextSnapshot: { issueId },
            runnerProfileJson: {},
          },
          "required",
        ),
      },
      createdAt: now,
      updatedAt: now,
    });
    const [chatGateRun, sysGateRun] = await db
      .insert(heartbeatRuns)
      .values([makeGateRunSeed(chatGateRunId, userWakeId), makeGateRunSeed(sysGateRunId, sysWakeId)])
      .returning();

    const gateBefore = meter.read();
    const gateCleared = await tryFastClearChatControlRecoveryDispatchGate(db, chatGateRun!, issueId);
    const gateAfter = meter.read();
    expect(gateCleared).toBe(true);
    expect(gateAfter.statements - gateBefore.statements).toBe(1);
    expect(gateAfter.waits - gateBefore.waits).toBe(1);
    const [admittedGateRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, chatGateRunId));
    expect(
      (admittedGateRun?.runnerProfileJson as Record<string, { phase?: string }> | null)?.[
        CHAT_CONTROL_RECOVERY_ADMISSION_KEY
      ]?.phase,
    ).toBe("admitted");

    const sysCleared = await tryFastClearChatControlRecoveryDispatchGate(db, sysGateRun!, issueId);
    expect(sysCleared).toBe(false);
    const [untouchedSysRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, sysGateRunId));
    expect(
      (untouchedSysRun?.runnerProfileJson as Record<string, { phase?: string }> | null)?.[
        CHAT_CONTROL_RECOVERY_ADMISSION_KEY
      ]?.phase,
    ).toBe("required");
  });
});
