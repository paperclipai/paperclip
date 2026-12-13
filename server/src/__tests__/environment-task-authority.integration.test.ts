import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, completionContracts, createDb, environmentLeases, environments, heartbeatRuns, issues, nativeRunFinalizations, nativeRunResults, plugins, sandboxCreationOperations } from "@paperclipai/db";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest, type RunnerProviderLaunchRequirements } from "@paperclipai/paperclip-runner";
import { isConfirmedStoppedUnavailablePluginCheckpoint, resolvePluginTaskResume } from "../services/environment-task-runtime.js";
import type { PluginTaskResumeRefusal } from "../services/plugin-task-resume.js";
import { hasBoundRemoteStopReceipt, hasRemoteTerminationReceipt, remoteExecutionHasReleased, remoteExecutionHasStopped,
  remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentService } from "../services/environments.js";
import { assertAttachedPortableTask, reconcilePluginTaskAdmission } from "../services/plugin-task-ownership.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { createPluginRunnerTaskOwner } from "../services/native-runtime/plugin-runner-task.js";
import { NativeExecutionContext } from "../services/native-runtime/native-execution-context.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const support = await getEmbeddedPostgresTestSupport();
const databaseSuite = support.supported ? describe : describe.skip;
/** A resume refusal keeps its original message and names the check that failed. */
const refused = (reason: PluginTaskResumeRefusal) => `Plugin Runner retained session is not authorized (reason: ${reason})`;

databaseSuite("environment task lease authority", () => {
  let db: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("environment-task-authority");
    stopDb = started.cleanup; db = createDb(started.connectionString);
  });
  afterAll(async () => { await stopDb?.(); });

  it.each(["dispatch", "writeback"])("fences stale owner %s through maintained physical task replacement", async mode => {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID(), pluginId = randomUUID(), runId = randomUUID(), leaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Warm candidate", issuePrefix: `T${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-warm-replacement", version: "1", status: "ready",
      manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }] } as never });
    await db.insert(environments).values({ id: environmentId, name: `Fixture ${environmentId}`, driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environmentLeases).values({ id: leaseId, companyId, environmentId, heartbeatRunId: runId,
      provider: "plugin:fixture:tasks", providerLeaseId: "stopped-task", status: "active", leasePolicy: "reuse_by_environment",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", runnerTaskLease: true, runnerTaskReused: true } });
    const calls: string[] = [], stoppedTasks: string[] = [];
    let holdStatus = false, releaseStatus!: () => void, enterStatus!: () => void;
    const statusEntered = new Promise<void>(resolve => { enterStatus = resolve; });
    const statusReleased = new Promise<void>(resolve => { releaseStatus = resolve; });
    const workers = { getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call: async (_plugin: string, method: string, params: any, _timeout?: number, _sink?: unknown, settled?: () => void) => {
        calls.push(method === "environmentTask" ? params.operation.kind : method);
        if (method === "environmentTask" && params.operation.kind === "stop") stoppedTasks.push(params.taskId);
        if (method === "environmentTask" && params.operation.kind === "status" && holdStatus) {
          holdStatus = false; enterStatus(); await statusReleased;
        }
        try {
          if (method === "environmentAcquireLease") return { providerLeaseId: "replacement-task" };
          if (params.operation.kind === "status") return { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true };
          if (params.operation.kind === "describe") return { kind: "description", taskId: params.taskId,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` }, executionContextVersion: 1 };
          return { kind: "accepted", taskId: params.taskId };
        } finally { settled?.(); }
      },
    } as unknown as PluginWorkerManager;
    const context = new NativeExecutionContext({ binding: { companyId, agentId, runId } } as never, 1_000);
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const task = (operation: unknown, options?: { expectedTaskId?: string }) => runtime.task({ companyId, leaseId,
      operation: operation as never, ...options });
    const identity = { runnerInstanceId: "runner", environmentLeaseId: leaseId, runId, normalizedSessionId: "session", turnId: "turn", itemId: "item" };
    const oldOwner = createPluginRunnerTaskOwner({ taskId: "stopped-task", task, projectIds: [], harness: "codex", adoptIdentity: identity });
    const oldRegistration = await oldOwner.registration({} as never, runId);
    holdStatus = mode === "writeback";
    const lateStatus = holdStatus ? task({ kind: "status" }, { expectedTaskId: "stopped-task" }) : Promise.resolve();
    if (holdStatus) await statusEntered;
    try {
      await expect(environmentRuntimeService(db, { pluginWorkerManager: workers }).task({ companyId, leaseId,
        operation: { kind: "describe" }, executionContext: context })).resolves.toMatchObject({ kind: "description", taskId: "replacement-task" });
      expect(calls).toEqual([...(mode === "writeback" ? ["status"] : []), "status", "complete", "environmentAcquireLease", "describe"]);
      expect(context.pending).toBe(false);
      const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(lease.providerLeaseId).toBe("replacement-task");
      expect(lease.metadata?.runnerTaskReused).toBe(false);
      expect(JSON.stringify(lease.metadata)).not.toContain(context.id);
      releaseStatus(); await lateStatus;
      const [afterLateStatus] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(afterLateStatus.metadata?.runnerTaskExecutionStopped).toBe(false);
      const failedCleanup = await oldRegistration.checkpoint("unsettled").then(() => undefined, error => error);
      expect(stoppedTasks).not.toContain("replacement-task");
      expect(failedCleanup).toBeInstanceOf(Error);
      const nextOwner = createPluginRunnerTaskOwner({ taskId: "replacement-task", task, projectIds: [], harness: "codex", adoptIdentity: identity });
      const nextRegistration = await nextOwner.registration({} as never, runId);
      try { await expect(nextRegistration.checkpoint("unsettled")).resolves.toBeUndefined(); }
      finally { await nextRegistration.release("detach"); }
      expect(stoppedTasks).toEqual(["replacement-task"]);
    } finally { releaseStatus(); await lateStatus.catch(() => undefined); context.finish(); await oldRegistration.release("detach"); }
  });

  it.each(["late", "post-result", "retiring"])("queues a replacement instead of attaching after %s startup cancellation", async mode => {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID(), pluginId = randomUUID(), runId = randomUUID(), leaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Warm candidate", issuePrefix: `T${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-warm-replacement", version: "1", status: "ready",
      manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }] } as never });
    await db.insert(environments).values({ id: environmentId, name: `Fixture ${environmentId}`, driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environmentLeases).values({ id: leaseId, companyId, environmentId, heartbeatRunId: runId,
      provider: "plugin:fixture:tasks", providerLeaseId: "stopped-task", status: "active", leasePolicy: "reuse_by_environment",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", runnerTaskLease: true, runnerTaskReused: true } });
    const calls: string[] = [];
    let reply!: () => Promise<void>, acquiring!: () => void;
    const entered = new Promise<void>(resolve => { acquiring = resolve; });
    const workers = { getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call: async (_plugin: string, method: string, params: any, _timeout?: number, _sink?: unknown, settled?: () => void, _contextId?: string, observe?: (result: any) => Promise<void>) => {
        calls.push(method === "environmentTask" ? params.operation.kind : method);
        try {
          if (method === "environmentAcquireLease") return await new Promise(resolve => {
            reply = async () => { const result = { providerLeaseId: "replacement-task", metadata: { binding: "fresh" } };
              await observe?.(result);
              if (mode === "retiring") await db.update(environmentLeases).set({ metadata: { driver: "plugin", pluginId, driverKey: "tasks", runnerTaskRetiring: true } }).where(eq(environmentLeases.id, leaseId));
              resolve(result); };
            acquiring();
          });
          if (params.operation.kind === "status") return { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true };
          if (params.operation.kind === "describe") return { kind: "description", taskId: params.taskId,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` }, executionContextVersion: 1 };
          return { kind: "accepted", taskId: params.taskId };
        } finally { settled?.(); }
      },
    } as unknown as PluginWorkerManager;
    const context = new NativeExecutionContext({ binding: { companyId, agentId, runId } } as never, 1_000);
    if (mode === "post-result") {
      const wait = context.wait.bind(context);
      vi.spyOn(context, "wait").mockImplementation(operation => wait(async () => {
        const value = await operation(); context.abort(new Error("Cancelled after recording")); return value;
      }));
    }
    try {
      const request = environmentRuntimeService(db, { pluginWorkerManager: workers }).task({ companyId, leaseId,
        operation: { kind: "describe" }, executionContext: context });
      const rejected = expect(request).rejects.toThrow("operation unavailable");
      await entered;
      if (mode === "late") {
        context.abort(new Error("Startup cancelled"));
        await rejected;
        expect(context.pending).toBe(true);
      }
      await reply(); await rejected;
      expect(context.pending).toBe(false);
      const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(lease.providerLeaseId).toBe("stopped-task");
      const [creation] = await db.select().from(sandboxCreationOperations).where(eq(sandboxCreationOperations.runId, runId));
      expect(creation.state).toBe("cleanup_pending");
      expect(creation.metadata.runnerTaskCreationContextId).toBe(context.id);
      const [cleanup] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, creation.leaseId!));
      expect(cleanup).toMatchObject({ heartbeatRunId: runId, providerLeaseId: "replacement-task", status: "pending_cleanup" });
      expect(cleanup.metadata).toMatchObject({ runnerTaskLease: true, providerMetadata: { binding: "fresh" } });
      expect(calls).not.toContain("describe");
    } finally { context.finish(); }
  });

  it.each([
    { retained: false, replaced: true },
    { retained: true, replaced: false },
  ])("replaces a stopped physical task for a later same-run attempt unless it retains a session (retained=$retained)", async ({ retained, replaced }) => {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID(), pluginId = randomUUID(), runId = randomUUID(), leaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Retry candidate", issuePrefix: `T${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-stopped-replacement", version: "1", status: "ready",
      manifestJson: { capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }] } as never });
    await db.insert(environments).values({ id: environmentId, name: `Fixture ${environmentId}`, driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environmentLeases).values({ id: leaseId, companyId, environmentId, heartbeatRunId: runId,
      provider: "plugin:fixture:tasks", providerLeaseId: "tombstoned-task", status: "active", leasePolicy: "reuse_by_environment",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", runnerTaskLease: true, runnerTaskReused: false,
        runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: retained } });
    const calls: string[] = [];
    const workers = { getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call: async (_plugin: string, method: string, params: any, _timeout?: number, _sink?: unknown, settled?: () => void) => {
        calls.push(method === "environmentTask" ? `${params.operation.kind}:${params.taskId}` : method);
        try {
          if (method === "environmentAcquireLease") return { providerLeaseId: "replacement-task" };
          if (params.operation.kind === "status") return { kind: "status", taskId: params.taskId, phase: "cancelled",
            executionStopped: true, sessionStateAvailable: retained };
          if (params.operation.kind === "describe") return { kind: "description", taskId: params.taskId,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` }, executionContextVersion: 1 };
          return { kind: "accepted", taskId: params.taskId };
        } finally { settled?.(); }
      },
    } as unknown as PluginWorkerManager;
    const context = new NativeExecutionContext({ binding: { companyId, agentId, runId } } as never, 1_000);
    try {
      await expect(environmentRuntimeService(db, { pluginWorkerManager: workers }).task({ companyId, leaseId,
        operation: { kind: "describe" }, executionContext: context })).resolves.toMatchObject({ kind: "description",
        taskId: replaced ? "replacement-task" : "tombstoned-task" });
      const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      if (replaced) {
        expect(calls).toEqual(["status:tombstoned-task", "complete:tombstoned-task", "environmentAcquireLease", "describe:replacement-task"]);
        expect(lease.providerLeaseId).toBe("replacement-task");
        expect(lease.metadata).toMatchObject({ runnerTaskExecutionStopped: false, runnerTaskDispatched: false,
          runnerTaskSessionRetained: false });
      } else {
        expect(calls).toEqual(["describe:tombstoned-task"]);
        expect(lease.providerLeaseId).toBe("tombstoned-task");
      }
    } finally { context.finish(); }
  });

  it("authorizes a new task lease only after scoped prior execution has stopped", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID(), pluginId = randomUUID();
    const oldRunId = randomUUID(), nextRunId = randomUUID(), oldLeaseId = randomUUID(), nextLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Lease transition", issuePrefix: `T${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", role: "engineer", adapterType: "paperclip_runner" });
    await db.insert(environments).values({ id: environmentId, name: `Fixture ${environmentId}`, driver: "plugin", config: {} });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-continuation", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    await db.insert(heartbeatRuns).values([
      { id: oldRunId, companyId, agentId, invocationSource: "manual", status: "succeeded" },
      { id: nextRunId, companyId, agentId, invocationSource: "manual", status: "running" },
    ]);
    const pin = { driver: "plugin", pluginId, driverKey: "tasks", environmentId, runnerTaskLease: true,
      runnerTaskProjectAuthValidation: { configurationId: "fixture", provider: "openai", projectIds: [] } };
    const prior = { id: oldLeaseId, companyId, environmentId, heartbeatRunId: oldRunId, provider: "plugin:fixture:tasks", providerLeaseId: "old-task" };
    await db.insert(environmentLeases).values([
      { ...prior, status: "released", leasePolicy: "ephemeral", cleanupStatus: "success", releasedAt: new Date(),
        metadata: { ...pin, runnerTaskSessionRetained: true, runnerTaskIdentity: { runnerId: "runner", leaseId: oldLeaseId, runId: oldRunId, sessionId: "session", turnId: "prior-turn", itemId: "prior-item" }, remoteExecutionTermination: remoteTerminationReceipt(prior, { providerLeaseId: "old-task", state: "stopped" }) } },
      { id: nextLeaseId, companyId, environmentId, heartbeatRunId: nextRunId, provider: prior.provider, providerLeaseId: "new-task",
        status: "active", leasePolicy: "ephemeral", metadata: pin },
    ]);
    const priorIdentity = { runnerInstanceId: "runner", normalizedSessionId: "session", environmentLeaseId: oldLeaseId, runId: oldRunId };
    const authorize = () => resolvePluginTaskResume(db, { companyId, leaseId: nextLeaseId, priorIdentity });
    await expect(authorize()).resolves.toBe("old-task");
    for (const field of ["runnerInstanceId", "environmentLeaseId", "normalizedSessionId", "runId"]) {
      await expect(resolvePluginTaskResume(db, { companyId, leaseId: nextLeaseId,
        priorIdentity: { ...priorIdentity, [field]: randomUUID() } })).rejects.toThrow(refused("predecessor_candidate_missing"));
    }
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, oldRunId));
    await expect(authorize()).rejects.toThrow(refused("predecessor_run_active"));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, oldRunId));
    await expect(resolvePluginTaskResume(db, { companyId: randomUUID(), leaseId: nextLeaseId, priorIdentity })).rejects.toThrow(refused("next_lease_missing"));
    await db.update(environmentLeases).set({ metadata: { ...pin, pluginId: randomUUID() } }).where(eq(environmentLeases.id, nextLeaseId));
    await expect(authorize()).rejects.toThrow(refused("provider_mismatch"));
    await db.update(environmentLeases).set({ metadata: pin }).where(eq(environmentLeases.id, nextLeaseId));
    await db.update(environmentLeases).set({ providerLeaseId: "old-task" }).where(eq(environmentLeases.id, nextLeaseId));
    await expect(authorize()).rejects.toThrow(refused("same_provider_task"));
    await db.update(environmentLeases).set({ providerLeaseId: "new-task" }).where(eq(environmentLeases.id, nextLeaseId));
    const otherEnvironmentId = randomUUID();
    await db.insert(environments).values({ id: otherEnvironmentId, name: `Fixture ${otherEnvironmentId}`, driver: "plugin", config: {} });
    await db.update(environmentLeases).set({ environmentId: otherEnvironmentId }).where(eq(environmentLeases.id, nextLeaseId));
    await expect(authorize()).rejects.toThrow(refused("scope_mismatch"));
    await db.update(environmentLeases).set({ environmentId }).where(eq(environmentLeases.id, nextLeaseId));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, nextRunId));
    await expect(authorize()).rejects.toThrow(refused("next_run_not_running"));
    await db.update(heartbeatRuns).set({ status: "running" }).where(eq(heartbeatRuns.id, nextRunId));
    await expect(authorize()).resolves.toBe("old-task");
    await db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.id, oldLeaseId));
    await expect(authorize()).rejects.toThrow(refused("predecessor_not_stopped"));
    await db.update(environmentLeases).set({ cleanupStatus: "success" }).where(eq(environmentLeases.id, oldLeaseId));
    let sessionStateAvailable: boolean | undefined = false;
    const operations: string[] = [];
    const call = vi.fn(async (_id: string, _method: string, params: any) => ["read_state", "archive_state"].includes(params.operation.kind)
        ? { kind: "state", taskId: params.taskId, state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended",
            ...(params.operation.identity ?? params.operation.priorIdentity) } }
        : params.operation.kind === "status"
          ? (operations.push("status"), {
              kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true,
              ...(sessionStateAvailable !== undefined ? { sessionStateAvailable } : {}),
            })
        : { kind: "accepted", taskId: params.taskId });
    const workers = { getWorker: () => ({ supportedMethods: ["environmentTask"] }), call } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const runner = { runnerId: "runner", leaseId: oldLeaseId, sessionId: "session", runId: nextRunId,
      turnId: "turn", itemId: "item", harness: "codex", protocolMin: 1, protocolMax: 3 };
    const checkpointIdentity = { ...priorIdentity, turnId: "prior-turn", itemId: "prior-item" };
    const [source] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
    const portableTargetLeaseId = randomUUID();
    await db.update(environmentLeases).set({ metadata: { ...source.metadata, portableTaskSuccessor: {
      sourceLeaseId: oldLeaseId, targetLeaseId: portableTargetLeaseId,
      operation: { kind: "ensure_ownership", operationId: portableTargetLeaseId, sourceTaskId: "old-task",
        sourceGeneration: "source-generation", targetGeneration: "target-generation", policy: "ordinary", identity: checkpointIdentity },
    } } }).where(eq(environmentLeases.id, oldLeaseId));
    await expect(authorize()).rejects.toThrow(refused("predecessor_candidate_missing"));
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: nextLeaseId, priorIdentity, inspectCheckpoint: true })).rejects.toThrow(refused("predecessor_candidate_missing"));
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "read_state", identity: checkpointIdentity, resumeFrom: "old-task",
    } })).rejects.toThrow("not authorized");
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "submit", preparedLaunchId: "fixture", projectIds: [], bootstrapTicket: "fixture", runner, resumeFrom: "old-task",
    } })).rejects.toThrow("not authorized");
    expect(call).not.toHaveBeenCalled();
    await db.update(environmentLeases).set({ metadata: { ...source.metadata, runnerTaskSessionRetained: false } }).where(eq(environmentLeases.id, oldLeaseId));
    await expect(authorize()).rejects.toThrow(refused("predecessor_candidate_missing"));
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: nextLeaseId, priorIdentity, inspectCheckpoint: true })).resolves.toBe("old-task");
    const inspect = () => runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "read_state", identity: checkpointIdentity, resumeFrom: "old-task",
    } });
    const unconfirmed = await inspect().catch(caught => caught);
    expect(unconfirmed).toBeInstanceOf(Error);
    expect(unconfirmed.message).toContain(refused("checkpoint_status_unconfirmed"));
    expect(unconfirmed.pluginTaskCheckpointStatus).toEqual({ executionStopped: true, sessionStateAvailable: false });
    expect(isConfirmedStoppedUnavailablePluginCheckpoint(unconfirmed)).toBe(true);
    sessionStateAvailable = undefined;
    const unknownAvailability = await inspect().catch(caught => caught);
    expect(unknownAvailability).toBeInstanceOf(Error);
    expect(unknownAvailability.message).toContain(refused("checkpoint_status_unconfirmed"));
    expect(unknownAvailability.pluginTaskCheckpointStatus).toEqual({ executionStopped: true });
    expect(isConfirmedStoppedUnavailablePluginCheckpoint(unknownAvailability)).toBe(false);
    sessionStateAvailable = false;
    await expect(authorize()).rejects.toThrow(refused("predecessor_candidate_missing"));
    // Discovery cannot launch, and cannot bypass the original termination receipt.
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "submit", preparedLaunchId: "fixture", projectIds: [], bootstrapTicket: "fixture", runner, resumeFrom: "old-task",
    } })).rejects.toThrow("resume identity mismatch");
    await db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.id, oldLeaseId));
    await expect(inspect()).rejects.toThrow(refused("predecessor_not_stopped"));
    expect(operations).toEqual(["status", "status"]);
    await db.update(environmentLeases).set({ cleanupStatus: "success" }).where(eq(environmentLeases.id, oldLeaseId));
    sessionStateAvailable = true;
    await expect(inspect()).resolves.toMatchObject({ kind: "state" });
    expect(operations).toEqual(["status", "status", "status"]);
    await expect(authorize()).resolves.toBe("old-task");
    for (const operation of [
      { kind: "read_state" as const, identity: checkpointIdentity, resumeFrom: "old-task" },
      { kind: "archive_state" as const, priorIdentity: checkpointIdentity, archiveKey: "a".repeat(24), resumeFrom: "old-task" },
    ]) {
      await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation })).resolves.toMatchObject({ kind: "state" });
      await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: { ...operation, resumeFrom: "other-task" } })).rejects.toThrow("resume identity mismatch");
    }
    for (const key of ["turnId", "itemId"]) {
      await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
        kind: "read_state", identity: { ...checkpointIdentity, [key]: "foreign" }, resumeFrom: "old-task",
      } })).rejects.toThrow("resume identity mismatch");
    }
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "read_state", identity: { ...checkpointIdentity, runId: nextRunId }, resumeFrom: "old-task",
    } })).rejects.toThrow("resume identity mismatch");
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "submit", preparedLaunchId: "fixture", projectIds: [], bootstrapTicket: "fixture", runner, resumeFrom: "old-task",
    } })).resolves.toMatchObject({ kind: "accepted" });
    const [second] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, nextLeaseId));
    await db.update(environmentLeases).set({ status: "released", cleanupStatus: "success", releasedAt: new Date(),
      metadata: { ...second.metadata, runnerTaskSessionRetained: true,
        remoteExecutionTermination: remoteTerminationReceipt(second, { providerLeaseId: "new-task", state: "stopped" }) },
    }).where(eq(environmentLeases.id, nextLeaseId));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, nextRunId));
    const thirdRunId = randomUUID(), thirdLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values({ id: thirdRunId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environmentLeases).values({ id: thirdLeaseId, companyId, environmentId, heartbeatRunId: thirdRunId,
      status: "active", provider: prior.provider, providerLeaseId: "third-task", metadata: pin });
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: thirdLeaseId,
      priorIdentity: { ...priorIdentity, runId: nextRunId } })).resolves.toBe("new-task");
    const submit = { kind: "submit", preparedLaunchId: "fixture", projectIds: [], bootstrapTicket: "fixture", runner: { ...runner, runId: thirdRunId }, resumeFrom: "new-task" } as const;
    await expect(runtime.task({ companyId, leaseId: thirdLeaseId, operation: { ...submit, projectIds: [] } })).resolves.toMatchObject({ kind: "accepted" });
    await expect(runtime.task({ companyId, leaseId: thirdLeaseId, operation: { ...submit, projectIds: [], runner } })).rejects.toThrow("identity mismatch");
    // Same-run recovery must choose the latest task in the saved lineage, not an earlier physical lease.
    const [third] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, thirdLeaseId));
    await db.update(environmentLeases).set({ status: "released", cleanupStatus: "success", releasedAt: new Date(),
      metadata: { ...third.metadata, runnerTaskSessionRetained: true,
        remoteExecutionTermination: remoteTerminationReceipt(third, { providerLeaseId: "third-task", state: "stopped" }) },
    }).where(eq(environmentLeases.id, thirdLeaseId));
    const retryLeaseId = randomUUID();
    await db.insert(environmentLeases).values({ id: retryLeaseId, companyId, environmentId, heartbeatRunId: thirdRunId,
      status: "active", provider: prior.provider, providerLeaseId: "retry-task", metadata: pin });
    const retryIdentity = { ...checkpointIdentity, runId: thirdRunId, turnId: "turn", itemId: "item" };
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: retryLeaseId,
      priorIdentity: retryIdentity })).resolves.toBe("third-task");
    await expect(runtime.task({ companyId, leaseId: retryLeaseId, operation: {
      kind: "read_state", identity: retryIdentity, resumeFrom: "third-task",
    } })).resolves.toMatchObject({ kind: "state", state: { ...retryIdentity, lifecycle: "suspended" } });
    await expect(runtime.task({ companyId, leaseId: retryLeaseId, operation: { ...submit, projectIds: [], resumeFrom: "third-task" } })).resolves.toMatchObject({ kind: "accepted" });
    const [retry] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, retryLeaseId));
    await db.update(environmentLeases).set({ status: "released", cleanupStatus: "success", releasedAt: new Date(),
      metadata: { ...retry.metadata, runnerTaskSessionRetained: true,
        remoteExecutionTermination: remoteTerminationReceipt(retry, { providerLeaseId: "retry-task", state: "stopped" }) },
    }).where(eq(environmentLeases.id, retryLeaseId));
    const finalLeaseId = randomUUID();
    await db.insert(environmentLeases).values({ id: finalLeaseId, companyId, environmentId, heartbeatRunId: thirdRunId,
      status: "active", provider: prior.provider, providerLeaseId: "final-task", metadata: pin });
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: finalLeaseId,
      priorIdentity: { ...priorIdentity, runId: thirdRunId } })).resolves.toBe("retry-task");

  });

  async function seedTaskPlugin(name: string) {
    const companyId = randomUUID(), agentId = randomUUID(), environmentId = randomUUID(), pluginId = randomUUID();
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `T${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(environments).values({ id: environmentId, name: `Fixture ${environmentId}`, driver: "plugin",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: `fixture-${name}`, version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const pin = { driver: "plugin", pluginId, driverKey: "tasks", environmentId, runnerTaskLease: true,
      runnerTaskProjectAuthValidation: { configurationId: "fixture", provider: "openai", projectIds: [] } };
    return { companyId, agentId, environmentId, pin };
  }

  it("records a per-turn task's stop receipt when it settles, before its held lease release", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("per-turn-stop");
    const oldRunId = randomUUID(), nextRunId = randomUUID(), oldLeaseId = randomUUID(), nextLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: oldRunId, companyId, agentId, invocationSource: "manual", status: "running" },
      { id: nextRunId, companyId, agentId, invocationSource: "manual", status: "running" },
    ]);
    const prior = { id: oldLeaseId, companyId, environmentId, heartbeatRunId: oldRunId, provider: "plugin:fixture:tasks", providerLeaseId: "old-task" };
    const oldIdentity = { runnerId: "runner", leaseId: oldLeaseId, runId: oldRunId, sessionId: "session", turnId: "prior-turn", itemId: "prior-item" };
    await db.insert(environmentLeases).values([
      { ...prior, status: "active", leasePolicy: "ephemeral", metadata: { ...pin, runnerTaskDispatched: true,
        runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false, runnerTaskIdentity: oldIdentity } },
      { id: nextLeaseId, companyId, environmentId, heartbeatRunId: nextRunId, provider: prior.provider, providerLeaseId: "new-task",
        status: "active", leasePolicy: "ephemeral", metadata: pin },
    ]);
    let executionStopped = false;
    const call = vi.fn(async (_id: string, method: string, params: any) => method !== "environmentTask" ? undefined
      : ["read_state", "archive_state"].includes(params.operation.kind)
      ? { kind: "state", taskId: params.taskId, state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended",
          ...(params.operation.identity ?? params.operation.priorIdentity) } }
      : params.operation.kind === "status"
        ? { kind: "status", taskId: params.taskId, phase: executionStopped ? "completed" : "running", executionStopped, sessionStateAvailable: executionStopped }
        : { kind: "accepted", taskId: params.taskId });
    const workers = { isRunning: () => true, getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease"] }), call } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const readLease = async (id: string) => (await db.select().from(environmentLeases).where(eq(environmentLeases.id, id)))[0]!;
    const priorIdentity = { runnerInstanceId: "runner", normalizedSessionId: "session", environmentLeaseId: oldLeaseId, runId: oldRunId };
    const checkpointIdentity = { ...priorIdentity, turnId: "prior-turn", itemId: "prior-item" };
    const runner = { runnerId: "runner", leaseId: oldLeaseId, sessionId: "session", runId: nextRunId,
      turnId: "turn", itemId: "item", harness: "codex", protocolMin: 1, protocolMax: 3 };
    const authorize = (inspectCheckpoint?: boolean) => resolvePluginTaskResume(db, { companyId, leaseId: nextLeaseId, priorIdentity, inspectCheckpoint });

    // Neither a running status nor a completion without a provider stop is stop proof.
    await runtime.task({ companyId, leaseId: oldLeaseId, operation: { kind: "status" } });
    await runtime.task({ companyId, leaseId: oldLeaseId, operation: { kind: "complete" } });
    expect((await readLease(oldLeaseId)).metadata).not.toHaveProperty("remoteExecutionTermination");
    expect(await remoteExecutionHasStopped(db, companyId, oldRunId)).toBe(false);

    // The turn checkpoint stops and completes the task; release of the lease is still held.
    executionStopped = true;
    await runtime.task({ companyId, leaseId: oldLeaseId, operation: { kind: "stop" } });
    await runtime.task({ companyId, leaseId: oldLeaseId, operation: { kind: "status" } });
    await runtime.task({ companyId, leaseId: oldLeaseId, operation: { kind: "complete" } });
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, oldRunId));
    const settled = await readLease(oldLeaseId);
    expect(settled).toMatchObject({ status: "active", releasedAt: null, cleanupStatus: null, metadata: {
      runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true, runnerTaskDispatched: false,
      remoteExecutionTermination: { schema: "paperclip.remote-termination.v1", companyId, runId: oldRunId, leaseId: oldLeaseId,
        provider: prior.provider, providerLeaseId: "old-task", state: "stopped" } } });
    expect(hasBoundRemoteStopReceipt(settled)).toBe(true);
    expect(hasRemoteTerminationReceipt(settled)).toBe(false);
    expect(await remoteExecutionHasStopped(db, companyId, oldRunId)).toBe(true);
    expect(await remoteExecutionHasReleased(db, companyId, oldRunId)).toBe(false);

    // The follow-up can inspect and launch from the checkpoint while the predecessor is unreleased.
    await expect(authorize(true)).resolves.toBe("old-task");
    await expect(authorize()).resolves.toBe("old-task");
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "read_state", identity: checkpointIdentity, resumeFrom: "old-task",
    } })).resolves.toMatchObject({ kind: "state", state: { ...checkpointIdentity, lifecycle: "suspended" } });

    // A receipt for another physical task, a second unstopped predecessor lease, or a release
    // that started without settling still refuses authority.
    await db.update(environmentLeases).set({ metadata: { ...settled.metadata, remoteExecutionTermination:
      remoteTerminationReceipt({ ...prior, providerLeaseId: "other-task" }, { providerLeaseId: "other-task", state: "stopped" }) } })
      .where(eq(environmentLeases.id, oldLeaseId));
    await expect(authorize(true)).rejects.toThrow(refused("predecessor_not_stopped"));
    await expect(authorize()).rejects.toThrow(refused("predecessor_not_stopped"));
    await db.update(environmentLeases).set({ metadata: settled.metadata }).where(eq(environmentLeases.id, oldLeaseId));
    const siblingId = randomUUID();
    await db.insert(environmentLeases).values({ id: siblingId, companyId, environmentId, heartbeatRunId: oldRunId,
      provider: prior.provider, providerLeaseId: "sibling-task", status: "active", leasePolicy: "ephemeral", metadata: pin });
    await expect(authorize(true)).rejects.toThrow(refused("predecessor_not_stopped"));
    await expect(authorize()).rejects.toThrow(refused("predecessor_not_stopped"));
    await db.delete(environmentLeases).where(eq(environmentLeases.id, siblingId));
    await db.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed", releasedAt: new Date() })
      .where(eq(environmentLeases.id, oldLeaseId));
    await expect(authorize()).rejects.toThrow(refused("predecessor_not_stopped"));
    await db.update(environmentLeases).set({ status: "active", cleanupStatus: null, releasedAt: null }).where(eq(environmentLeases.id, oldLeaseId));
    await expect(authorize()).resolves.toBe("old-task");

    // Dispatching new execution invalidates a stop receipt on that lease.
    const next = await readLease(nextLeaseId);
    await db.update(environmentLeases).set({ metadata: { ...next.metadata, runnerTaskExecutionStopped: true,
      remoteExecutionTermination: remoteTerminationReceipt(next, { providerLeaseId: "new-task", state: "stopped" }) } })
      .where(eq(environmentLeases.id, nextLeaseId));
    expect(await remoteExecutionHasStopped(db, companyId, nextRunId)).toBe(true);
    await expect(runtime.task({ companyId, leaseId: nextLeaseId, operation: {
      kind: "submit", preparedLaunchId: "fixture", projectIds: [], bootstrapTicket: "fixture", runner, resumeFrom: "old-task",
    } })).resolves.toMatchObject({ kind: "accepted" });
    expect((await readLease(nextLeaseId)).metadata).not.toHaveProperty("remoteExecutionTermination");
    expect(await remoteExecutionHasStopped(db, companyId, nextRunId)).toBe(false);

    // Release still writes its own receipt over the settlement receipt.
    const releaseErrors: unknown[] = [];
    await runtime.releaseRunLeases(oldRunId, "released", (_id, error) => { releaseErrors.push(error); });
    expect(releaseErrors).toEqual([]);
    const released = await readLease(oldLeaseId);
    expect(released).toMatchObject({ status: "released", cleanupStatus: "success",
      metadata: { remoteExecutionTermination: { leaseId: oldLeaseId, providerLeaseId: "old-task", state: "stopped" } } });
    expect(hasRemoteTerminationReceipt(released)).toBe(true);
    expect(await remoteExecutionHasReleased(db, companyId, oldRunId)).toBe(true);
  });

  it("stops counting a settled task's stop receipt once its lease release starts", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("release-owns-receipt");
    const oldRunId = randomUUID(), nextRunId = randomUUID(), oldLeaseId = randomUUID(), nextLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: oldRunId, companyId, agentId, invocationSource: "manual", status: "succeeded" },
      { id: nextRunId, companyId, agentId, invocationSource: "manual", status: "running" },
    ]);
    const prior = { id: oldLeaseId, companyId, environmentId, heartbeatRunId: oldRunId, provider: "plugin:fixture:tasks", providerLeaseId: "old-task" };
    // The predecessor's task settled in its run: stopped, session retained, stop receipt recorded.
    const settledMetadata = { ...pin, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
      runnerTaskIdentity: { runnerId: "runner", leaseId: oldLeaseId, runId: oldRunId, sessionId: "session", turnId: "turn", itemId: "item" },
      remoteExecutionTermination: remoteTerminationReceipt(prior, { providerLeaseId: "old-task", state: "stopped" }) };
    await db.insert(environmentLeases).values([
      { ...prior, status: "active", leasePolicy: "ephemeral", metadata: settledMetadata },
      { id: nextLeaseId, companyId, environmentId, heartbeatRunId: nextRunId, provider: prior.provider, providerLeaseId: "new-task",
        status: "active", leasePolicy: "ephemeral", metadata: pin },
    ]);
    let releaseEntered!: () => void, finishRelease!: () => void;
    const entered = new Promise<void>(resolve => { releaseEntered = resolve; });
    const held = new Promise<void>(resolve => { finishRelease = resolve; });
    const call = vi.fn(async (_id: string, method: string) => {
      if (method !== "environmentReleaseLease") throw new Error(`unexpected ${method}`);
      releaseEntered();
      await held;
    });
    const workers = { isRunning: () => true, getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease"] }), call } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const priorIdentity = { runnerInstanceId: "runner", normalizedSessionId: "session", environmentLeaseId: oldLeaseId, runId: oldRunId };
    const authorize = (inspectCheckpoint?: boolean) => resolvePluginTaskResume(db, { companyId, leaseId: nextLeaseId, priorIdentity, inspectCheckpoint });
    await expect(authorize()).resolves.toBe("old-task");

    // Each marker that release, destroy, or startup and creation cleanup write first takes the receipt over.
    for (const marker of [{ pluginLeaseCleanupMethod: "release" }, { pluginLeaseCleanupMethod: "destroy" }, { runnerTaskRetiring: true }]) {
      await db.update(environmentLeases).set({ metadata: { ...settledMetadata, ...marker } }).where(eq(environmentLeases.id, oldLeaseId));
      expect(await remoteExecutionHasStopped(db, companyId, oldRunId)).toBe(false);
      await expect(authorize()).rejects.toThrow(refused("predecessor_not_stopped"));
    }
    await db.update(environmentLeases).set({ metadata: settledMetadata }).where(eq(environmentLeases.id, oldLeaseId));

    // Hold the real release inside the provider call: the lease is still active with its settlement receipt.
    const releaseErrors: unknown[] = [];
    const releasing = runtime.releaseRunLeases(oldRunId, "released", (_id, error) => { releaseErrors.push(error); });
    await entered;
    const inFlight = (await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId)))[0]!;
    expect(inFlight).toMatchObject({ status: "active", releasedAt: null,
      metadata: { pluginLeaseCleanupMethod: "release", runnerTaskRetiring: true } });
    expect(hasBoundRemoteStopReceipt(inFlight)).toBe(true);
    expect(await remoteExecutionHasStopped(db, companyId, oldRunId)).toBe(false);
    await expect(authorize(true)).rejects.toThrow(refused("predecessor_not_stopped"));
    await expect(authorize()).rejects.toThrow(refused("predecessor_not_stopped"));

    // Release settles with its own receipt, which authorizes the follow-up.
    finishRelease();
    await releasing;
    expect(releaseErrors).toEqual([]);
    const released = (await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId)))[0]!;
    expect(released).toMatchObject({ status: "released", cleanupStatus: "success" });
    expect(hasRemoteTerminationReceipt(released)).toBe(true);
    expect(await remoteExecutionHasStopped(db, companyId, oldRunId)).toBe(true);
    await expect(authorize(true)).resolves.toBe("old-task");
    await expect(authorize()).resolves.toBe("old-task");
  });

  it("still records stop receipts for every warm owner and retires retained owners", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("warm-stop");
    const priorRunId = randomUUID(), currentRunId = randomUUID(), priorLeaseId = randomUUID(), currentLeaseId = randomUUID();
    await db.insert(heartbeatRuns).values([
      { id: priorRunId, companyId, agentId, invocationSource: "manual", status: "succeeded" },
      { id: currentRunId, companyId, agentId, invocationSource: "manual", status: "running" },
    ]);
    const shared = { companyId, environmentId, provider: "plugin:fixture:tasks", providerLeaseId: "warm-task", leasePolicy: "reuse_by_environment" as const };
    await db.insert(environmentLeases).values([
      { ...shared, id: priorLeaseId, heartbeatRunId: priorRunId, status: "retained", metadata: pin },
      { ...shared, id: currentLeaseId, heartbeatRunId: currentRunId, status: "active", metadata: { ...pin, runnerTaskDispatched: true } },
    ]);
    const call = vi.fn(async (_id: string, _method: string, params: any) => params.operation.kind === "status"
      ? { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true, sessionStateAvailable: false }
      : { kind: "accepted", taskId: params.taskId });
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: { getWorker: () => ({ supportedMethods: ["environmentTask"] }), call } as unknown as PluginWorkerManager });
    await runtime.task({ companyId, leaseId: currentLeaseId, operation: { kind: "status" } });
    await runtime.task({ companyId, leaseId: currentLeaseId, operation: { kind: "complete" } });
    const leases = await db.select().from(environmentLeases).where(eq(environmentLeases.providerLeaseId, "warm-task"));
    const priorLease = leases.find(lease => lease.id === priorLeaseId)!, currentLease = leases.find(lease => lease.id === currentLeaseId)!;
    expect(priorLease).toMatchObject({ status: "released", cleanupStatus: "success",
      metadata: { remoteExecutionTermination: { leaseId: priorLeaseId, runId: priorRunId, state: "stopped" } } });
    expect(currentLease).toMatchObject({ status: "active",
      metadata: { remoteExecutionTermination: { leaseId: currentLeaseId, runId: currentRunId, state: "stopped" } } });
    expect(hasRemoteTerminationReceipt(priorLease)).toBe(true);
    expect(await remoteExecutionHasStopped(db, companyId, priorRunId)).toBe(true);
    expect(await remoteExecutionHasStopped(db, companyId, currentRunId)).toBe(true);
    expect(await remoteExecutionHasReleased(db, companyId, currentRunId)).toBe(false);
  });

  it("clears runnerTaskResumeFrom on admission_rejected so a later retry still resolves the original predecessor lease", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("admission-rejected-resume-from");
    const runId = randomUUID(), lease1Id = randomUUID(), lease2Id = randomUUID(), lease3Id = randomUUID();
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    const priorIdentity = { runnerInstanceId: "runner", normalizedSessionId: "session", environmentLeaseId: lease1Id, runId };
    const runner = { runnerId: "runner", leaseId: lease1Id, runId, sessionId: "session", turnId: "turn-1", itemId: "item-1", harness: "codex" as const, protocolMin: 1, protocolMax: 1 };
    const lease1 = { id: lease1Id, companyId, environmentId, heartbeatRunId: runId, provider: "plugin:fixture:tasks", providerLeaseId: "task-1" };
    await db.insert(environmentLeases).values([
      {
        ...lease1,
        status: "released",
        cleanupStatus: "success",
        releasedAt: new Date(),
        metadata: {
          ...pin,
          runnerTaskDispatched: true,
          runnerTaskExecutionStopped: true,
          runnerTaskSessionRetained: true,
          runnerTaskIdentity: runner,
          remoteExecutionTermination: remoteTerminationReceipt(lease1, { providerLeaseId: "task-1", state: "stopped" }),
        },
      },
      {
        id: lease2Id, companyId, environmentId, heartbeatRunId: runId, provider: lease1.provider, providerLeaseId: "task-2",
        status: "active", metadata: pin,
      },
    ]);

    const call = vi.fn(async (_id: string, _method: string, params: any) => params.operation.kind === "submit"
      ? { kind: "admission_rejected", taskId: params.taskId, reason: "session_state_unavailable" }
      : { kind: "accepted", taskId: params.taskId });
    const runtime = environmentRuntimeService(db, {
      pluginWorkerManager: { getWorker: () => ({ supportedMethods: ["environmentTask"] }), call } as unknown as PluginWorkerManager,
    });

    await expect(runtime.task({
      companyId,
      leaseId: lease2Id,
      operation: {
        kind: "submit",
        preparedLaunchId: "fixture",
        projectIds: [],
        bootstrapTicket: "fixture",
        runner,
        resumeFrom: "task-1",
      },
    })).resolves.toMatchObject({ kind: "admission_rejected", reason: "session_state_unavailable" });

    const [rejectedLease2] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease2Id));
    expect(rejectedLease2?.metadata?.runnerTaskIdentity).toBeUndefined();
    expect(rejectedLease2?.metadata?.runnerTaskResumeFrom).toBeUndefined();
    expect(rejectedLease2?.metadata?.runnerTaskAdmissionRejection).toEqual({
      taskId: "task-2",
      reason: "session_state_unavailable",
      resumeFrom: "task-1",
    });

    // Mark lease2 released with a stop receipt so lease3 can retry resuming from lease1.
    await db.update(environmentLeases).set({
      status: "released",
      cleanupStatus: "success",
      releasedAt: new Date(),
      metadata: {
        ...rejectedLease2!.metadata,
        remoteExecutionTermination: remoteTerminationReceipt(rejectedLease2!, { providerLeaseId: "task-2", state: "stopped" }),
      },
    }).where(eq(environmentLeases.id, lease2Id));

    await db.insert(environmentLeases).values({
      id: lease3Id, companyId, environmentId, heartbeatRunId: runId, provider: lease1.provider, providerLeaseId: "task-3",
      status: "active", metadata: pin,
    });

    await expect(resolvePluginTaskResume(db, { companyId, leaseId: lease3Id, priorIdentity })).resolves.toBe("task-1");
  });

  it("verifies reattached warm plugin task ownership across reusable lease replacements and rejects broken chains", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("reattach-reusable-chain");
    const issueId = randomUUID();
    const run1Id = randomUUID(), run2Id = randomUUID(), run3Id = randomUUID();
    const sessionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Warm reusable reattach", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run3Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
    ]);
    const envSvc = environmentService(db);
    const provider = "plugin:fixture:tasks";
    const taskId = "warm-task-1";
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: taskId,
      metadata: {
        ...pin, agentId, runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: "pending", runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
      },
    });
    const originIdentity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: { ...lease1.metadata, runnerTaskIdentity: originIdentity, runnerTaskAccountIdentity: "acct-1" },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: taskId,
      metadata: {
        ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id,
        runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run2Id, sessionId, turnId: "turn-2", itemId: "item-2" },
      },
    });
    const run2Identity = {
      runnerInstanceId: "runner-1", environmentLeaseId: lease1.id, runId: run2Id,
      normalizedSessionId: sessionId, turnId: "turn-2", itemId: "item-2",
    };
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId, runId: run2Id, identity: run2Identity,
    })).resolves.toBeUndefined();

    // Negative cases on lease2: foreign origin, missing/mismatched runnerTaskIdentity, retiring/stopped/broken chain.
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId, runId: run2Id, identity: { ...run2Identity, environmentLeaseId: randomUUID() },
    })).rejects.toThrow("native_portable_task_ownership_unverified");
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId, runId: run2Id, identity: { ...run2Identity, turnId: "wrong-turn" },
    })).rejects.toThrow("native_portable_task_ownership_unverified");
    await db.update(environmentLeases).set({
      metadata: { ...lease2.metadata, runnerTaskRetiring: true },
    }).where(eq(environmentLeases.id, lease2.id));
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId, runId: run2Id, identity: run2Identity,
    })).rejects.toThrow("native_portable_task_ownership_unverified");

    // Multi-hop reusable replacement: lease1 -> lease2 -> lease3 still verifies origin lease1.
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: lease2.metadata,
    }).where(eq(environmentLeases.id, lease2.id));
    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: taskId,
      metadata: {
        ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id,
        runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run3Id, sessionId, turnId: "turn-3", itemId: "item-3" },
      },
    });
    const run3Identity = {
      runnerInstanceId: "runner-1", environmentLeaseId: lease1.id, runId: run3Id,
      normalizedSessionId: sessionId, turnId: "turn-3", itemId: "item-3",
    };
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease3.id, taskId, runId: run3Id, identity: run3Identity,
    })).resolves.toBeUndefined();

    // Tampering with the predecessor handoff receipt must reject reattachment.
    const [lease1Row] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease1.id));
    const originalSuccessor = lease1Row!.metadata!.reusableLeaseSuccessor;
    await db.update(environmentLeases).set({
      metadata: { ...lease1Row!.metadata, reusableLeaseSuccessor: { ...(originalSuccessor as Record<string, unknown>), successorRunId: randomUUID() } },
    }).where(eq(environmentLeases.id, lease1.id));
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease3.id, taskId, runId: run3Id, identity: run3Identity,
    })).rejects.toThrow("native_portable_task_ownership_unverified");
  });

  it("verifies reattached plugin task ownership across a portable handoff followed by reusable lease replacement", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("reattach-portable-then-reusable");
    const issueId = randomUUID();
    const run0Id = randomUUID(), run1Id = randomUUID(), run2Id = randomUUID();
    const sessionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Portable then reusable", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: run0Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
      { id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
    ]);
    const [contract] = await db.insert(completionContracts).values({
      companyId, issueId, revision: 1, schemaVersion: "paperclip.completion-contract/v1", policyVersion: "v1",
      risk: "low", completionAuthority: "agent", incompleteCriteriaPolicy: "block", contractJson: {},
      canonicalSha256: "a".repeat(64), createdByActorType: "system", createdByActorId: "test",
    }).returning();
    await db.update(heartbeatRuns).set({ completionContractId: contract!.id }).where(eq(heartbeatRuns.id, run0Id));
    const [run0Result] = await db.insert(nativeRunResults).values({
      companyId, issueId, runId: run0Id, completionContractId: contract!.id, serverFingerprint: `fp-${run0Id}`,
      schemaStatus: "accepted", resultJson: { terminalState: "succeeded" }, canonicalSha256: "b".repeat(64),
    }).returning();
    await db.insert(nativeRunFinalizations).values([
      { runId: run0Id, companyId, issueId, phase: "committed", resultId: run0Result!.id },
      { runId: run1Id, companyId, issueId, phase: "observed" },
      { runId: run2Id, companyId, issueId, phase: "observed" },
    ]);
    const envSvc = environmentService(db);
    const provider = "plugin:fixture:tasks";
    const lease0 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run0Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-0",
      metadata: { ...pin, agentId, providerMetadata: { ownershipGeneration: "gen-0" }, runnerTaskAccountIdentity: "acct-1" },
    });
    const lease0Identity = { runnerId: "runner-1", leaseId: lease0.id, runId: run0Id, sessionId, turnId: "turn-0", itemId: "item-0" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: { ...lease0.metadata, runnerTaskIdentity: lease0Identity },
    }).where(eq(environmentLeases.id, lease0.id));

    await db.update(issues).set({ executionRunId: run1Id }).where(eq(issues.id, issueId));
    const lease1Raw = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, providerMetadata: { ownershipGeneration: "gen-1" }, portableTaskPreviousLeaseId: lease0.id },
    });
    await reconcilePluginTaskAdmission(db, lease1Raw as never, async operation => ({
      kind: "ownership", operationId: operation.operationId, taskId: "task-1",
      targetGeneration: operation.targetGeneration, status: "ready",
    }));
    const [lease1Updated] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease1Raw.id));
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1Updated!.metadata, runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease0.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
      },
    }).where(eq(environmentLeases.id, lease1Raw.id));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run1Id));

    await db.update(issues).set({ executionRunId: run2Id }).where(eq(issues.id, issueId));
    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1Raw.id, provider, providerLeaseId: "task-1",
      metadata: {
        ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1Raw.id,
        runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease0.id, runId: run2Id, sessionId, turnId: "turn-2", itemId: "item-2" },
      },
    });
    const run2Identity = {
      runnerInstanceId: "runner-1", environmentLeaseId: lease0.id, runId: run2Id,
      normalizedSessionId: sessionId, turnId: "turn-2", itemId: "item-2",
    };
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId: "task-1", runId: run2Id, identity: run2Identity,
    })).resolves.toBeUndefined();
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease2.id, taskId: "task-1", runId: run2Id, identity: { ...run2Identity, runnerInstanceId: "foreign-runner" },
    })).rejects.toThrow("native_portable_task_ownership_unverified");
  });

  it("resets reusable lease lineage on in-place task replacement so later reuses verify on restart", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("reattach-after-inplace-replacement");
    const issueId = randomUUID();
    const run1Id = randomUUID(), run2Id = randomUUID(), run3Id = randomUUID();
    const sessionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Replaced then reused", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
      { id: run3Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
    ]);
    const envSvc = environmentService(db);
    const provider = "plugin:fixture:tasks";
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-a",
      metadata: {
        ...pin, agentId,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: "pending", runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
      },
    });
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-a",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id },
    });
    const workers = {
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call: async (_plugin: string, method: string, params: any) => {
        if (method === "environmentAcquireLease") {
          return { providerLeaseId: "task-b", metadata: { creationOperationId: params.creationOperationId } };
        }
        if (params.operation.kind === "status") return { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true };
        if (params.operation.kind === "describe") return {
          kind: "description", taskId: params.taskId,
          runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` }, executionContextVersion: 1,
        };
        return { kind: "accepted", taskId: params.taskId };
      },
    } as unknown as PluginWorkerManager;
    await expect(environmentRuntimeService(db, { pluginWorkerManager: workers }).task({
      companyId, leaseId: lease2.id, operation: { kind: "describe" },
    })).resolves.toMatchObject({ kind: "description", taskId: "task-b" });

    const [lease2AfterReplace] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease2.id));
    expect(lease2AfterReplace?.providerLeaseId).toBe("task-b");
    expect(lease2AfterReplace?.metadata?.reusableLeasePredecessor).toBeUndefined();
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease2AfterReplace!.metadata,
        runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease2.id, runId: run2Id, sessionId, turnId: "turn-2", itemId: "item-2" },
      },
    }).where(eq(environmentLeases.id, lease2.id));
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(eq(heartbeatRuns.id, run2Id));

    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: "task-b",
      metadata: {
        ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id,
        runnerTaskDispatched: true, runnerTaskExecutionStopped: false,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease2.id, runId: run3Id, sessionId, turnId: "turn-3", itemId: "item-3" },
      },
    });
    await expect(assertAttachedPortableTask(db, {
      companyId, leaseId: lease3.id, taskId: "task-b", runId: run3Id,
      identity: {
        runnerInstanceId: "runner-1", environmentLeaseId: lease2.id, runId: run3Id,
        normalizedSessionId: sessionId, turnId: "turn-3", itemId: "item-3",
      },
    })).resolves.toBeUndefined();
  });

  it("resumes across a reusable lease replacement whose successor failed before prepare", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("reused-failed-successor");
    const issueId = randomUUID();
    const run1Id = randomUUID(), run2Id = randomUUID(), run3Id = randomUUID();
    const sessionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Reused successor failed", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "failed" },
      { id: run3Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
    ]);
    const envSvc = environmentService(db);
    const provider = "plugin:fixture:tasks";
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId },
    });
    const run1Identity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata,
        runnerTaskDispatched: false,
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: true,
        runnerTaskIdentity: run1Identity,
        remoteExecutionTermination: remoteTerminationReceipt(
          { id: lease1.id, companyId, heartbeatRunId: run1Id, provider, providerLeaseId: "task-1" },
          { providerLeaseId: "task-1", state: "stopped" },
        ),
      },
    }).where(eq(environmentLeases.id, lease1.id));

    // run2 reused task-1 (copying run1Identity from lease1), then failed during recovery,
    // recorded stop/retention metadata on lease2 without ever preparing or launching run2,
    // and released/destroyed the replaced sandbox.
    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id },
    });
    await db.update(environmentLeases).set({
      status: "released",
      releasedAt: new Date(),
      cleanupStatus: "success",
      metadata: {
        ...lease2.metadata,
        runnerTaskIdentity: run1Identity,
        runnerTaskDispatched: true,
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: true,
        remoteExecutionTermination: remoteTerminationReceipt(
          { id: lease2.id, companyId, heartbeatRunId: run2Id, provider, providerLeaseId: "task-1" },
          { providerLeaseId: "task-1", state: "destroyed" },
        ),
      },
    }).where(eq(environmentLeases.id, lease2.id));

    // run3 falls back to a fresh task-2 and prepares/submits with resumeFrom: "task-1".
    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-2", metadata: { ...pin, agentId },
    });
    const call = vi.fn(async (_id: string, method: string, params: any) => method !== "environmentTask" ? undefined
      : params.operation.kind === "read_state"
        ? { kind: "state", taskId: params.taskId, state: { schema: "paperclip.runner.durable.state.v1", lifecycle: "suspended", ...params.operation.identity } }
        : params.operation.kind === "check_project_auth"
          ? { kind: "project_auth", taskId: params.taskId, configurationId: params.operation.configurationId, provider: params.operation.provider, allowed: true }
        : params.operation.kind === "prepare"
          ? {
              kind: "prepared", taskId: params.taskId,
              launch: {
                configurationId: "launch-3",
                requirementsDigest: runnerLaunchRequirementsDigest(params.operation.requirements as RunnerProviderLaunchRequirements),
                provider: createRunnerProviderLaunch(params.operation.requirements as RunnerProviderLaunchRequirements, {
                  options: {}, root: "/runner", cwd: "/workspace", codexHome: "/account",
                  codexCommand: "/bin/codex", providerNodeCommand: "/bin/node", opencodeProxyPath: "", acpxSidecarPath: "/bin/acpx-sidecar",
                }),
              },
            }
          : { kind: "accepted", taskId: params.taskId });
    const workers = { isRunning: () => true, getWorker: () => ({ supportedMethods: ["environmentTask"] }), call } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const runner = {
      runnerId: "runner-1", leaseId: lease1.id, sessionId, runId: run3Id,
      turnId: "turn-3", itemId: "item-3", harness: "codex", protocolMin: 1, protocolMax: 3,
    };
    const requirements = {
      schema: "paperclip.runner.launch-requirements.v1",
      identity: { runnerInstanceId: "runner-1", environmentLeaseId: lease1.id, runId: run3Id, normalizedSessionId: sessionId, turnId: "turn-3", itemId: "item-3" },
      provider: "codex", model: "fixture", instructions: "Core policy", runtimeContext: null, settings: {},
      approvalPolicy: "never", readOnly: false, preparedConversation: false, includeCollaborationModeInstructions: false,
    } as const satisfies RunnerProviderLaunchRequirements;

    await expect(runtime.task({
      companyId, leaseId: lease3.id,
      operation: { kind: "read_state", identity: { runnerInstanceId: "runner-1", environmentLeaseId: lease1.id, runId: run1Id, normalizedSessionId: sessionId, turnId: "turn-1", itemId: "item-1" }, resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "state" });
    await expect(runtime.task({
      companyId, leaseId: lease3.id,
      operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "prepared", taskId: "task-2", launch: { configurationId: "launch-3" } });
    await expect(runtime.task({
      companyId, leaseId: lease3.id,
      operation: { kind: "check_project_auth", configurationId: "launch-3", provider: "openai", projectIds: [] },
    })).resolves.toMatchObject({ kind: "project_auth", allowed: true });
    await expect(runtime.task({
      companyId, leaseId: lease3.id,
      operation: { kind: "submit", preparedLaunchId: "launch-3", projectIds: [], bootstrapTicket: "ticket-3", runner, resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "accepted", taskId: "task-2" });
  });

  it("resumes the latest retained run across a chained reusable lease replacement and rejects unlinked duplicates", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("reused-chain-and-ambiguous");
    const issueId = randomUUID();
    const run1Id = randomUUID(), run2Id = randomUUID(), run3Id = randomUUID(), run4Id = randomUUID(), rogueRunId = randomUUID();
    const sessionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Chained reusable resume", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "failed" },
      { id: run3Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run4Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
      { id: rogueRunId, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
    ]);
    const envSvc = environmentService(db);
    const provider = "plugin:fixture:tasks";

    // lease1 (run1 succeeded) -> lease2 (run2 failed before launch) -> lease3 (run3 succeeded) all on task-1.
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-1", metadata: { ...pin, agentId },
    });
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
        remoteExecutionTermination: remoteTerminationReceipt(
          { id: lease1.id, companyId, heartbeatRunId: run1Id, provider, providerLeaseId: "task-1" },
          { providerLeaseId: "task-1", state: "stopped" },
        ),
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id },
    });
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease2.metadata,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" },
        runnerTaskExecutionStopped: true,
        runnerTaskSessionRetained: true,
      },
    }).where(eq(environmentLeases.id, lease2.id));

    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: "task-1",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id },
    });
    await db.update(environmentLeases).set({
      status: "released",
      releasedAt: new Date(),
      cleanupStatus: "success",
      metadata: {
        ...lease3.metadata, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: run3Id, sessionId, turnId: "turn-3", itemId: "item-3" },
        remoteExecutionTermination: remoteTerminationReceipt(
          { id: lease3.id, companyId, heartbeatRunId: run3Id, provider, providerLeaseId: "task-1" },
          { providerLeaseId: "task-1", state: "destroyed" },
        ),
      },
    }).where(eq(environmentLeases.id, lease3.id));

    const lease4 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run4Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-2", metadata: { ...pin, agentId },
    });
    const call = vi.fn(async (_id: string, method: string, params: any) => method !== "environmentTask" ? undefined
      : params.operation.kind === "check_project_auth"
        ? { kind: "project_auth", taskId: params.taskId, configurationId: params.operation.configurationId, provider: params.operation.provider, allowed: true }
      : params.operation.kind === "prepare"
        ? {
            kind: "prepared", taskId: params.taskId,
            launch: {
              configurationId: "launch-4",
              requirementsDigest: runnerLaunchRequirementsDigest(params.operation.requirements as RunnerProviderLaunchRequirements),
              provider: createRunnerProviderLaunch(params.operation.requirements as RunnerProviderLaunchRequirements, {
                options: {}, root: "/runner", cwd: "/workspace", codexHome: "/account",
                codexCommand: "/bin/codex", providerNodeCommand: "/bin/node", opencodeProxyPath: "", acpxSidecarPath: "/bin/acpx-sidecar",
              }),
            },
          }
        : { kind: "accepted", taskId: params.taskId });
    const workers = { isRunning: () => true, getWorker: () => ({ supportedMethods: ["environmentTask"] }), call } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const runner = {
      runnerId: "runner-1", leaseId: lease1.id, sessionId, runId: run4Id,
      turnId: "turn-4", itemId: "item-4", harness: "codex", protocolMin: 1, protocolMax: 3,
    };
    const requirements = {
      schema: "paperclip.runner.launch-requirements.v1",
      identity: { runnerInstanceId: "runner-1", environmentLeaseId: lease1.id, runId: run4Id, normalizedSessionId: sessionId, turnId: "turn-4", itemId: "item-4" },
      provider: "codex", model: "fixture", instructions: "Core policy", runtimeContext: null, settings: {},
      approvalPolicy: "never", readOnly: false, preparedConversation: false, includeCollaborationModeInstructions: false,
    } as const satisfies RunnerProviderLaunchRequirements;

    await expect(runtime.task({
      companyId, leaseId: lease4.id,
      operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "prepared", taskId: "task-2", launch: { configurationId: "launch-4" } });
    await expect(runtime.task({
      companyId, leaseId: lease4.id,
      operation: { kind: "check_project_auth", configurationId: "launch-4", provider: "openai", projectIds: [] },
    })).resolves.toMatchObject({ kind: "project_auth", allowed: true });
    await expect(runtime.task({
      companyId, leaseId: lease4.id,
      operation: { kind: "submit", preparedLaunchId: "launch-4", projectIds: [], bootstrapTicket: "ticket-4", runner, resumeFrom: "task-1" },
    })).resolves.toMatchObject({ kind: "accepted", taskId: "task-2" });

    // An unlinked second retained lease on task-1 stays ambiguous and must still fail closed.
    const rogueLeaseId = randomUUID();
    await db.insert(environmentLeases).values({
      id: rogueLeaseId, companyId, environmentId, heartbeatRunId: rogueRunId, provider, providerLeaseId: "task-1",
      status: "retained", leasePolicy: "reuse_by_environment",
      metadata: {
        ...pin, agentId, runnerTaskDispatched: false, runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true,
        runnerTaskIdentity: { runnerId: "runner-1", leaseId: lease1.id, runId: rogueRunId, sessionId, turnId: "turn-x", itemId: "item-x" },
        remoteExecutionTermination: remoteTerminationReceipt(
          { id: rogueLeaseId, companyId, heartbeatRunId: rogueRunId, provider, providerLeaseId: "task-1" },
          { providerLeaseId: "task-1", state: "stopped" },
        ),
      },
    });
    await expect(runtime.task({
      companyId, leaseId: lease4.id,
      operation: { kind: "prepare", requirements, projectIds: [], resumeFrom: "task-1" },
    })).rejects.toThrow("Plugin Runner resume identity mismatch");
  });

  it("propagates in-place describe stop proof to the original checkpoint owner when an intermediate reusable lease failed before prepare", async () => {
    const { companyId, agentId, environmentId, pin } = await seedTaskPlugin("describe-stop-proof-owner");
    const issueId = randomUUID();
    const run1Id = randomUUID(), run2Id = randomUUID(), run3Id = randomUUID();
    const sessionId = randomUUID();
    await db.insert(issues).values({ id: issueId, companyId, title: "Describe stop proof", status: "in_progress", assigneeAgentId: agentId });
    await db.insert(heartbeatRuns).values([
      { id: run1Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "succeeded" },
      { id: run2Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "failed" },
      { id: run3Id, companyId, agentId, issueId, nativeIssueId: issueId, nativeSessionId: sessionId, scopeKind: "issue", invocationSource: "manual", status: "running" },
    ]);
    const envSvc = environmentService(db);
    const provider = "plugin:fixture:tasks";
    const lease1 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run1Id, leasePolicy: "reuse_by_environment",
      provider, providerLeaseId: "task-a", metadata: { ...pin, agentId },
    });
    const run1Identity = { runnerId: "runner-1", leaseId: lease1.id, runId: run1Id, sessionId, turnId: "turn-1", itemId: "item-1" };
    await db.update(environmentLeases).set({
      status: "retained",
      metadata: {
        ...lease1.metadata, runnerTaskDispatched: true, runnerTaskExecutionStopped: false, runnerTaskSessionRetained: false,
        runnerTaskIdentity: run1Identity,
      },
    }).where(eq(environmentLeases.id, lease1.id));

    const lease2 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run2Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease1.id, provider, providerLeaseId: "task-a",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease1.id, runnerTaskIdentity: run1Identity },
    });
    await db.update(environmentLeases).set({ status: "retained" }).where(eq(environmentLeases.id, lease2.id));

    const lease3 = await envSvc.acquireLease({
      companyId, environmentId, issueId, heartbeatRunId: run3Id, leasePolicy: "reuse_by_environment",
      replacesReusableLeaseId: lease2.id, provider, providerLeaseId: "task-a",
      metadata: { ...pin, agentId, runnerTaskReused: true, runnerTaskPreviousLeaseId: lease2.id, runnerTaskIdentity: run1Identity },
    });
    const workers = {
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentAcquireLease"] }),
      call: async (_plugin: string, method: string, params: any) => {
        if (method === "environmentAcquireLease") {
          return { providerLeaseId: "task-b", metadata: { creationOperationId: params.creationOperationId } };
        }
        if (params.operation.kind === "status") {
          return { kind: "status", taskId: params.taskId, phase: "completed", executionStopped: true, sessionStateAvailable: true };
        }
        if (params.operation.kind === "describe") {
          return {
            kind: "description", taskId: params.taskId,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` }, executionContextVersion: 1,
          };
        }
        return { kind: "accepted", taskId: params.taskId };
      },
    } as unknown as PluginWorkerManager;
    await expect(environmentRuntimeService(db, { pluginWorkerManager: workers }).task({
      companyId, leaseId: lease3.id, operation: { kind: "describe" },
    })).resolves.toMatchObject({ kind: "description", taskId: "task-b" });

    const [lease1After] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, lease1.id));
    expect(lease1After?.metadata).toMatchObject({ runnerTaskExecutionStopped: true, runnerTaskSessionRetained: true });
  });

});
