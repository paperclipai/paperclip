import { randomUUID } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, ne } from "drizzle-orm";
import {
  agents,
  authUsers,
  companies,
  companyMemberships,
  createDb,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRuns,
  issues,
  plugins,
  projects,
  projectWorkspaces,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { seedTrialInferencePluginFixture } from "./helpers/trial-inference-plugin-fixture.js";
import { aiConnectionService } from "../services/ai-connections.js";
import { deliverReconciledExecutions } from "../services/execution-recovery-resolution.js";
import { ensureFreshContinuation } from "../services/fresh-continuation-fallback.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { instanceSettingsService } from "../services/instance-settings.ts";
import {
  createCloudTrialInferenceController,
  setDefaultCloudTrialInferenceController,
} from "../services/cloud-trial-inference.js";
import type { PluginWorkerManager } from "../services/plugin-worker-manager.ts";

const adapterExecute = vi.hoisted(() => vi.fn(async () => ({
  exitCode: 0,
  signal: null,
  timedOut: false,
  sessionParams: { sessionId: "session-1" },
  sessionDisplayId: "session-1",
  provider: "test",
  model: "test-model",
})));

vi.mock("../adapters/index.js", () => ({
  getServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  findActiveServerAdapter: () => ({
    type: "codex_local",
    execute: adapterExecute,
    supportsLocalAgentJwt: false,
  }),
  runningProcesses: new Map(),
}));

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat plugin environment tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat plugin environments", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: ReturnType<typeof createDb>;
  const tempRoots: string[] = [];
  const heartbeats: ReturnType<typeof heartbeatService>[] = [];

  async function grantResponsibleUser(companyId: string, userId: string) {
    await db.insert(authUsers).values({
      id: userId, name: "Responsible user", email: `${userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date(),
    }).onConflictDoNothing();
    await db.insert(companyMemberships).values({
      companyId, principalType: "user", principalId: userId, status: "active", membershipRole: "member",
    });
  }

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("heartbeat-plugin-environment");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 20_000);

  afterEach(async () => {
    for (const heartbeat of heartbeats.splice(0)) await heartbeat.drainActiveRunExecutions();
    adapterExecute.mockClear();
    while (tempRoots.length > 0) {
      const root = tempRoots.pop();
      if (root) await rm(root, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  afterAll(async () => {
    await db.$client.end();
    await stopDb?.();
  });

  it("refuses a plugin Runner-task run without a managed AI connection before any plugin call", async () => {
    const companyId = randomUUID(), projectId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), sourceId = randomUUID();
    const environmentId = randomUUID(), pluginId = randomUUID(), pluginKey = `test.tasks.${pluginId}`;
    const root = await mkdtemp(path.join(os.tmpdir(), "paperclip-task-heartbeat-")); tempRoots.push(root);
    await db.insert(companies).values({ id: companyId, name: "Task fixture", issuePrefix: "TASK", defaultResponsibleUserId: "task-user" });
    await grantResponsibleUser(companyId, "task-user");
    await db.insert(projects).values({ id: projectId, companyId, name: "Task fixture", status: "active",
      executionWorkspacePolicy: { enabled: true, storageProviderPluginId: pluginId } });
    const pluginOnlyCwd = path.join(root, "plugin-only", "project");
    await db.insert(projectWorkspaces).values([
      { id: sourceId, companyId, projectId, name: "Primary", cwd: pluginOnlyCwd, isPrimary: true },
      { companyId, projectId, name: "Extra", cwd: null, repoUrl: "/unavailable-controller-repository.git", isPrimary: false },
    ]);
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "@test/tasks", version: "1.0.0", apiVersion: 1,
      categories: ["automation"], status: "ready", manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Tasks", description: "Task fixture", author: "Paperclip", categories: ["automation"],
        capabilities: ["environment.drivers.register", "workspaces.manage", "events.subscribe"], resourceLifecycle: ["project"],
        workspaceProvider: { modes: ["shared_workspace", "isolated_workspace", "operator_branch"], strategies: ["project_primary", "git_worktree"] },
        entrypoints: { worker: "worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true, warmTaskVersion: 1, configSchema: { type: "object" } }] } });
    await db.insert(environments).values({ id: environmentId, name: "Tasks", driver: "plugin", status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} } });
    await db.insert(agents).values({ id: agentId, companyId, name: "Task agent", role: "engineer", status: "idle",
      adapterType: "paperclip_runner", adapterConfig: { provider: "codex", model: "gpt-6.1-sol", lifecycleMode: "warm" }, runtimeConfig: {},
      defaultEnvironmentId: environmentId, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, projectId, projectWorkspaceId: sourceId, title: "Task-only dispatch", status: "in_progress",
      assigneeAgentId: agentId, issueNumber: 1, identifier: "TASK-1" });
    const call = vi.fn(async (_id: string, method: string) => { throw new Error(`Unexpected task provider call: ${method}`); });
    const workerManager = { isRunning: () => true, getWorker: () => ({ supportedMethods: ["workspaceOperation", "environmentTask", "environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease", "environmentDestroyLease"] }), call } as unknown as PluginWorkerManager;
    const entered = vi.fn(() => { throw new Error("synthetic_native_boundary_reached"); });
    const heartbeat = heartbeatService(db, { pluginWorkerManager: workerManager, nativeSessionBackendFactory: entered });
    heartbeats.push(heartbeat);
    const run = await heartbeat.wakeup(agentId, { source: "on_demand", triggerDetail: "manual", contextSnapshot: { issueId, projectId } });
    expect(run).not.toBeNull();
    await vi.waitFor(async () => { expect((await heartbeat.getRun(run!.id))?.status).toBe("failed"); }, { timeout: 10_000 });
    await heartbeat.drainActiveRunExecutions();
    const failed = await heartbeat.getRun(run!.id);
    expect(failed).toMatchObject({ errorCode: "configuration_incomplete", error: expect.stringContaining("requires a managed AI connection"),
      resultJson: { configurationIncomplete: { reason: "ai_connection_required", actionUrl: `/agents/${agentId}/runtime` } } });
    // No workspace, lease, task, or native Runner work starts.
    expect(call).not.toHaveBeenCalled();
    expect(entered).not.toHaveBeenCalled();
    expect(adapterExecute).not.toHaveBeenCalled();
    await expect(stat(pluginOnlyCwd)).rejects.toMatchObject({ code: "ENOENT" });
  }, 20_000);

  async function seedStarterTrial(warmAdapters?: string[]) {
    const companyId = randomUUID();
    const issuePrefix = `TT${companyId.slice(0, 4).toUpperCase()}`;
    const userId = randomUUID();
    const environmentId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `acme.trial-tasks.${pluginId}`;
    const trialAgentId = randomUUID();
    const preconfiguredAgentId = randomUUID();
    const issueId = randomUUID();
    const preconfiguredIssueId = randomUUID();
    const pluginOnlyCwd = path.join(os.tmpdir(), `paperclip-trial-plugin-only-${randomUUID()}`);
    const now = new Date();
    await db.insert(authUsers).values({
      id: userId,
      name: "Trial Owner",
      email: `trial-${userId.slice(0, 8)}@example.com`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Trial tasks Co",
      issuePrefix,
      defaultResponsibleUserId: userId,
    });
    await db.insert(companyMemberships).values({
      companyId,
      principalType: "user",
      principalId: userId,
      status: "active",
      membershipRole: "owner",
    });
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "@acme/trial-tasks", version: "1.0.0", apiVersion: 1,
      categories: ["automation"], status: "ready", manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Trial Tasks", description: "Trial task fixture", author: "Paperclip", categories: ["automation"],
        capabilities: ["environment.drivers.register", "workspaces.manage", "events.subscribe"], resourceLifecycle: ["project"],
        workspaceProvider: { modes: ["shared_workspace", "isolated_workspace", "operator_branch"], strategies: ["project_primary", "git_worktree"] },
        entrypoints: { worker: "worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", supportsTasks: true, warmTaskVersion: 1, ...(warmAdapters ? { warmAdapters } : {}), configSchema: { type: "object" } }] } });
    await db.insert(environments).values({ id: environmentId, name: `Trial Tasks Env ${environmentId}`, driver: "plugin", status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} } });
    await db.insert(agents).values([
      {
        id: trialAgentId,
        companyId,
        name: "Trial Chief of Staff",
        role: "ceo",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna", lifecycleMode: "warm" },
        runtimeConfig: { cloudTrialInference: true },
        defaultEnvironmentId: environmentId,
        permissions: {},
      },
      {
        id: preconfiguredAgentId,
        companyId,
        name: "Preconfigured Trial Agent",
        role: "engineer",
        status: "idle",
        adapterType: "paperclip_runner",
        adapterConfig: { provider: "opencode", model: "openrouter/openai/gpt-6-luna", homeMode: "preconfigured", lifecycleMode: "warm" },
        runtimeConfig: { cloudTrialInference: true },
        defaultEnvironmentId: environmentId,
        permissions: {},
      },
    ]);
    await db.insert(issues).values([
      {
        id: issueId,
        companyId,
        title: "First chat",
        status: "in_progress",
        originKind: "onboarding_first_task",
        assigneeAgentId: trialAgentId,
        issueNumber: 1,
        identifier: `${issuePrefix}-1`,
      },
      {
        id: preconfiguredIssueId,
        companyId,
        title: "Preconfigured task",
        status: "in_progress",
        assigneeAgentId: preconfiguredAgentId,
        issueNumber: 2,
        identifier: `${issuePrefix}-2`,
      },
    ]);

    const trialFixture = await seedTrialInferencePluginFixture(db, {
      apiKey: "sk-or-v1-heartbeat-trial-key",
      apiUrl: "http://127.0.0.1:3100",
    });
    return { companyId, userId, pluginId, trialAgentId, preconfiguredAgentId, issueId, preconfiguredIssueId, pluginOnlyCwd, trialController: trialFixture.controller, cleanupTrialPlugin: trialFixture.cleanup };
  }

  it("allows Cloud starter-trial agents through plugin Runner heartbeat admission with proxy settings while still refusing preconfigured home", async () => {
    const { userId, trialAgentId, preconfiguredAgentId, issueId, preconfiguredIssueId, pluginOnlyCwd, trialController, cleanupTrialPlugin } = await seedStarterTrial();
    const prepareSpy = vi.spyOn(trialController, "prepareCloudTrialRuntime");
    setDefaultCloudTrialInferenceController(trialController);

    try {
      // 1. Eligible starter-trial agent passes plugin Runner admission and reaches execution with proxy env injected.
      const callEligible = vi.fn(async (_id: string, method: string) => {
        if (method === "workspaceOperation") return { workspacePath: pluginOnlyCwd };
        if (method === "environmentAcquireLease") return { providerLeaseId: "trial-lease-1", metadata: { remoteCwd: "/workspace/trial" } };
        if (method === "environmentReleaseLease") return undefined;
        throw new Error(`Unexpected task provider call: ${method}`);
      });
      const enteredEligible = vi.fn(() => { throw new Error("synthetic_native_boundary_reached"); });
      const workerManagerEligible = {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["workspaceOperation", "environmentTask", "environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease", "environmentDestroyLease"] }),
        call: callEligible,
      } as unknown as PluginWorkerManager;
      const heartbeatEligible = heartbeatService(db, { pluginWorkerManager: workerManagerEligible, nativeSessionBackendFactory: enteredEligible });
      heartbeats.push(heartbeatEligible);

      const eligibleRun = await heartbeatEligible.wakeup(trialAgentId, {
        source: "on_demand",
        triggerDetail: "manual",
        requestedByActorType: "user",
        requestedByActorId: userId,
        contextSnapshot: { issueId, responsibleUserId: userId },
      });
      expect(eligibleRun).not.toBeNull();
      await vi.waitFor(async () => {
        const current = await heartbeatEligible.getRun(eligibleRun!.id);
        expect(current?.status).not.toBe("queued");
        expect(current?.status).not.toBe("running");
      }, { timeout: 10_000 });
      await heartbeatEligible.drainActiveRunExecutions();
      const finishedEligible = await heartbeatEligible.getRun(eligibleRun!.id);
      // Must NOT fail with configuration_incomplete / ai_connection_required; reaches execution with proxy settings.
      expect(finishedEligible?.errorCode).not.toBe("configuration_incomplete");
      expect(prepareSpy).toHaveBeenCalledOnce();
      const preparedRuntime = await prepareSpy.mock.results[0]!.value;
      expect(preparedRuntime.env).toMatchObject({
        OPENROUTER_API_KEY: "",
        PAPERCLIP_AI_PROXY_BASE_URL: "http://127.0.0.1:3100/api/internal/cloud-inference/v1",
        PAPERCLIP_AI_PROXY_TOKEN: expect.stringMatching(/^pctrial_/),
      });
      expect(preparedRuntime.env.PAPERCLIP_OPENROUTER_PROXY_URL).toBeUndefined();
      expect(preparedRuntime.env.PAPERCLIP_OPENROUTER_PROXY_TOKEN).toBeUndefined();
      expect(enteredEligible).toHaveBeenCalled();

      // 2. Preconfigured home on a plugin Runner environment STILL fails before any plugin call.
      const callPreconfigured = vi.fn(async (_id: string, method: string) => {
        throw new Error(`Unexpected task provider call: ${method}`);
      });
      const enteredPreconfigured = vi.fn(() => { throw new Error("synthetic_native_boundary_reached"); });
      const workerManagerPreconfigured = {
        isRunning: () => true,
        getWorker: () => ({ supportedMethods: ["workspaceOperation", "environmentTask", "environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease", "environmentDestroyLease"] }),
        call: callPreconfigured,
      } as unknown as PluginWorkerManager;
      const heartbeatPreconfigured = heartbeatService(db, { pluginWorkerManager: workerManagerPreconfigured, nativeSessionBackendFactory: enteredPreconfigured });
      heartbeats.push(heartbeatPreconfigured);

      const preconfiguredRun = await heartbeatPreconfigured.wakeup(preconfiguredAgentId, {
        source: "on_demand",
        triggerDetail: "manual",
        requestedByActorType: "user",
        requestedByActorId: userId,
        contextSnapshot: { issueId: preconfiguredIssueId, responsibleUserId: userId },
      });
      expect(preconfiguredRun).not.toBeNull();
      await vi.waitFor(async () => {
        expect((await heartbeatPreconfigured.getRun(preconfiguredRun!.id))?.status).toBe("failed");
      }, { timeout: 10_000 });
      await heartbeatPreconfigured.drainActiveRunExecutions();
      const failedPreconfigured = await heartbeatPreconfigured.getRun(preconfiguredRun!.id);
      expect(failedPreconfigured).toMatchObject({
        errorCode: "configuration_incomplete",
        resultJson: {
          configurationIncomplete: {
            reason: "ai_connection_required",
            homeMode: "preconfigured",
            actionUrl: `/agents/${preconfiguredAgentId}/runtime`,
          },
        },
      });
      expect(callPreconfigured).not.toHaveBeenCalled();
      expect(enteredPreconfigured).not.toHaveBeenCalled();
    } finally {
      setDefaultCloudTrialInferenceController(createCloudTrialInferenceController());
      await cleanupTrialPlugin();
    }
  }, 25_000);

  it("retries a failed warm run one turn at a time once its environment stops keeping the harness warm", async () => {
    const { companyId, userId, pluginId, trialAgentId, issueId, pluginOnlyCwd } = await seedStarterTrial(["opencode_local"]);
    const account = await aiConnectionService(db).save(companyId, userId, { provider: "openrouter", method: "api_key", ownership: "personal",
      name: "Fixture account", apiKey: "fixture-key", agentIds: [], allAgents: true }, "fixture-key");
    await db.update(agents).set({ runtimeConfig: { aiConnection: { provider: "openrouter", method: "api_key", mode: "delegated",
      connectionId: account.connectionId, grantId: account.grantId } } }).where(eq(agents.id, trialAgentId));
    let leases = 0;
    const call = vi.fn(async (_id: string, method: string, params?: { providerLeaseId?: string }) => {
      if (method === "workspaceOperation") return { workspacePath: pluginOnlyCwd };
      if (method === "environmentAcquireLease") return { providerLeaseId: `trial-lease-${++leases}`, metadata: { remoteCwd: "/workspace/trial" } };
      if (method === "environmentReleaseLease" || method === "environmentDestroyLease") return { providerLeaseId: params!.providerLeaseId!, state: "stopped" };
      throw new Error(`Unexpected task provider call: ${method}`);
    });
    const heartbeat = heartbeatService(db, { pluginWorkerManager: { isRunning: () => true, call,
      getWorker: () => ({ supportedMethods: ["workspaceOperation", "environmentTask", "environmentAcquireLease", "environmentResumeLease", "environmentReleaseLease", "environmentDestroyLease"] }),
    } as unknown as PluginWorkerManager, nativeSessionBackendFactory: vi.fn(() => { throw new Error("synthetic_native_boundary_reached"); }) });
    heartbeats.push(heartbeat);
    const admitted = async (runId: string) => {
      await vi.waitFor(async () => expect((await heartbeat.getRun(runId))?.status).toBe("failed"), { timeout: 10_000 });
      await heartbeat.drainActiveRunExecutions();
      const [lease] = await db.select().from(environmentLeases).where(eq(environmentLeases.heartbeatRunId, runId));
      const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, runId));
      return { environment: (lease?.metadata?.runnerTaskLifecyclePolicy as { mode?: string } | undefined)?.mode,
        session: (run?.runnerProfileJson as { nativeExecutionInput?: { session?: { lifecyclePolicy?: { mode?: string } } } } | null)?.nativeExecutionInput?.session?.lifecyclePolicy?.mode };
    };
    const first = await heartbeat.wakeup(trialAgentId, { source: "on_demand", triggerDetail: "manual", requestedByActorType: "user",
      requestedByActorId: userId, contextSnapshot: { issueId, responsibleUserId: userId } });
    expect(await admitted(first!.id)).toEqual({ environment: "warm", session: "warm" });

    // The upgrade replaces the declaration; the automatic retry of the failed run then starts.
    const [plugin] = await db.select().from(plugins).where(eq(plugins.id, pluginId));
    await db.update(plugins).set({ manifestJson: { ...plugin!.manifestJson,
      environmentDrivers: plugin!.manifestJson.environmentDrivers!.map(({ warmAdapters: _removed, ...driver }) => driver) } }).where(eq(plugins.id, pluginId));
    expect(await ensureFreshContinuation(db, { companyId, runId: first!.id, trigger: "held_recovery" })).toMatchObject({ kind: "continued" });
    await deliverReconciledExecutions(db, heartbeat.wakeup);
    await heartbeat.resumeQueuedRuns();
    const [retry] = await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), ne(heartbeatRuns.id, first!.id)));
    expect(await admitted(retry!.id)).toEqual({ environment: "per_turn", session: "per_turn" });
  }, 30_000);

  it("acquires plugin environment leases through the heartbeat execution path", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    const environmentId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `acme.environments.${pluginId}`;
    const agentId = randomUUID();
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-env-heartbeat-"));
    tempRoots.push(workspaceRoot);
    const workerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      call: vi.fn(async (_pluginId: string, method: string) => {
        if (method === "environmentAcquireLease") {
          return {
            providerLeaseId: "plugin-heartbeat-lease",
            metadata: {
              remoteCwd: "/workspace/project",
            },
          };
        }
        if (method === "environmentReleaseLease") {
          return undefined;
        }
        throw new Error(`Unexpected plugin environment method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await grantResponsibleUser(companyId, "responsible-user");
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Plugin Environment Heartbeat",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: workspaceRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: "@acme/paperclip-environments",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Acme Environments",
        description: "Test plugin environment driver",
        author: "Acme",
        categories: ["automation"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "sandbox",
            displayName: "Sandbox",
            configSchema: { type: "object" },
          },
        ],
      },
      status: "ready",
      installOrder: 1,
      updatedAt: new Date(),
    } as any);
    await db.insert(environments).values({
      id: environmentId,
      name: "Plugin Sandbox",
      driver: "plugin",
      status: "active",
        config: {
        pluginKey,
        driverKey: "sandbox",
        driverConfig: {
          template: "base",
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      defaultEnvironmentId: environmentId,
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const heartbeat = heartbeatService(db, { pluginWorkerManager: workerManager });
    heartbeats.push(heartbeat);
    const run = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { projectId },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 5_000 });

    expect(workerManager.call).toHaveBeenNthCalledWith(1, pluginId, "environmentAcquireLease", {
      creationOperationId: expect.any(String),
      driverKey: "sandbox",
      companyId,
      environmentId,
      executionWorkspaceId: expect.any(String),
      executionWorkspaceSettings: null,
      issueId: null,
      config: { template: "base" },
      agentId,
      runId: run!.id,
      workspaceMode: "shared_workspace",
      // Pins the HEARTBEAT-path lease call forwarding the AGENT's adapter type
      // (per-run adapter / mixed-harness envs). environment-runtime.ts has two
      // drivers calling environmentAcquireLease; regressions here previously
      // shipped by editing only the non-heartbeat one.
      adapterType: "codex_local",
    });
    await vi.waitFor(() => {
      expect(workerManager.call).toHaveBeenCalledWith(pluginId, "environmentReleaseLease", {
        driverKey: "sandbox",
        companyId,
        environmentId,
        issueId: null,
        config: { template: "base" },
        providerLeaseId: "plugin-heartbeat-lease",
        leaseMetadata: expect.objectContaining({
          driver: "plugin",
          pluginId,
          pluginKey,
          driverKey: "sandbox",
        }),
      });
    }, { timeout: 5_000 });
    expect(adapterExecute).toHaveBeenCalledTimes(1);
  }, 15_000);

  it("inherits the instance default environment across companies while preserving explicit agent overrides", async () => {
    const sharedEnvironmentId = randomUUID();
    const overrideEnvironmentId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `acme.environments.${pluginId}`;
    const companyAId = randomUUID();
    const companyBId = randomUUID();
    const projectAId = randomUUID();
    const projectBId = randomUUID();
    const workspaceAId = randomUUID();
    const workspaceBId = randomUUID();
    const agentAId = randomUUID();
    const agentBId = randomUUID();
    const workspaceRootA = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-env-company-a-"));
    const workspaceRootB = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-env-company-b-"));
    tempRoots.push(workspaceRootA, workspaceRootB);
    const workerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      call: vi.fn(async (_pluginId: string, method: string, payload: Record<string, unknown>) => {
        if (method === "environmentAcquireLease") {
          return {
            providerLeaseId: `plugin-heartbeat-lease-${String(payload.environmentId)}`,
            metadata: {
              remoteCwd: `/workspace/${String(payload.environmentId)}`,
            },
          };
        }
        if (method === "environmentReleaseLease") {
          return undefined;
        }
        throw new Error(`Unexpected plugin environment method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: "@acme/paperclip-environments",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Acme Environments",
        description: "Test plugin environment driver",
        author: "Acme",
        categories: ["automation"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "sandbox",
            displayName: "Sandbox",
            configSchema: { type: "object" },
          },
        ],
      },
      status: "ready",
      installOrder: 1,
      updatedAt: new Date(),
    } as any);
    await db.insert(environments).values([
      {
        id: sharedEnvironmentId,
        name: `Shared Plugin Sandbox ${sharedEnvironmentId}`,
        driver: "plugin",
        status: "active",
        config: {
          pluginKey,
          driverKey: "sandbox",
          driverConfig: {
            template: "shared",
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: overrideEnvironmentId,
        name: `Override Plugin Sandbox ${overrideEnvironmentId}`,
        driver: "plugin",
        status: "active",
        config: {
          pluginKey,
          driverKey: "sandbox",
          driverConfig: {
            template: "override",
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await instanceSettingsService(db).update({ defaultEnvironmentId: sharedEnvironmentId });

    await db.insert(companies).values([
      {
        id: companyAId,
        name: "Acme A",
        issuePrefix: `T${companyAId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        status: "active",
        defaultResponsibleUserId: "responsible-user-a",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: companyBId,
        name: "Acme B",
        issuePrefix: `T${companyBId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        status: "active",
        defaultResponsibleUserId: "responsible-user-b",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await grantResponsibleUser(companyAId, "responsible-user-a");
    await grantResponsibleUser(companyBId, "responsible-user-b");
    await db.insert(projects).values([
      {
        id: projectAId,
        companyId: companyAId,
        name: "Company A Project",
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: projectBId,
        companyId: companyBId,
        name: "Company B Project",
        status: "active",
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(projectWorkspaces).values([
      {
        id: workspaceAId,
        companyId: companyAId,
        projectId: projectAId,
        name: "Primary",
        cwd: workspaceRootA,
        isPrimary: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: workspaceBId,
        companyId: companyBId,
        projectId: projectBId,
        name: "Primary",
        cwd: workspaceRootB,
        isPrimary: true,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(agents).values([
      {
        id: agentAId,
        companyId: companyAId,
        name: "SharedEnvAgent",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        defaultEnvironmentId: null,
        permissions: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: agentBId,
        companyId: companyBId,
        name: "OverrideEnvAgent",
        role: "engineer",
        status: "idle",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: {},
        defaultEnvironmentId: overrideEnvironmentId,
        permissions: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const heartbeat = heartbeatService(db, { pluginWorkerManager: workerManager });
    heartbeats.push(heartbeat);
    const sharedRun = await heartbeat.wakeup(agentAId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { projectId: projectAId },
    });
    const overrideRun = await heartbeat.wakeup(agentBId, {
      source: "on_demand",
      triggerDetail: "manual",
      contextSnapshot: { projectId: projectBId },
    });

    expect(sharedRun).not.toBeNull();
    expect(overrideRun).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [latestShared, latestOverride] = await Promise.all([
      heartbeat.getRun(sharedRun!.id),
      heartbeat.getRun(overrideRun!.id),
    ]);
    expect(latestShared?.status).toBe("succeeded");
    expect(latestOverride?.status).toBe("succeeded");

    const acquireCalls = vi.mocked(workerManager.call).mock.calls
      .filter(([, method]) => method === "environmentAcquireLease");
    const acquirePayloads = acquireCalls.map(([, , payload]) => payload);

    expect(acquireCalls).toHaveLength(2);
    expect(acquirePayloads).toEqual(expect.arrayContaining([
      expect.objectContaining({
        companyId: companyAId,
        environmentId: sharedEnvironmentId,
        config: { template: "shared" },
        agentId: agentAId,
        runId: sharedRun!.id,
        adapterType: "codex_local",
      }),
      expect.objectContaining({
        companyId: companyBId,
        environmentId: overrideEnvironmentId,
        config: { template: "override" },
        agentId: agentBId,
        runId: overrideRun!.id,
        adapterType: "codex_local",
      }),
    ]));
  }, 15_000);

  it("ignores stale non-reused workspace environment config in favor of the assignee selection", async () => {
    const companyId = randomUUID();
    const projectId = randomUUID();
    const workspaceId = randomUUID();
    const oldEnvironmentId = randomUUID();
    const newEnvironmentId = randomUUID();
    const pluginId = randomUUID();
    const pluginKey = `acme.environments.${pluginId}`;
    const agentId = randomUUID();
    const issueId = randomUUID();
    const staleExecutionWorkspaceId = randomUUID();
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), "paperclip-plugin-env-issue-"));
    tempRoots.push(workspaceRoot);
    const workerManager = {
      isRunning: vi.fn((id: string) => id === pluginId),
      call: vi.fn(async (_pluginId: string, method: string, payload: Record<string, unknown>) => {
        if (method === "environmentAcquireLease") {
          return {
            providerLeaseId: `plugin-heartbeat-lease-${String(payload.environmentId)}`,
            metadata: {
              remoteCwd: `/workspace/${String(payload.environmentId)}`,
            },
          };
        }
        if (method === "environmentReleaseLease") {
          return undefined;
        }
        throw new Error(`Unexpected plugin environment method: ${method}`);
      }),
    } as unknown as PluginWorkerManager;

    await instanceSettingsService(db).updateExperimental({
      enableEnvironments: true,
      enableIsolatedWorkspaces: true,
    });
    await db.insert(companies).values({
      id: companyId,
      name: "Acme",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      status: "active",
      defaultResponsibleUserId: "responsible-user",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await grantResponsibleUser(companyId, "responsible-user");
    await db.insert(projects).values({
      id: projectId,
      companyId,
      name: "Plugin Environment Issue",
      status: "active",
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(projectWorkspaces).values({
      id: workspaceId,
      companyId,
      projectId,
      name: "Primary",
      cwd: workspaceRoot,
      isPrimary: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(plugins).values({
      id: pluginId,
      pluginKey,
      packageName: "@acme/paperclip-environments",
      version: "1.0.0",
      apiVersion: 1,
      categories: ["automation"],
      manifestJson: {
        id: pluginKey,
        apiVersion: 1,
        version: "1.0.0",
        displayName: "Acme Environments",
        description: "Test plugin environment driver",
        author: "Acme",
        categories: ["automation"],
        capabilities: ["environment.drivers.register"],
        entrypoints: { worker: "dist/worker.js" },
        environmentDrivers: [
          {
            driverKey: "sandbox",
            displayName: "Sandbox",
            configSchema: { type: "object" },
          },
        ],
      },
      status: "ready",
      installOrder: 1,
      updatedAt: new Date(),
    } as any);
    await db.insert(environments).values([
      {
        id: oldEnvironmentId,
        name: "QA SSH",
        driver: "plugin",
        status: "active",
        config: {
          pluginKey,
          driverKey: "sandbox",
          driverConfig: {
            template: "old",
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        id: newEnvironmentId,
        name: "QA E2B",
        driver: "plugin",
        status: "active",
        config: {
          pluginKey,
          driverKey: "sandbox",
          driverConfig: {
            template: "new",
          },
        },
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      defaultEnvironmentId: newEnvironmentId,
      permissions: {},
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(executionWorkspaces).values({
      id: staleExecutionWorkspaceId,
      companyId,
      projectId,
      projectWorkspaceId: workspaceId,
      mode: "shared_workspace",
      strategyType: "project_primary",
      name: "Stale workspace",
      status: "active",
      cwd: workspaceRoot,
      providerType: "local_fs",
      providerRef: workspaceRoot,
      metadata: {
        config: {
          environmentId: oldEnvironmentId,
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      projectId,
      projectWorkspaceId: workspaceId,
      title: "Environment matrix: e2b / codex_local",
      status: "in_progress",
      priority: "medium",
      responsibleUserId: "responsible-user",
      assigneeAgentId: agentId,
      executionWorkspaceId: staleExecutionWorkspaceId,
      executionWorkspaceSettings: {
        mode: "shared_workspace",
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const heartbeat = heartbeatService(db, { pluginWorkerManager: workerManager });
    heartbeats.push(heartbeat);
    const run = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "manual",
      contextSnapshot: { issueId },
    });

    expect(run).not.toBeNull();
    await vi.waitFor(async () => {
      const latest = await heartbeat.getRun(run!.id);
      expect(latest?.status).toBe("succeeded");
    }, { timeout: 5_000 });

    expect(workerManager.call).toHaveBeenNthCalledWith(1, pluginId, "environmentAcquireLease", {
      creationOperationId: expect.any(String),
      driverKey: "sandbox",
      companyId,
      environmentId: newEnvironmentId,
      executionWorkspaceId: expect.any(String),
      executionWorkspaceSettings: { mode: "shared_workspace" },
      issueId,
      config: { template: "new" },
      agentId,
      runId: run!.id,
      workspaceMode: "shared_workspace",
      adapterType: "codex_local",
    });
  }, 15_000);
});
