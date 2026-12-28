import { spawnSync } from "node:child_process";
import * as pluginProbe from "../services/native-runtime/plugin-runner-probe.js";
import { currentControllerProcessStamp } from "../services/controller-process-identity.js";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, environmentLeases, environments, heartbeatRuns, plugins, projects, sandboxCreationOperations } from "@paperclipai/db";
import * as environmentsModule from "../services/environments.js";
import { createOwnedSandbox } from "../services/sandbox-creation-operations.js";
import { definePlugin } from "../../../packages/plugins/sdk/src/define-plugin.js";
import { startWorkerRpcHost } from "../../../packages/plugins/sdk/src/worker-rpc-host.js";
import { createRequest, parseMessage, serializeMessage, isJsonRpcResponse, isJsonRpcSuccessResponse, JsonRpcCallError } from "../../../packages/plugins/sdk/src/protocol.js";
import { environmentTaskOperationSchema, environmentTaskResultSchema, readEnvironmentTaskErrorDiagnostic, type PluginEnvironmentTaskOperation } from "@paperclipai/plugin-sdk";
import type { PaperclipPluginManifestV1 } from "@paperclipai/shared";
import { agentEnvironmentTestService } from "../services/agent-environment-test.js";
import { heartbeatService } from "../services/heartbeat.js";
import { remoteExecutionHasStopped, remoteTerminationReceipt } from "../services/remote-execution-termination.js";
import { resolvePluginTaskResume } from "../services/environment-task-runtime.js";
import { environmentRuntimeService } from "../services/environment-runtime.js";
import { environmentRunOrchestrator } from "../services/environment-run-orchestrator.js";
import { createRunnerProviderLaunch, runnerLaunchRequirementsDigest, type RunnerProviderLaunchRequirements } from "@paperclipai/paperclip-runner";
import { createPluginRunnerTaskOwner } from "../services/native-runtime/plugin-runner-task.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.js";
import { recoveryPostgresSupport as support, startRecoveryPostgres } from "./helpers/recovery-postgres.js";

const ingress = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("../realtime/runner-prp-outbound.js", () => ({ connectRunnerPrpIngress: ingress.connect }));
const databaseSuite = support.supported ? describe : describe.skip;

/** Real SDK serialization and dispatch with synthetic provider resources. */
function workerHarness(plugin: ReturnType<typeof definePlugin>, manifest: PaperclipPluginManifestV1) {
  const stdin = new PassThrough(), stdout = new PassThrough();
  const host = startWorkerRpcHost({ plugin, stdin, stdout });
  const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let nextId = 0, buffer = "";
  stdout.on("data", chunk => {
    buffer += String(chunk);
    let end: number;
    while ((end = buffer.indexOf("\n")) >= 0) {
      const message = parseMessage(buffer.slice(0, end));
      buffer = buffer.slice(end + 1);
      if (!isJsonRpcResponse(message)) continue;
      const waiter = pending.get(Number(message.id));
      pending.delete(Number(message.id));
      if (isJsonRpcSuccessResponse(message)) waiter?.resolve(message.result);
      else waiter?.reject(new JsonRpcCallError(message.error));
    }
  });
  const call = (method: string, params: unknown) => new Promise<any>((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    stdin.write(serializeMessage(createRequest(method as never, params as never, id)));
  });
  return { call, stop: () => host.stop(), initialize: () => call("initialize", {
    manifest, config: {}, instanceInfo: { instanceId: "fixture", hostVersion: "1.0.0" }, apiVersion: 1,
  }) };
}

databaseSuite("Core plugin Runner task lifecycle", () => {
  let db!: ReturnType<typeof createDb>;
  let stopDb: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    const started = await startRecoveryPostgres("plugin-runner-task");
    stopDb = started.cleanup; db = createDb(started.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  afterAll(async () => { await stopDb?.(); });

  it.each(["unresolved_operation", "source_state_unverified", "malformed_rpc", "extra_rpc_fields"] as const)("relays only the closed source refusal through Core (%s)", async mode => {
    const reason = mode === "source_state_unverified" ? mode : "unresolved_operation";
    const companyId = randomUUID(), agentId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID();
    const sourceRunId = randomUUID(), runId = randomUUID(), sourceLeaseId = randomUUID(), leaseId = randomUUID();
    const manifest: PaperclipPluginManifestV1 = { id: pluginId, apiVersion: 1, version: "1.0.0", displayName: "Task diagnostics",
      description: "Synthetic task provider", author: "Paperclip", categories: ["automation"],
      capabilities: ["environment.drivers.register"], entrypoints: { worker: "fixture" },
      environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true, configSchema: { type: "object" } }] };
    await db.insert(companies).values({ id: companyId, name: "Diagnostic fixture", issuePrefix: `D${companyId.slice(0, 7).replace(/-/g, "").toUpperCase()}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(environments).values({ id: environmentId, name: `Diagnostic ${environmentId}`, driver: "plugin", config: {} });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture", version: "1.0.0", status: "ready", manifestJson: manifest });
    await db.insert(heartbeatRuns).values([
      { id: sourceRunId, companyId, agentId, invocationSource: "manual", status: "succeeded", resultJson: { outcome: "preserved" } },
      { id: runId, companyId, agentId, invocationSource: "manual", status: "running" },
    ]);
    const pin = { driver: "plugin", pluginId, driverKey: "tasks", runnerTaskLease: true,
      runnerTaskProjectAuthValidation: { configurationId: "fixture", provider: "openai", projectIds: [] } };
    const source = { id: sourceLeaseId, companyId, environmentId, heartbeatRunId: sourceRunId, provider: "plugin:fixture:tasks", providerLeaseId: "source-task" };
    await db.insert(environmentLeases).values([
      { ...source, status: "released", leasePolicy: "ephemeral", cleanupStatus: "success", releasedAt: new Date(), metadata: { ...pin,
        runnerTaskSessionRetained: true, runnerTaskIdentity: { runnerId: "runner", leaseId: sourceLeaseId, runId: sourceRunId, sessionId: "session", turnId: "old-turn", itemId: "old-item" },
        remoteExecutionTermination: remoteTerminationReceipt(source, { providerLeaseId: "source-task", state: "stopped" }) } },
      { id: leaseId, companyId, environmentId, heartbeatRunId: runId, provider: source.provider, providerLeaseId: "current-task", status: "active", metadata: pin },
    ]);
    const dispatched: string[] = [];
    const rpc = workerHarness(definePlugin({ async setup() {}, async onEnvironmentTask(params) {
      dispatched.push(params.operation.kind);
      throw Object.assign(new Error("synthetic-private-provider-text"), { status: 409, code: "SESSION_STATE_UNAVAILABLE", reason,
        operationId: "forged-operation", callId: "forged-call", taskId: "foreign-task" });
    } }), manifest);
    const workers = { getWorker: () => ({ supportedMethods: ["environmentTask"] }),
      call: (_id: string, method: string, params: unknown) => {
        if (mode === "malformed_rpc" || mode === "extra_rpc_fields") throw new JsonRpcCallError({ code: -32000,
          message: "synthetic-private-provider-text", data: { schema: "paperclip/environment-task-error/v1", diagnostic: {
            httpStatus: 409, errorCode: "SESSION_STATE_UNAVAILABLE", reason: mode === "malformed_rpc" ? "provider text" : reason,
            operationId: "forged-operation", callId: "forged-call", taskId: "foreign-task",
          } } });
        return rpc.call(method, params);
      } } as unknown as PluginWorkerManager;
    try {
      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
      const error = await runtime.task({ companyId, leaseId, operation: { kind: "submit", resumeFrom: "source-task", preparedLaunchId: "fixture",
        projectIds: [], bootstrapTicket: "fixture-ticket", runner: { runnerId: "runner", leaseId: sourceLeaseId, runId, sessionId: "session",
          turnId: "turn", itemId: "item", harness: "codex", protocolMin: 1, protocolMax: 3 } } }).catch(error => error);
      expect(readEnvironmentTaskErrorDiagnostic(error)).toEqual(mode === "malformed_rpc" ? null : { httpStatus: 409, errorCode: "SESSION_STATE_UNAVAILABLE", reason });
      expect(error.message).toBe(mode === "malformed_rpc"
        ? "Plugin-provided Runner execution operation unavailable; reconcile the same task before retrying" : "Plugin Runner source state unavailable");
      expect(JSON.stringify(error)).not.toMatch(/synthetic-private|forged|foreign-task/);
      expect(dispatched).toEqual(mode === "malformed_rpc" || mode === "extra_rpc_fields" ? [] : ["submit"]);
      const [savedSource] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, sourceRunId));
      expect(savedSource).toMatchObject({ status: "succeeded", resultJson: { outcome: "preserved" } });
      const [current] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, leaseId));
      expect(current.metadata).toMatchObject({ runnerTaskDispatched: true, runnerTaskExecutionStopped: false });
      expect(JSON.stringify(current.metadata)).not.toMatch(/synthetic-private|forged|unresolved_operation|source_state_unverified/);
    } finally { rpc.stop(); }
  });

  it("does not allocate agent-dependent setup leases before the agent is prepared", async () => {
    const companyId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), agentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Setup lease fixture", issuePrefix: "SETUP" });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "@test/agent-owned-tasks", version: "1.0.0", status: "ready",
      manifestJson: { agentLifecycle: true, capabilities: ["agents.lifecycle.manage", "environment.drivers.register"],
        environmentDrivers: [{ driverKey: "tasks", supportsTasks: true, requiresAgent: true }] } as never });
    await db.insert(environments).values({ id: environmentId, name: "Agent computer", driver: "plugin", status: "active",
      config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    const call = vi.fn();
    const setup = agentEnvironmentTestService(db, { call } as never);
    const input = { companyId, environmentId, adapterType: "paperclip_runner" };
    expect((await setup.resolveAdapterTestExecutionContext(input)).fallbackChecks).toMatchObject([{ code: "environment_agent_required", level: "warn" }]);
    await db.insert(agents).values({ id: agentId, companyId, name: "Draft", lifecycleState: "preparing", lifecycleHolds: ["setup"], status: "paused" });
    expect((await setup.resolveAdapterTestExecutionContext({ ...input, agentId })).fallbackChecks).toMatchObject([{ code: "environment_agent_preparing", level: "warn" }]);
    await db.update(companies).set({ requireBoardApprovalForNewAgents: true }).where(eq(companies.id, companyId));
    await db.update(agents).set({ lifecycleState: "paused", pauseReason: "setup" }).where(eq(agents.id, agentId));
    expect((await setup.resolveAdapterTestExecutionContext({ ...input, agentId })).fallbackChecks).toMatchObject([{ code: "environment_agent_approval_required", level: "warn" }]);
    const foreign = randomUUID();
    await db.insert(companies).values({ id: foreign, name: "Other company", issuePrefix: "OTHER" });
    expect((await setup.resolveAdapterTestExecutionContext({ ...input, companyId: foreign, agentId })).fallbackChecks).toMatchObject([{ code: "environment_agent_preparing" }]);
    expect(call).not.toHaveBeenCalled();
    expect(await db.select().from(environmentLeases).where(eq(environmentLeases.environmentId, environmentId))).toEqual([]);
  });

  it("uses an acquired lease through SDK RPC, native dispatch, connection, stop proof and release", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID();
    const environmentId = randomUUID(), pluginId = randomUUID(), projectId = randomUUID();
    const manifest: PaperclipPluginManifestV1 = {
      id: "test.runner-tasks", apiVersion: 1, version: "1.0.0", displayName: "Runner tasks",
      description: "Synthetic task provider", author: "Paperclip", categories: ["automation"],
      capabilities: ["environment.drivers.register"], entrypoints: { worker: "dist/worker.js" },
      environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true, configSchema: { type: "object" } }],
    };
    await db.insert(companies).values({ id: companyId, name: "Fixture", status: "active" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", role: "engineer", status: "active",
      adapterType: "paperclip_runner", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(projects).values({ id: projectId, companyId, name: "Fixture", status: "active" });
    const [environment] = await db.insert(environments).values({ id: environmentId, name: "Fixture", driver: "plugin", status: "active",
      config: { pluginKey: manifest.id, driverKey: "tasks", driverConfig: {} } }).returning();
    await db.insert(plugins).values({ id: pluginId, pluginKey: manifest.id, packageName: "@test/runner-tasks",
      version: "1.0.0", apiVersion: 1, categories: ["automation"], manifestJson: manifest, status: "ready" });
    const calls: PluginEnvironmentTaskOperation[] = [];
    let executionStopped = false, stopRequested = false, acquisition = 0, releaseFailure = false;
    let projectAuthAllowed = true;
    const released = vi.fn(), complete = vi.fn();
    const plugin = definePlugin({
      async setup() {},
      async onEnvironmentAcquireLease() { return { providerLeaseId: `attempt:fixture.${++acquisition}`, metadata: {} }; },
      async onEnvironmentReleaseLease() { if (releaseFailure) throw new Error("synthetic release failure"); released(); },
      async onEnvironmentTask(params) {
        calls.push(params.operation);
        switch (params.operation.kind) {
          case "describe": return { kind: "description", launchPreparationVersion: 1, projectAuthCheckVersion: 1, taskId: params.taskId,
            runner: { version: "fixture", digest: `sha256:${"a".repeat(64)}` } };
          case "prepare": return { kind: "prepared", taskId: params.taskId, launch: {
            configurationId: `config-${params.taskId}`, requirementsDigest: runnerLaunchRequirementsDigest(params.operation.requirements as RunnerProviderLaunchRequirements),
            provider: createRunnerProviderLaunch(params.operation.requirements as RunnerProviderLaunchRequirements, {
              options: { codexArgs: [] }, root: "/runner", cwd: "/workspace", codexHome: "/account",
              codexCommand: "/bin/codex", providerNodeCommand: "/bin/node", opencodeProxyPath: "", acpxSidecarPath: "",
            }),
          } };
          case "check_project_auth": return { kind: "project_auth", taskId: params.taskId,
            configurationId: params.operation.configurationId, provider: params.operation.provider, allowed: projectAuthAllowed };
          case "read_state": return { kind: "state", taskId: params.taskId, state: {
            schema: "paperclip.runner.durable.state.v1", ...params.operation.identity, lifecycle: "suspended",
          } };
          case "submit": stopRequested = false; executionStopped = false; return { kind: "accepted", taskId: params.taskId };
          case "status": return { kind: "status", taskId: params.taskId, phase: stopRequested ? "cancelled" : "running", executionStopped, sessionStateAvailable: executionStopped };
          case "connection": return { kind: "connection", taskId: params.taskId, endpoint: {
            kind: "authenticated_websocket", websocketUrl: "wss://runner.example.test/connect", generation: "fixture",
            secretHeaders: [{ name: "Authorization", value: "Bearer synthetic-fixture" }],
          } };
          case "stop": stopRequested = true; return { kind: "accepted", taskId: params.taskId };
          case "complete": complete(); return { kind: "accepted", taskId: params.taskId };
          default: throw new Error(`Unexpected runner task operation: ${params.operation.kind}`);
        }
      },
    });
    const harness = workerHarness(plugin, manifest);
    const { supportedMethods } = await harness.initialize();
    const workers = { isRunning: () => true, getWorker: () => ({ supportedMethods }),
      call: (_id: string, method: string, params: unknown) => harness.call(method, params) } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const setup = agentEnvironmentTestService(db, workers);
    await setup.assertAdapterTestEnvironmentForCompany(companyId, environmentId, "paperclip_runner");
    const probe = await setup.resolveAdapterTestExecutionContext({ companyId, agentId, adapterType: "paperclip_runner", environmentId });
    expect(probe.fallbackChecks).toEqual([]);
    expect(probe.executionTarget).toMatchObject({ runnerTaskProbe: { runId: expect.any(String), sessionId: expect.any(String) } });
    if (probe.executionTarget?.kind !== "remote" || probe.executionTarget.transport !== "sandbox" || !probe.executionTarget.runnerTaskProbe) throw new Error("Probe task target unavailable");
    await expect(probe.executionTarget.runnerTask!({ kind: "describe" }))
      .resolves.toMatchObject({ kind: "description" });
    const [probeLease] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, probe.executionTarget.leaseId!));
    expect(probeLease.heartbeatRunId).toBeNull();
      const selected = { identity: "core-selected-revision", sessionIdentity: "core-selected-account", home: "/core-owned-home" };
      const verify = vi.spyOn(pluginProbe, "probePluginRunnerEnvironment").mockResolvedValue({ adapterType: "paperclip_runner", status: "pass", testedAt: new Date().toISOString(), checks: [] });
      try {
        await setup.testManagedEnvironment("paperclip_runner", { companyId, adapterType: "paperclip_runner", config: {}, executionTarget: probe.executionTarget },
          { provider: "openai" } as any, selected as any);
        expect(verify).toHaveBeenCalledWith(expect.anything(), { identity: selected.identity, accountIdentity: selected.sessionIdentity, home: "/core-owned-home/provider" });
        verify.mockClear();
        // A preconfigured Runner home does not use the selected connection, so the probe refuses it.
        const operationsBefore = calls.length;
        await expect(setup.testManagedEnvironment("paperclip_runner", { companyId, adapterType: "paperclip_runner", config: { homeMode: "preconfigured" }, executionTarget: probe.executionTarget },
          { provider: "openai" } as any, selected as any)).resolves.toMatchObject({ status: "fail",
          checks: [{ code: "ai_connection_required", message: expect.stringContaining("isolated Runner home") }] });
        expect(verify).not.toHaveBeenCalled();
        expect(calls).toHaveLength(operationsBefore);
      } finally { verify.mockRestore(); }
    await probe.executionTarget.runnerTask!({ kind: "check_project_auth", configurationId: "probe-config", provider: "openai", projectIds: [] });
    await probe.executionTarget.runnerTask!({ kind: "submit", preparedLaunchId: "probe-config", bootstrapTicket: "synthetic-probe-ticket", projectIds: [],
      runner: { protocolMin: 1, protocolMax: 3, harness: "codex", runnerId: "probe-runner", leaseId: probeLease.id,
        runId: probe.executionTarget.runnerTaskProbe.runId, sessionId: probe.executionTarget.runnerTaskProbe.sessionId, turnId: "probe-turn", itemId: "probe-item" },
      launch: { runnerVersion: "fixture", runnerDigest: `sha256:${"a".repeat(64)}`,
        maxOutboxBytes: 262144, p0ReserveBytes: 65536, maxRuntimeMs: 0,
        lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } },
    });
    const probeSubmit = calls.find((op): op is Extract<PluginEnvironmentTaskOperation, { kind: "submit" }> => op.kind === "submit")!;
    expect(probeSubmit.launch?.maxRuntimeMs).toBeGreaterThan(0);
    expect(probeSubmit.launch?.maxRuntimeMs).toBeLessThanOrEqual(120_000);
    executionStopped = true;
    await probe.release(); released.mockClear(); complete.mockClear(); calls.length = 0;
    const orchestrator = environmentRunOrchestrator(db, { environmentRuntime: runtime });
    const acquired = await orchestrator.acquireForRun({ companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(),
      agentId, issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null,
      executionWorkspaceSettings: null, adapterType: "paperclip_runner" });
    const realization = await orchestrator.realizeForRun({ companyId, environment: acquired.environment, lease: acquired.lease,
      adapterType: "paperclip_runner", issueId: null, heartbeatRunId: runId,
      executionWorkspace: { baseCwd: "/local/project", cwd: "/local/project", source: "project_primary", projectId,
        workspaceId: null, repoUrl: null, repoRef: null, strategy: "project_primary", branchName: null, worktreePath: null,
        warnings: [], created: false, branchCreatedByRuntime: false },
      effectiveExecutionWorkspaceMode: null, persistedExecutionWorkspace: null });
    const target = realization.executionTarget;
    expect(target).toMatchObject({ kind: "remote", transport: "sandbox", remoteCwd: ".", leaseId: acquired.lease.id });
    if (target?.kind !== "remote" || target.transport !== "sandbox" || !target.runnerTask) throw new Error("Missing plugin target");
    expect(target.runner).toBeUndefined();
    const description = environmentTaskResultSchema.parse(await target.runnerTask({ kind: "describe" }));
    expect(description).toMatchObject({ kind: "description", runner: { version: "fixture" } });
    const onDispatched = vi.fn(), checkpoint = vi.fn(async () => {}), close = vi.fn(async () => {});
    ingress.connect.mockReturnValue({ ready: Promise.resolve(), close });
    const owner = createPluginRunnerTaskOwner({ taskId: description.taskId, task: target.runnerTask, projectAuthCheckVersion: 1,
      credentialIdentity: "revision", accountIdentity: "account", credential: { type: "auth-file", provider: "codex", content: '{"OPENAI_API_KEY":"synthetic-account-key"}' }, projectIds: target.runnerTaskProjectIds ?? [], harness: "codex",
      onSessionRetained: checkpoint, onDispatched, pollMs: 1 });
    const identity = { runnerInstanceId: randomUUID(), environmentLeaseId: acquired.lease.id, runId,
      normalizedSessionId: randomUUID(), turnId: "turn", itemId: "item" };
    const requirements: RunnerProviderLaunchRequirements = { schema: "paperclip.runner.launch-requirements.v1", identity,
      provider: "codex", model: "fixture", instructions: "Core policy", runtimeContext: null, settings: {},
      approvalPolicy: "never", readOnly: false, preparedConversation: false, includeCollaborationModeInstructions: false };
    const prepared = await owner.driver.prepareLaunch!(requirements);
    expect(calls).toContainEqual(expect.objectContaining({kind:"prepare",accountIdentity:"account"}));
    // Re-preparation invalidates the old credential validation before the worker reply.
    await runtime.task({ companyId, leaseId: acquired.lease.id, operation: environmentTaskOperationSchema.parse({
      kind: "prepare", requirements, projectIds: [projectId],
    }) });
    await expect(runtime.task({ companyId, leaseId: acquired.lease.id, operation: {
      kind: "submit", projectIds: [projectId], preparedLaunchId: prepared.configurationId, bootstrapTicket: "synthetic-ticket",
      accountIdentity: "account", credential: { type: "auth-file", provider: "codex", content: '{"OPENAI_API_KEY":"never-transfer-stale-proof"}' },
      runner: { protocolMin: 1, protocolMax: 3, harness: "codex", runnerId: identity.runnerInstanceId,
        leaseId: identity.environmentLeaseId, runId: identity.runId, sessionId: identity.normalizedSessionId,
        turnId: identity.turnId, itemId: identity.itemId },
    } })).rejects.toThrow("validation unavailable");
    expect(calls.some(op => op.kind === "submit")).toBe(false);
    await owner.driver.prepareLaunch!(requirements);
    const registration = await owner.registration({} as never, runId);
    const handle = owner.launcher({ command: "ignored", args: [], cwd: "/ignored", environment: { OPENAI_API_KEY: "synthetic-launch-key" },
      nativeRunner: { identity, ticket: "synthetic-bootstrap-ticket",
        connection: registration.connection, stateDirectory: "/runner/state", runnerVersion: "fixture", runnerDigest: `sha256:${"a".repeat(64)}`,
        maxOutboxBytes: 262144, p0ReserveBytes: 65536, lifecyclePolicy: { mode: "per_turn", idleTimeoutMs: null } } });
    let settled = false;
    void handle.completion.then(() => { settled = true; });
    try {
      registration.activate(); await registration.ready();
      expect(onDispatched).toHaveBeenCalledOnce();
      expect(ingress.connect).toHaveBeenCalledWith(expect.objectContaining({ endpoint: expect.objectContaining({ websocketUrl: "wss://runner.example.test/connect" }) }));
      const submit = calls.find(operation => operation.kind === "submit");
      expect(submit).toMatchObject({ kind: "submit", projectIds: [projectId], runner: { leaseId: acquired.lease.id, runId },
        launch: { runnerVersion: "fixture" } });
      const [saved] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, acquired.lease.id));
      expect(saved.metadata?.runnerTaskDispatched).toBe(true);
      expect(JSON.stringify(saved.metadata)).not.toMatch(/synthetic-account-key|synthetic-launch-key|synthetic-bootstrap-ticket|synthetic-fixture/);
      const acquisitionBefore = acquisition;
      const callsBefore = calls.length;
      const recovered = await environmentRunOrchestrator(db, { environmentRuntime: environmentRuntimeService(db, { pluginWorkerManager: workers }) }).acquireForRun({
        companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), agentId,
        issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null,
        executionWorkspaceSettings: null, adapterType: "paperclip_runner",
        reattachRemoteLease: { kind: "plugin_task", leaseId: saved.id },
      });
      expect(recovered.lease.id).toBe(saved.id);
      const adopted = createPluginRunnerTaskOwner({ taskId: description.taskId, task: target.runnerTask, projectIds: [projectId], harness: "codex",
        projectAuthCheckVersion: 1, adoptIdentity: identity });
      await adopted.driver.authorizeRunnerAdoption!(prepared.configurationId, identity);
      const adoptedRegistration = await adopted.registration({} as never, runId);
      adoptedRegistration.activate(); await adoptedRegistration.ready();
      await adoptedRegistration.release("detach");
      expect(acquisition).toBe(acquisitionBefore);
      expect(calls.slice(callsBefore).some(op => ["prepare", "submit", "stop", "complete"].includes(op.kind))).toBe(false);
      expect(executionStopped).toBe(false);
      projectAuthAllowed = false;
      const revoked = createPluginRunnerTaskOwner({ taskId: description.taskId, task: target.runnerTask, projectIds: [projectId], harness: "codex",
        projectAuthCheckVersion: 1, adoptIdentity: identity });
      const connectionsBeforeRevocation = calls.filter(op => op.kind === "connection").length;
      await expect(revoked.driver.authorizeRunnerAdoption!(prepared.configurationId, identity)).rejects.toThrow("project authentication conflicts");
      expect(calls.filter(op => op.kind === "connection")).toHaveLength(connectionsBeforeRevocation);
      expect(calls.slice(callsBefore).filter(op => op.kind === "check_project_auth")).toEqual(Array(2).fill({
        kind: "check_project_auth", configurationId: prepared.configurationId, provider: "openai", projectIds: [projectId],
      }));
      projectAuthAllowed = true;
      close.mockClear();
      await expect(runtime.task({ companyId: randomUUID(), leaseId: acquired.lease.id, operation: { kind: "stop" } })).rejects.toThrow("lease unavailable");
      const before = calls.filter(value => value.kind === "submit").length;
      await expect(runtime.task({ companyId, leaseId: acquired.lease.id, operation: { ...submit!, projectIds: [randomUUID()] } as never })).rejects.toThrow("project unavailable");
      expect(calls.filter(value => value.kind === "submit")).toHaveLength(before);
      handle.child.kill("SIGTERM");
      await vi.waitFor(() => expect(stopRequested).toBe(true));
      await delay(10); expect(settled).toBe(false);
      executionStopped = true; await handle.completion;
      await registration.release(); expect(complete).not.toHaveBeenCalled();
      await registration.checkpoint("settled");
      expect(checkpoint).toHaveBeenCalledOnce(); expect(complete).toHaveBeenCalledOnce();
      await runtime.releaseRunLeases(runId, "released");
      expect(released).toHaveBeenCalledOnce(); expect(close).toHaveBeenCalledOnce();
      expect(await remoteExecutionHasStopped(db, companyId, runId)).toBe(true);

      // A controller that dies after dispatch leaves only the lease marker.
      const second = await runtime.acquireRunLease({ companyId, environment: environment as never, agentId,
        issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, adapterType: "paperclip_runner" });
      if (submit?.kind !== "submit") throw new Error("Missing submit fixture");
      await runtime.task({ companyId, leaseId: second.lease.id, operation: { kind: "check_project_auth", configurationId: "second-config", provider: "openai", projectIds: [projectId] } });
      await runtime.task({ companyId, leaseId: second.lease.id,
        operation: { ...submit, credential: undefined, accountIdentity: undefined, credentialIdentity: undefined,
          preparedLaunchId: "second-config", runner: { ...submit.runner, leaseId: second.lease.id } } });
      await runtime.task({ companyId, leaseId: second.lease.id, operation: { kind: "complete" } });
      const errors = vi.fn();
      await runtime.releaseRunLeases(runId, "released", errors);
      expect(errors).toHaveBeenCalledOnce();
      expect(released).toHaveBeenCalledOnce(); // No release while termination is unknown.
      const [pending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, second.lease.id));
      expect(pending).toMatchObject({ status: "pending_cleanup", metadata: { runnerTaskDispatched: true } });
      await db.delete(environments).where(eq(environments.id, environmentId));
      executionStopped = true;
      releaseFailure = true;
      const recovery = heartbeatService(db, { environmentRuntime: runtime, pluginWorkerManager: workers });
      expect((await recovery.sweepPendingCleanupLeases()).destroyed).toBe(0);
      const [retryable] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, second.lease.id));
      expect(retryable.status).toBe("pending_cleanup");
      releaseFailure = false;
      await db.update(environmentLeases).set({ metadata: { ...retryable.metadata, pendingCleanupRetryAfterMs: 0 } }).where(eq(environmentLeases.id, second.lease.id));
      const sweep = await recovery.sweepPendingCleanupLeases();
      expect(released).toHaveBeenCalledTimes(2);
      expect(sweep.destroyed).toBe(1);
      const [cleaned] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, second.lease.id));
      expect(cleaned).toMatchObject({ status: "expired", cleanupStatus: "success", environmentId: null,
        metadata: { runnerTaskDispatched: false, remoteExecutionTermination: { state: "stopped" } } });
    } finally { executionStopped = true; handle.child.kill(); await handle.completion.catch(() => {}); harness.stop(); }
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  it.each([false, true])("replaces a same-run task only after the provider confirms termination (%s)", async stopped => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Task recovery", issuePrefix: `R${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Recovery ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-recovery", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const priorIdentity = { runnerInstanceId: "runner", environmentLeaseId: oldLeaseId, runId, normalizedSessionId: "session" };
    const runner = { runnerId: "runner", leaseId: oldLeaseId, runId, sessionId: "session", turnId: "turn", itemId: "item", harness: "codex", protocolMin: 1, protocolMax: 3 };
    await db.insert(environmentLeases).values({ id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "active", provider: `plugin:${pluginId}:tasks`, providerLeaseId: "old-task",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: true, runnerTaskIdentity: runner } });
    const operations: string[] = [];
    const workers = { isRunning: () => true, getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        operations.push(method === "environmentTask" ? params.operation.kind : method);
        if (method === "environmentAcquireLease") {
          expect(await remoteExecutionHasStopped(db, companyId, runId)).toBe(true);
          return { providerLeaseId: "new-task", metadata: {} };
        }
        if (method === "environmentReleaseLease") return;
        if (params.operation.kind === "check_project_auth") return { kind: "project_auth", taskId: params.taskId, configurationId: params.operation.configurationId, provider: params.operation.provider, allowed: true };
        if (params.operation.kind === "status") return { kind: "status", taskId: "old-task", phase: "cancelled", executionStopped: stopped, sessionStateAvailable: stopped };
        return { kind: "accepted", taskId: params.taskId };
      } } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const acquire = environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    });
    if (!stopped) {
      await expect(acquire).rejects.toThrow("termination_unconfirmed");
      expect(operations).not.toContain("environmentAcquireLease");
      expect(operations).not.toContain("complete");
      return;
    }
    const next = await acquire;
    expect(operations).toEqual(["stop", "status", "complete", "environmentReleaseLease", "environmentAcquireLease"]);
    expect(next.lease.id).not.toBe(oldLeaseId);
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: next.lease.id, priorIdentity })).resolves.toBe("old-task");
    await expect(runtime.task({ companyId, leaseId: next.lease.id, operation: { kind: "submit", projectIds: [], bootstrapTicket: "fixture", runner } })).rejects.toThrow("identity mismatch");
    await runtime.task({ companyId, leaseId: next.lease.id, operation: { kind: "check_project_auth", configurationId: "recovery-config", provider: "openai", projectIds: [] } });
    await expect(runtime.task({ companyId, leaseId: next.lease.id, operation: { kind: "submit", preparedLaunchId: "recovery-config", projectIds: [], bootstrapTicket: "fixture", runner, resumeFrom: "old-task" } })).resolves.toMatchObject({ kind: "accepted" });
    const competingId = randomUUID();
    await db.insert(environmentLeases).values({ id: competingId, companyId, environmentId, heartbeatRunId: runId, status: "active", provider: `plugin:${pluginId}:tasks`, providerLeaseId: "competing-task" });
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: next.lease.id, priorIdentity })).rejects.toThrow("not authorized");
    await db.delete(environmentLeases).where(eq(environmentLeases.id, competingId));
    await db.update(environmentLeases).set({ cleanupStatus: "failed" }).where(eq(environmentLeases.id, oldLeaseId));
    await expect(resolvePluginTaskResume(db, { companyId, leaseId: next.lease.id, priorIdentity })).rejects.toThrow("not authorized");
  });

  it.each([false, true])("retries a prior pending_cleanup plugin lease on same-run recovery and fails closed when teardown fails (%s)", async teardownSucceeds => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID(), opId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Pending cleanup recovery", issuePrefix: `P${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Pending ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-pending-recovery", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const runner = { runnerId: "runner", leaseId: oldLeaseId, runId, sessionId: "session", turnId: "turn", itemId: "item", harness: "codex", protocolMin: 1, protocolMax: 3 };
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
      releasedAt: new Date(), provider: `plugin:${pluginId}:tasks`, providerLeaseId: "old-task",
      metadata: {
        driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
        runnerTaskLease: true, runnerTaskDispatched: true, runnerTaskIdentity: runner, creationOperationId: opId,
      },
    });
    await db.insert(sandboxCreationOperations).values({
      id: opId, companyId, environmentId, originalEnvironmentId: environmentId, runId, requestKey: "run",
      provider: `plugin:${pluginId}:tasks`, pluginId, driverKey: "tasks", state: "attached", leaseId: oldLeaseId,
      config: {}, metadata: { creationProviderLeaseId: "old-task", runnerTaskLease: true }, nextAttemptAt: new Date(),
    });
    const operations: string[] = [];
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        operations.push(method === "environmentTask" ? params.operation.kind : method);
        if (method === "environmentAcquireLease") {
          expect(await remoteExecutionHasStopped(db, companyId, runId)).toBe(true);
          return { providerLeaseId: "new-task", metadata: {} };
        }
        if (method === "environmentReleaseLease") return;
        if (params.operation.kind === "status") return { kind: "status", taskId: "old-task", phase: "cancelled", executionStopped: teardownSucceeds, sessionStateAvailable: teardownSucceeds };
        return { kind: "accepted", taskId: params.taskId };
      },
    } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const acquire = environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    });
    if (!teardownSucceeds) {
      await expect(acquire).rejects.toThrow("native_plugin_recovery_termination_unconfirmed");
      await expect(acquire).rejects.toMatchObject({ code: "native_plugin_recovery_termination_unconfirmed" });
      expect(operations).toEqual(["stop", "status"]);
      expect(operations).not.toContain("environmentAcquireLease");
      const [stillPending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
      expect(stillPending).toMatchObject({ status: "pending_cleanup", cleanupStatus: "failed", metadata: { pendingCleanupInFlight: false } });
      return;
    }
    const next = await acquire;
    expect(operations).toEqual(["stop", "status", "complete", "environmentReleaseLease", "environmentAcquireLease"]);
    expect(next.lease.id).not.toBe(oldLeaseId);
    expect(next.lease.providerLeaseId).toBe("new-task");
    const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
    expect(settled).toMatchObject({ status: "released", cleanupStatus: "success", metadata: { remoteExecutionTermination: { state: "stopped" } } });
  });

  it("keeps a pending_cleanup lease retryable when teardown returns no bound termination receipt", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Unbound receipt", issuePrefix: `U${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Unbound ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-unbound-receipt", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
      releasedAt: new Date(), provider: null, providerLeaseId: "old-task",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: false },
    });
    const operations: string[] = [];
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string) => {
        operations.push(method);
        return undefined;
      },
    } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    await expect(environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    })).rejects.toMatchObject({
      message: "native_plugin_recovery_termination_unconfirmed",
      code: "native_plugin_recovery_termination_unconfirmed",
      // The uncoded cleanup cause stays attached; the refusal opts in to name the failure.
      groupsUncodedCause: true,
      cause: { message: "Pending cleanup teardown did not return a bound termination receipt." },
    });
    expect(operations).toEqual(["environmentReleaseLease"]);
    const [stillPending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
    expect(stillPending).toMatchObject({ status: "pending_cleanup", cleanupStatus: "failed", metadata: { pendingCleanupInFlight: false } });
  });

  it("refuses same-run plugin recovery with a stable code when a prior lease is not this run's runner task", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Recovery mismatch", issuePrefix: `M${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Mismatch ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-recovery-mismatch", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "active",
      provider: `plugin:${pluginId}:tasks`, providerLeaseId: "old-task",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId: randomUUID(), runnerTaskLease: true },
    });
    const operations: string[] = [];
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string) => {
        operations.push(method);
        return undefined;
      },
    } as unknown as PluginWorkerManager;
    const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    await expect(environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    })).rejects.toMatchObject({
      message: "native_plugin_recovery_lease_mismatch",
      code: "native_plugin_recovery_lease_mismatch",
    });
    expect(operations).toEqual([]);
  });

  it.each([true, false])("re-admits createOwnedSandbox when prior lease stops between createdSandboxStopped and getLeaseById (proven=%s)", async provenStopped => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID(), opId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "TOCTOU ownership", issuePrefix: `T${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `TOCTOU ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-toctou", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "active", provider, providerLeaseId: "old-task",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, creationOperationId: opId },
    });
    await db.insert(sandboxCreationOperations).values({
      id: opId, companyId, environmentId, originalEnvironmentId: environmentId, runId, requestKey: "run",
      provider, pluginId, driverKey: "tasks", state: "attached", leaseId: oldLeaseId,
      config: {}, metadata: { creationProviderLeaseId: "old-task", runnerTaskLease: true }, nextAttemptAt: new Date(),
    });
    const realSvc = environmentsModule.environmentService(db);
    let raced = false;
    const svcSpy = vi.spyOn(environmentsModule, "environmentService").mockImplementation(() => ({
      ...realSvc,
      getLeaseById: async (leaseId: string) => {
        if (!raced && leaseId === oldLeaseId) {
          raced = true;
          if (provenStopped) {
            const receipt = remoteTerminationReceipt({ id: oldLeaseId, companyId, heartbeatRunId: runId, provider, providerLeaseId: "old-task" }, { providerLeaseId: "old-task", state: "stopped" });
            await db.update(environmentLeases).set({
              status: "released", releasedAt: new Date(), cleanupStatus: "success",
              metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, creationOperationId: opId, remoteExecutionTermination: receipt },
            }).where(eq(environmentLeases.id, oldLeaseId));
          } else {
            await db.update(environmentLeases).set({
              status: "pending_cleanup", releasedAt: new Date(), cleanupStatus: "failed",
            }).where(eq(environmentLeases.id, oldLeaseId));
          }
        }
        return realSvc.getLeaseById(leaseId);
      },
    }));
    try {
      const create = vi.fn(async () => ({ providerLeaseId: "new-task", metadata: {} }));
      const attempt = createOwnedSandbox(db, {
        companyId, environmentId, heartbeatRunId: runId, issueId: null, executionWorkspaceId: null,
        provider, pluginId, driverKey: "tasks", config: {}, metadata: { runnerTaskLease: true },
      }, create);
      if (!provenStopped) {
        await expect(attempt).rejects.toThrow("Sandbox creation has already transferred ownership");
        await expect(attempt).rejects.toMatchObject({ code: "sandbox_creation_ownership_transferred" });
        expect(create).not.toHaveBeenCalled();
        return;
      }
      const result = await attempt;
      expect(result.providerLeaseId).toBe("new-task");
      expect(create).toHaveBeenCalledOnce();
    } finally {
      svcSpy.mockRestore();
    }
  });

  it("refuses a second creation for an unattached prior operation with its own error code", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Unattached creation", issuePrefix: `U${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Unattached ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(sandboxCreationOperations).values({
      id: randomUUID(), companyId, environmentId, originalEnvironmentId: environmentId, runId, requestKey: "run",
      provider, pluginId, driverKey: "tasks", state: "pending", config: {}, metadata: { runnerTaskLease: true }, nextAttemptAt: new Date(),
    });
    const create = vi.fn(async () => ({ providerLeaseId: "new-task", metadata: {} }));
    const attempt = createOwnedSandbox(db, {
      companyId, environmentId, heartbeatRunId: runId, issueId: null, executionWorkspaceId: null,
      provider, pluginId, driverKey: "tasks", config: {}, metadata: { runnerTaskLease: true },
    }, create);
    await expect(attempt).rejects.toThrow("Sandbox creation requires reconciliation before another attempt");
    await expect(attempt).rejects.toMatchObject({ code: "sandbox_creation_reconciliation_required" });
    expect(create).not.toHaveBeenCalled();
  });

  it("waits briefly when an in-flight pending_cleanup sweep settles the prior lease during same-run recovery", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "In-flight cleanup settle", issuePrefix: `I${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Inflight ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-inflight-cleanup", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
      releasedAt: new Date(), provider, providerLeaseId: "old-task",
      metadata: {
        driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
        runnerTaskLease: true, runnerTaskDispatched: true,
        pendingCleanupInFlight: true, pendingCleanupAttemptId: randomUUID(), pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000,
      },
    });
    const receipt = remoteTerminationReceipt({ id: oldLeaseId, companyId, heartbeatRunId: runId, provider, providerLeaseId: "old-task" }, { providerLeaseId: "old-task", state: "stopped" });
    const sweepTimer = setTimeout(() => {
      void db.update(environmentLeases).set({
        status: "failed", cleanupStatus: "success", releasedAt: new Date(),
        metadata: {
          driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
          runnerTaskLease: true, runnerTaskDispatched: false,
          pendingCleanupInFlight: false, pendingCleanupLeaseExpiresAtMs: 0,
          remoteExecutionTermination: receipt,
        },
      }).where(eq(environmentLeases.id, oldLeaseId)).then(() => {});
    }, 150);
    try {
      const workers = {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
        call: async (_id: string, method: string) => {
          if (method === "environmentAcquireLease") return { providerLeaseId: "new-task", metadata: {} };
          throw new Error(`Unexpected method ${method}`);
        },
      } as unknown as PluginWorkerManager;
      const runtime = environmentRuntimeService(db, { pluginWorkerManager: workers });
      const next = await environmentRunOrchestrator(db, { environmentRuntime: runtime }).acquireForRun({
        companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
        issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
      });
      expect(next.lease.id).not.toBe(oldLeaseId);
      expect(next.lease.providerLeaseId).toBe("new-task");
    } finally {
      clearTimeout(sweepTimer);
    }
  });

  it("settles a prior lease moved to pending_cleanup concurrently and proceeds when all leases are confirmed released even after a release error", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID();
    const racedLeaseId = randomUUID(), pendingLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Concurrent pending cleanup", issuePrefix: `C${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `Concurrent ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-concurrent-cleanup", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values([
      {
        id: racedLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "active",
        provider, providerLeaseId: "raced-task",
        metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: true },
      },
      {
        id: pendingLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
        releasedAt: new Date(), provider, providerLeaseId: "pending-task",
        metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: false },
      },
    ]);
    const racedReceipt = remoteTerminationReceipt({ id: racedLeaseId, companyId, heartbeatRunId: runId, provider, providerLeaseId: "raced-task" }, { providerLeaseId: "raced-task", state: "stopped" });
    const workers = {
      isRunning: () => true,
      getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
      call: async (_id: string, method: string, params: any) => {
        if (method === "environmentAcquireLease") return { providerLeaseId: "new-task", metadata: {} };
        if (method === "environmentReleaseLease") {
          return { providerLeaseId: params.providerLeaseId, state: "stopped" };
        }
        return { kind: "accepted", taskId: params.taskId };
      },
    } as unknown as PluginWorkerManager;
    const baseRuntime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    // Simulate lease 1 already settling via another worker just as releaseRunLeases hits a transient error,
    // while lease 2 is pending_cleanup and still needs settleRunPendingCleanup.
    const wrappedRuntime = {
      ...baseRuntime,
      releaseRunLeases: async (heartbeatRunId: string, _status: any, onLeaseReleaseError?: (leaseId: string, error: unknown) => void) => {
        await db.update(environmentLeases).set({
          status: "released", releasedAt: new Date(), cleanupStatus: "success",
          metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: false, remoteExecutionTermination: racedReceipt },
        }).where(eq(environmentLeases.id, racedLeaseId));
        onLeaseReleaseError?.(racedLeaseId, new Error("concurrent release race"));
        return [];
      },
    };
    const next = await environmentRunOrchestrator(db, { environmentRuntime: wrappedRuntime }).acquireForRun({
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    });
    expect(next.lease.providerLeaseId).toBe("new-task");
    const [settledPending] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, pendingLeaseId));
    expect(settledPending).toMatchObject({ status: "released", cleanupStatus: "success" });
  });

  it("claims and settles a pending_cleanup lease once an in-flight cleanup fails and releases its claim", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "In-flight fail then settle", issuePrefix: `F${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `InflightFail ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-inflight-fail", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
      releasedAt: new Date(), provider, providerLeaseId: "old-task",
      metadata: {
        driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
        runnerTaskLease: true, runnerTaskDispatched: false,
        pendingCleanupInFlight: true, pendingCleanupAttemptId: randomUUID(), pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000,
      },
    });
    const sweepTimer = setTimeout(() => {
      void db.update(environmentLeases).set({
        metadata: {
          driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
          runnerTaskLease: true, runnerTaskDispatched: false,
          pendingCleanupInFlight: false, pendingCleanupLeaseExpiresAtMs: 0,
        },
      }).where(eq(environmentLeases.id, oldLeaseId)).then(() => {});
    }, 150);
    try {
      const workers = {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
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
        companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
        issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
      });
      expect(next.lease.providerLeaseId).toBe("new-task");
      const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
      expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
    } finally {
      clearTimeout(sweepTimer);
    }
  });

  it("re-queries pending_cleanup leases after releaseRunLeases when an active lease moves to pending_cleanup concurrently", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Active to pending race", issuePrefix: `A${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `ActiveToPending ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-active-to-pending", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "active",
      provider, providerLeaseId: "old-task",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: false },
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
    const baseRuntime = environmentRuntimeService(db, { pluginWorkerManager: workers });
    const wrappedRuntime = {
      ...baseRuntime,
      releaseRunLeases: async (heartbeatRunId: string, status: any, onError: any) => {
        await db.update(environmentLeases).set({ status: "pending_cleanup", cleanupStatus: "failed", releasedAt: new Date() })
          .where(eq(environmentLeases.id, oldLeaseId));
        return baseRuntime.releaseRunLeases(heartbeatRunId, status, onError);
      },
    };
    const next = await environmentRunOrchestrator(db, { environmentRuntime: wrappedRuntime }).acquireForRun({
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    });
    expect(next.lease.providerLeaseId).toBe("new-task");
    const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
    expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
  });

  it("reclaims a dead controller's pending_cleanup claim immediately without failing on a 15-minute expiry", async () => {
    const exited = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
    const deadAttemptId = randomUUID();
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Dead controller cleanup", issuePrefix: `D${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `DeadCtrl ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-dead-ctrl", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
      releasedAt: new Date(), provider, providerLeaseId: "old-task",
      metadata: {
        driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
        runnerTaskLease: true, runnerTaskDispatched: false,
        pendingCleanupInFlight: true, pendingCleanupAttemptId: deadAttemptId, pendingCleanupLeaseExpiresAtMs: Date.now() + 15 * 60_000,
        pendingCleanupController: { ...currentControllerProcessStamp(), bootId: "earlier-boot", pid: exited.pid, processStartedAt: null, attemptId: deadAttemptId },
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
      companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
      issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
    });
    expect(next.lease.providerLeaseId).toBe("new-task");
    const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
    expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
  });

  it("waits briefly for a restarting plugin worker and settles a pending_cleanup lease left by a retryable releaseRunLeases failure", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Restarting worker cleanup", issuePrefix: `R${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `RestartWorker ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-restart-worker", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "active",
      provider, providerLeaseId: "old-task",
      metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: true },
    });
    let workerRunning = false;
    const readyTimer = setTimeout(() => { workerRunning = true; }, 120);
    try {
      const workers = {
        isRunning: () => workerRunning,
        getWorker: () => workerRunning ? ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }) : undefined,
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
        companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
        issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
      });
      expect(next.lease.providerLeaseId).toBe("new-task");
      const [settled] = await db.select().from(environmentLeases).where(eq(environmentLeases.id, oldLeaseId));
      expect(settled).toMatchObject({ status: "released", cleanupStatus: "success" });
    } finally {
      clearTimeout(readyTimer);
    }
  });

  it("waits longer than 5s when another controller's in-flight pending_cleanup finishes before acquiring a recovery lease", async () => {
    const companyId = randomUUID(), agentId = randomUUID(), runId = randomUUID(), pluginId = randomUUID(), environmentId = randomUUID(), oldLeaseId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Long in-flight cleanup", issuePrefix: `L${companyId.slice(0, 7)}` });
    await db.insert(agents).values({ id: agentId, companyId, name: "Fixture", adapterType: "paperclip_runner" });
    await db.insert(heartbeatRuns).values({ id: runId, companyId, agentId, invocationSource: "manual", status: "running" });
    await db.insert(environments).values({ id: environmentId, name: `LongInflight ${environmentId}`, driver: "plugin", status: "active", config: { pluginKey: pluginId, driverKey: "tasks", driverConfig: {} } });
    await db.insert(plugins).values({ id: pluginId, pluginKey: pluginId, packageName: "fixture-long-inflight", version: "1.0.0", status: "ready", manifestJson: {
      capabilities: ["environment.drivers.register"], environmentDrivers: [{ driverKey: "tasks", supportsTasks: true }],
    } as never });
    const provider = `plugin:${pluginId}:tasks`;
    await db.insert(environmentLeases).values({
      id: oldLeaseId, companyId, environmentId, heartbeatRunId: runId, status: "pending_cleanup", cleanupStatus: "failed",
      releasedAt: new Date(), provider, providerLeaseId: "old-task",
      metadata: {
        driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId,
        runnerTaskLease: true, runnerTaskDispatched: false,
        pendingCleanupInFlight: true, pendingCleanupAttemptId: randomUUID(), pendingCleanupLeaseExpiresAtMs: Date.now() + 60_000,
      },
    });
    const receipt = remoteTerminationReceipt({ id: oldLeaseId, companyId, heartbeatRunId: runId, provider, providerLeaseId: "old-task" }, { providerLeaseId: "old-task", state: "stopped" });
    const finishTimer = setTimeout(() => {
      void db.update(environmentLeases).set({
        status: "released", cleanupStatus: "success",
        metadata: { driver: "plugin", pluginId, pluginKey: pluginId, driverKey: "tasks", agentId, runnerTaskLease: true, runnerTaskDispatched: false, remoteExecutionTermination: receipt },
      }).where(eq(environmentLeases.id, oldLeaseId)).then(() => {});
    }, 5_200);
    try {
      const workers = {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["environmentTask", "environmentReleaseLease", "environmentAcquireLease"] }),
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
        companyId, selectedEnvironmentId: environmentId, localEnvironmentId: randomUUID(), adapterType: "paperclip_runner", agentId,
        issueId: null, heartbeatRunId: runId, persistedExecutionWorkspace: null, executionWorkspaceSettings: null, recoverPluginTask: true,
      });
      expect(next.lease.providerLeaseId).toBe("new-task");
    } finally {
      clearTimeout(finishTimer);
    }
  }, 20_000);

});
