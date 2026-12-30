import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import {
  agents,
  companies,
  createDb,
  EMBEDDED_POSTGRES_TEST_TIMEOUT_MS,
  environmentLeases,
  environments,
  heartbeatRuns,
  plugins,
} from "@paperclipai/db";
import { JsonRpcCallError, PLUGIN_RPC_ERROR_CODES } from "@paperclipai/plugin-sdk";
import { currentControllerProcessStamp } from "../services/controller-process-identity.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { executeEnvironmentTask } from "../services/environment-task-runtime.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { recoveryPostgresSupport as support, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const ingress = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../realtime/runner-prp-outbound.js", () => ({ connectRunnerPrpIngress: ingress.connect }));
const databaseSuite = support.supported ? describe : describe.skip;

databaseSuite("Core plugin Runner pending_cleanup recovery", () => {
  let db!: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const started = await startRecoveryPostgres("plugin-runner-task-cleanup-recovery");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await stopDb?.();
  });

  async function seedRecoveryFixture(name: string, prefixChar: string) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const pluginId = randomUUID();
    const environmentId = randomUUID();
    const oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `${prefixChar}${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({
      id: environmentId,
      name: `${name} ${environmentId}`,
      driver: "plugin",
      status: "active",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} },
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey: pluginId,
      packageName: `fixture-${pluginId.slice(0, 8)}`,
      version: "1.0.0",
      status: "ready",
      manifestJson: {
        capabilities: ["environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
      } as never,
    });
    return {
      companyId,
      agentId,
      runId,
      pluginId,
      environmentId,
      oldLeaseId,
      provider: `plugin:${pluginId}:tasks`,
    };
  }

  it("reclaims a dead controller's pending_cleanup claim immediately without failing on a 15-minute expiry", async () => {
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadAttemptId = randomUUID();
    const fixture = await seedRecoveryFixture("Dead controller cleanup", "D");
    await db.insert(environmentLeases).values({
      id: fixture.oldLeaseId,
      companyId: fixture.companyId,
      environmentId: fixture.environmentId,
      heartbeatRunId: fixture.runId,
      status: "pending_cleanup",
      cleanupStatus: "failed",
      releasedAt: new Date(),
      provider: fixture.provider,
      providerLeaseId: "old-task",
      metadata: {
        driver: "plugin",
        pluginId: fixture.pluginId,
        pluginKey: fixture.pluginId,
        driverKey: "tasks",
        agentId: fixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: false,
        pendingCleanupInFlight: true,
        pendingCleanupAttemptId: deadAttemptId,
        pendingCleanupLeaseExpiresAtMs: Date.now() + 15 * 60_000,
        pendingCleanupController: {
          ...currentControllerProcessStamp(),
          bootId: "earlier-boot",
          pid: exited.pid,
          processStartedAt: null,
          attemptId: deadAttemptId,
        },
      },
    });
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        if (method === "environmentReleaseLease") return { providerLeaseId: params.providerLeaseId, state: "stopped" };
        if (method === "environmentAcquireLease") return { providerLeaseId: "new-task", metadata: {} };
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const next = await environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
      companyId: fixture.companyId,
      selectedEnvironmentId: fixture.environmentId,
      localEnvironmentId: randomUUID(),
      adapterType: "paperclip_runner",
      agentId: fixture.agentId,
      issueId: null,
      heartbeatRunId: fixture.runId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
      recoverPluginTask: true,
    });
    expect(next.lease.providerLeaseId).toBe("new-task");
    const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, fixture.oldLeaseId));
    expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
  });

  it("waits briefly for a restarting plugin worker and settles a pending_cleanup lease left by a retryable releaseRunLeases failure", async () => {
    const fixture = await seedRecoveryFixture("Restarting worker cleanup", "R");
    await db.insert(environmentLeases).values({
      id: fixture.oldLeaseId,
      companyId: fixture.companyId,
      environmentId: fixture.environmentId,
      heartbeatRunId: fixture.runId,
      status: "active",
      provider: fixture.provider,
      providerLeaseId: "old-task",
      metadata: {
        driver: "plugin",
        pluginId: fixture.pluginId,
        pluginKey: fixture.pluginId,
        driverKey: "tasks",
        agentId: fixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: true,
      },
    });
    let workerRunning = false;
    const readyTimer = setTimeout(() => {
      workerRunning = true;
    }, 120);
    try {
      const workers = {
        isRunning: () => workerRunning,
        getWorker: () => workerRunning
          ? ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] })
          : undefined,
        call: async (_id: string, method: string, params: any) => {
          if (method === "environmentTask") {
            if (params.operation.kind === "status") {
              return { kind: "status", taskId: params.taskId, phase: "cancelled", executionStopped: true, sessionStateAvailable: true };
            }
            return { kind: "accepted", taskId: params.taskId };
          }
          if (method === "environmentReleaseLease") return { providerLeaseId: params.providerLeaseId, state: "stopped" };
          if (method === "environmentAcquireLease") return { providerLeaseId: "new-task", metadata: {} };
          throw new Error(`Unexpected method ${method}`);
        },
      } as unknown as PluginWorkerManager;
      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
      const next = await environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
        companyId: fixture.companyId,
        selectedEnvironmentId: fixture.environmentId,
        localEnvironmentId: randomUUID(),
        adapterType: "paperclip_runner",
        agentId: fixture.agentId,
        issueId: null,
        heartbeatRunId: fixture.runId,
        persistedExecutionWorkspace: null,
        executionWorkspaceSettings: null,
        recoverPluginTask: true,
      });
      expect(next.lease.providerLeaseId).toBe("new-task");
      const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, fixture.oldLeaseId));
      expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
    } finally {
      clearTimeout(readyTimer);
    }
  });

  it("waits longer than 5s when another controller's in-flight pending_cleanup finishes before acquiring a recovery lease", async () => {
    const fixture = await seedRecoveryFixture("Long in-flight cleanup", "L");
    const realNow = Date.now;
    let enteredSettle = false;
    let clockOffsetMs = 0;
    let observedJump = false;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      if (enteredSettle && clockOffsetMs > 0) observedJump = true;
      return realNow() + clockOffsetMs;
    });
    await db.insert(environmentLeases).values({
      id: fixture.oldLeaseId,
      companyId: fixture.companyId,
      environmentId: fixture.environmentId,
      heartbeatRunId: fixture.runId,
      status: "pending_cleanup",
      cleanupStatus: "failed",
      releasedAt: new Date(),
      provider: fixture.provider,
      providerLeaseId: "old-task",
      metadata: {
        driver: "plugin",
        pluginId: fixture.pluginId,
        pluginKey: fixture.pluginId,
        driverKey: "tasks",
        agentId: fixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: false,
        pendingCleanupInFlight: true,
        pendingCleanupAttemptId: randomUUID(),
        pendingCleanupLeaseExpiresAtMs: realNow() + 60_000,
      },
    });
    const receipt = remoteTerminationReceipt(
      { id: fixture.oldLeaseId, companyId: fixture.companyId, heartbeatRunId: fixture.runId, provider: fixture.provider, providerLeaseId: "old-task" },
      { providerLeaseId: "old-task", state: "stopped" },
    );
    try {
      const workers = {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
        call: async (_id: string, method: string, params: any) => {
          if (method === "environmentReleaseLease") return { providerLeaseId: params.providerLeaseId, state: "stopped" };
          if (method === "environmentAcquireLease") return { providerLeaseId: "new-task", metadata: {} };
          throw new Error(`Unexpected method ${method}`);
        },
      } as unknown as PluginWorkerManager;
      const baseRuntime = environmentRuntimeService(db, { pluginWorkerManager: workers });
      const runtime = {
        ...baseRuntime,
        settleRunPendingCleanup: async (input: Parameters<NonNullable<typeof baseRuntime.settleRunPendingCleanup>>[0]) => {
          enteredSettle = true;
          // Jump past the prior 5s budget once settlePendingCleanupLease has entered its wait loop,
          // then mark the lease released only after the waiter observes the jumped clock.
          const jumpTimer = setTimeout(() => {
            clockOffsetMs = 6_000;
          }, 20);
          let releaseUpdated = false;
          const releasePoll = setInterval(() => {
            if (!observedJump || releaseUpdated) return;
            releaseUpdated = true;
            clearInterval(releasePoll);
            void db.update(environmentLeases).set({
              status: "released",
              cleanupStatus: "success",
              metadata: {
                driver: "plugin",
                pluginId: fixture.pluginId,
                pluginKey: fixture.pluginId,
                driverKey: "tasks",
                agentId: fixture.agentId,
                runnerTaskLease: true,
                runnerTaskDispatched: false,
                remoteExecutionTermination: receipt,
              },
            }).where(eq(environmentLeases.id, fixture.oldLeaseId)).then(() => {});
          }, 20);
          try {
            return await baseRuntime.settleRunPendingCleanup!(input);
          } finally {
            clearTimeout(jumpTimer);
            clearInterval(releasePoll);
          }
        },
      };
      const next = await environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
        companyId: fixture.companyId,
        selectedEnvironmentId: fixture.environmentId,
        localEnvironmentId: randomUUID(),
        adapterType: "paperclip_runner",
        agentId: fixture.agentId,
        issueId: null,
        heartbeatRunId: fixture.runId,
        persistedExecutionWorkspace: null,
        executionWorkspaceSettings: null,
        recoverPluginTask: true,
      });
      expect(next.lease.providerLeaseId).toBe("new-task");
      expect(observedJump).toBe(true);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("reads prior reusable-lease identities via a single WITH RECURSIVE Postgres chain query and rejects unrelated leases", async () => {
    const fixture = await seedRecoveryFixture("Reusable lease recursive chain", "C");
    const run2Id = randomUUID();
    const leafLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: run2Id, companyId: fixture.companyId, agentId: fixture.agentId, invocationSource: "manual", status: "running" });
    const run1Identity = {
      runnerInstanceId: "runner-1",
      environmentLeaseId: fixture.oldLeaseId,
      runId: fixture.runId,
      normalizedSessionId: "session-1",
      turnId: "turn-1",
      itemId: "item-1",
    };
    const run2Identity = {
      runnerInstanceId: "runner-1",
      environmentLeaseId: leafLeaseId,
      runId: run2Id,
      normalizedSessionId: "session-1",
      turnId: "turn-2",
      itemId: "item-2",
    };
    await db.insert(environmentLeases).values([
      {
        id: fixture.oldLeaseId,
        companyId: fixture.companyId,
        environmentId: fixture.environmentId,
        heartbeatRunId: fixture.runId,
        status: "expired",
        leasePolicy: "reuse_by_environment",
        cleanupStatus: "success",
        releasedAt: new Date(),
        provider: fixture.provider,
        providerLeaseId: "shared-task",
        metadata: {
          driver: "plugin",
          pluginId: fixture.pluginId,
          pluginKey: fixture.pluginId,
          driverKey: "tasks",
          agentId: fixture.agentId,
          runnerTaskLease: true,
          runnerTaskIdentity: {
            runnerId: run1Identity.runnerInstanceId,
            leaseId: run1Identity.environmentLeaseId,
            runId: run1Identity.runId,
            sessionId: run1Identity.normalizedSessionId,
            turnId: run1Identity.turnId,
            itemId: run1Identity.itemId,
          },
        },
      },
      {
        id: leafLeaseId,
        companyId: fixture.companyId,
        environmentId: fixture.environmentId,
        heartbeatRunId: run2Id,
        status: "active",
        leasePolicy: "reuse_by_environment",
        provider: fixture.provider,
        providerLeaseId: "shared-task",
        metadata: {
          driver: "plugin",
          pluginId: fixture.pluginId,
          pluginKey: fixture.pluginId,
          driverKey: "tasks",
          agentId: fixture.agentId,
          runnerTaskLease: true,
          runnerTaskDispatched: true,
          runnerTaskReused: true,
          runnerTaskPreviousLeaseId: fixture.oldLeaseId,
          runnerTaskIdentity: {
            runnerId: run2Identity.runnerInstanceId,
            leaseId: run2Identity.environmentLeaseId,
            runId: run2Identity.runId,
            sessionId: run2Identity.normalizedSessionId,
            turnId: run2Identity.turnId,
            itemId: run2Identity.itemId,
          },
        },
      },
    ]);
    const workers = {
      getWorker: () => ({ supportedMethods: ["environmentTask"] }),
      call: async () => ({
        kind: "state",
        taskId: "shared-task",
        state: { schema: "paperclip.runner.durable.state.v1", ...run1Identity, lifecycle: "suspended" },
      }),
    } as unknown as PluginWorkerManager;
    await expect(executeEnvironmentTask(db, workers, {
      companyId: fixture.companyId,
      leaseId: leafLeaseId,
      operation: { kind: "read_state", identity: run1Identity },
    })).resolves.toMatchObject({ kind: "state", taskId: "shared-task" });

    await expect(executeEnvironmentTask(db, workers, {
      companyId: fixture.companyId,
      leaseId: leafLeaseId,
      operation: { kind: "read_state", identity: { ...run1Identity, runId: randomUUID() } },
    })).rejects.toThrow("Plugin Runner state identity mismatch");
  });

  it("marks native_plugin_recovery_termination_unconfirmed as retryableCleanupPending only when all unsettled leases failed retryably", async () => {
    const retryableFixture = await seedRecoveryFixture("Retryable stop failure", "R");
    await db.insert(environmentLeases).values({
      id: retryableFixture.oldLeaseId,
      companyId: retryableFixture.companyId,
      environmentId: retryableFixture.environmentId,
      heartbeatRunId: retryableFixture.runId,
      status: "active",
      provider: retryableFixture.provider,
      providerLeaseId: "old-task-retryable",
      metadata: {
        driver: "plugin",
        pluginId: retryableFixture.pluginId,
        pluginKey: retryableFixture.pluginId,
        driverKey: "tasks",
        agentId: retryableFixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: true,
      },
    });
    const retryableWorkers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string) => {
        if (method === "environmentTask" || method === "environmentReleaseLease") {
          throw Object.assign(new Error("worker exception on stop"), {
            code: "WORKER_ERROR",
            rpcErrorCode: "worker_error",
          });
        }
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as PluginWorkerManager;
    const retryableRuntime = environmentRuntimeService(db, { pluginWorkerManager: retryableWorkers });
    await expect(environmentRunOrchestrator(db, { environmentRuntime: retryableRuntime }).acquireForRun({
      companyId: retryableFixture.companyId,
      selectedEnvironmentId: retryableFixture.environmentId,
      localEnvironmentId: randomUUID(),
      adapterType: "paperclip_runner",
      agentId: retryableFixture.agentId,
      issueId: null,
      heartbeatRunId: retryableFixture.runId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
      recoverPluginTask: true,
    })).rejects.toMatchObject({
      code: "native_plugin_recovery_termination_unconfirmed",
      retryableCleanupPending: true,
    });

    const nonRetryableFixture = await seedRecoveryFixture("Unbound receipt failure", "U");
    await db.insert(environmentLeases).values({
      id: nonRetryableFixture.oldLeaseId,
      companyId: nonRetryableFixture.companyId,
      environmentId: nonRetryableFixture.environmentId,
      heartbeatRunId: nonRetryableFixture.runId,
      status: "pending_cleanup",
      cleanupStatus: "failed",
      releasedAt: new Date(),
      provider: null,
      providerLeaseId: "old-task-unbound",
      metadata: {
        driver: "plugin",
        pluginId: nonRetryableFixture.pluginId,
        pluginKey: nonRetryableFixture.pluginId,
        driverKey: "tasks",
        agentId: nonRetryableFixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: false,
      },
    });
    const unboundWorkers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string) => {
        if (method === "environmentReleaseLease") return undefined;
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as PluginWorkerManager;
    const unboundRuntime = environmentRuntimeService(db, { pluginWorkerManager: unboundWorkers });
    await expect(environmentRunOrchestrator(db, { environmentRuntime: unboundRuntime }).acquireForRun({
      companyId: nonRetryableFixture.companyId,
      selectedEnvironmentId: nonRetryableFixture.environmentId,
      localEnvironmentId: randomUUID(),
      adapterType: "paperclip_runner",
      agentId: nonRetryableFixture.agentId,
      issueId: null,
      heartbeatRunId: nonRetryableFixture.runId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
      recoverPluginTask: true,
    })).rejects.toMatchObject({
      code: "native_plugin_recovery_termination_unconfirmed",
      retryableCleanupPending: false,
    });
  });

  it("classifies raw JsonRpcCallError failures from environmentReleaseLease after stop succeeds", async () => {
    const retryableReleaseFixture = await seedRecoveryFixture("Retryable release-only failure", "T");
    await db.insert(environmentLeases).values({
      id: retryableReleaseFixture.oldLeaseId,
      companyId: retryableReleaseFixture.companyId,
      environmentId: retryableReleaseFixture.environmentId,
      heartbeatRunId: retryableReleaseFixture.runId,
      status: "active",
      provider: retryableReleaseFixture.provider,
      providerLeaseId: "old-task-release-retryable",
      metadata: {
        driver: "plugin",
        pluginId: retryableReleaseFixture.pluginId,
        pluginKey: retryableReleaseFixture.pluginId,
        driverKey: "tasks",
        agentId: retryableReleaseFixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: true,
      },
    });
    const retryableReleaseWorkers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        if (method === "environmentTask") {
          if (params.operation.kind === "status") {
            return { kind: "status", taskId: params.taskId, phase: "cancelled", executionStopped: true, sessionStateAvailable: true };
          }
          return { kind: "accepted", taskId: params.taskId };
        }
        if (method === "environmentReleaseLease") {
          throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.WORKER_ERROR, message: "HTTP 503 service unavailable" });
        }
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as PluginWorkerManager;
    const retryableReleaseRuntime = environmentRuntimeService(db, { pluginWorkerManager: retryableReleaseWorkers });
    await expect(environmentRunOrchestrator(db, { environmentRuntime: retryableReleaseRuntime }).acquireForRun({
      companyId: retryableReleaseFixture.companyId,
      selectedEnvironmentId: retryableReleaseFixture.environmentId,
      localEnvironmentId: randomUUID(),
      adapterType: "paperclip_runner",
      agentId: retryableReleaseFixture.agentId,
      issueId: null,
      heartbeatRunId: retryableReleaseFixture.runId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
      recoverPluginTask: true,
    })).rejects.toMatchObject({
      code: "native_plugin_recovery_termination_unconfirmed",
      retryableCleanupPending: true,
    });

    const nonRetryableReleaseFixture = await seedRecoveryFixture("Non-retryable release-only failure", "N");
    await db.insert(environmentLeases).values({
      id: nonRetryableReleaseFixture.oldLeaseId,
      companyId: nonRetryableReleaseFixture.companyId,
      environmentId: nonRetryableReleaseFixture.environmentId,
      heartbeatRunId: nonRetryableReleaseFixture.runId,
      status: "active",
      provider: nonRetryableReleaseFixture.provider,
      providerLeaseId: "old-task-release-non-retryable",
      metadata: {
        driver: "plugin",
        pluginId: nonRetryableReleaseFixture.pluginId,
        pluginKey: nonRetryableReleaseFixture.pluginId,
        driverKey: "tasks",
        agentId: nonRetryableReleaseFixture.agentId,
        runnerTaskLease: true,
        runnerTaskDispatched: true,
      },
    });
    const nonRetryableReleaseWorkers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        if (method === "environmentTask") {
          if (params.operation.kind === "status") {
            return { kind: "status", taskId: params.taskId, phase: "cancelled", executionStopped: true, sessionStateAvailable: true };
          }
          return { kind: "accepted", taskId: params.taskId };
        }
        if (method === "environmentReleaseLease") {
          throw new JsonRpcCallError({ code: PLUGIN_RPC_ERROR_CODES.CAPABILITY_DENIED, message: "capability denied" });
        }
        throw new Error(`Unexpected method ${method}`);
      },
    } as unknown as PluginWorkerManager;
    const nonRetryableReleaseRuntime = environmentRuntimeService(db, { pluginWorkerManager: nonRetryableReleaseWorkers });
    await expect(environmentRunOrchestrator(db, { environmentRuntime: nonRetryableReleaseRuntime }).acquireForRun({
      companyId: nonRetryableReleaseFixture.companyId,
      selectedEnvironmentId: nonRetryableReleaseFixture.environmentId,
      localEnvironmentId: randomUUID(),
      adapterType: "paperclip_runner",
      agentId: nonRetryableReleaseFixture.agentId,
      issueId: null,
      heartbeatRunId: nonRetryableReleaseFixture.runId,
      persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null,
      recoverPluginTask: true,
    })).rejects.toMatchObject({
      code: "native_plugin_recovery_termination_unconfirmed",
      retryableCleanupPending: false,
    });
  });
});
