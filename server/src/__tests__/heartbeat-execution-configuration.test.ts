import { enableRunFailureReporting } from "./helpers/run-failure-reporting.js";
import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { NativeExecutionContext } from "../services/native-runtime/native-execution-context.js";
import { executeEnvironmentTask } from "../services/environment-task-runtime.js";
import { environmentTaskOperationSchema, type PluginEnvironmentTaskParams } from "@paperclipai/plugin-sdk";
import * as storageModule from "../storage/index.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { createHash, randomUUID } from "node:crypto";
import { trace } from "@opentelemetry/api";
import { recordS3Failure } from "../storage/s3-failure.js";
import * as runtimeContext from "../services/native-runtime/runtime-context.js";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { access, chmod, mkdir, readdir, readFile, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { agents, authUsers, companies, companyMemberships, connectionGrants, createDb, environmentLeases, companySkills, companySkillTestRuns, environments, executionWorkspaces, heartbeatRunEvents, heartbeatRuns, issues, plugins, projects, toolApplications, toolCatalogEntries, toolConnections } from "@paperclipai/db";
import { createToolGatewayService } from "../services/tool-gateway.js";
import { toolAccessService } from "../services/tool-access.js";
import { environmentSkillConfig } from "../services/environment-skills.js";
import { companySkillService } from "../services/company-skills.js";
import { holdLegacySkillLock } from "./helpers/legacy-skill-lock.js";
import { registerServerAdapter, unregisterServerAdapter, type AdapterExecutionContext } from "../adapters/index.js";
import { HttpError } from "../errors.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { heartbeatService } from "../services/heartbeat.js";
import { subscribeCompanyLiveEvents } from "../services/live-events.js";
import { getRunStartupStage } from "../services/run-startup-stage.js";
import { bindHeartbeatRunnerHomeMode, prepareHeartbeatExecutionConfiguration, type HeartbeatExecutionConfigurationInput } from "../services/heartbeat/execution-configuration.js";
import { buildEffectiveRunSessionConfigMetadata, resolveTaskSessionConfigFreshness } from "../services/heartbeat/workspaces.js";
import { aiConnectionBindingSchema, type Environment } from "@paperclipai/shared";
import { secretService } from "../services/secrets.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { setManagedSandboxFloorSettings } from "../services/managed-sandbox-host-floor.js";
import { aiConnectionService } from "../services/ai-connections.js";
import * as aiRuntime from "../services/ai-connection-runtime.js";
import * as connectorRuntime from "../services/connector-runtime.js";
import * as assignedMcp from "../services/native-runtime/assigned-mcp-tools.js";
import * as errorReporter from "../error-reporter.js";
import { waitForPendingRunFailureReports } from "../services/run-failure-report.js";
import { recoveryPostgresSupport, startRecoveryPostgres } from "./helpers/recovery-postgres.js";
import { selectHeartbeatEnvironment, resolveSshAuthenticationBeforeRouting, type HeartbeatEnvironmentSelectionInput } from "../services/heartbeat/environment-selection.js";
import { environmentService } from "../services/environments.js";
import { executionWorkspaceService } from "../services/execution-workspaces.js";
import { buildExecutionWorkspaceAdapterConfig } from "../services/execution-workspace-policy.js";
import { buildNativeExecutionInput } from "../services/native-runtime/native-execution-input.js";
import { environmentRunnerLaunchRequirementsSchema } from "@paperclipai/plugin-sdk";
import { canonicalNativeRuntimeContextDigest, parseNativeRuntimeContext, runnerProviderLaunchRequirements } from "../vendor/paperclip-runner/index.js";
import { buildNativeRuntimeContext } from "../services/native-runtime/runtime-context.js";
import { nativeRuntimeContextFixture } from "../services/native-runtime/runtime-context.test-fixture.js";
import { runAgentPrewarmWork } from "../services/heartbeat/agent-prewarm.js";
import { prefetchHeartbeatWarmExecutionConfiguration } from "../services/heartbeat/warm-prepare-speculation.js";
import { WarmTurnPrepareCache } from "../services/heartbeat/warm-turn-prepare-cache.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

const skillFailures = vi.hoisted(() => new Map<string, string>());
const skillWaits = vi.hoisted(() => new Map<string, () => Promise<void>>());

describe("SSH authentication before account routing", () => {
  it.each([
    { agentDefaultEnvironmentId: "agent", lowTrustIssueEnvironmentId: null, executionMode: "any", expectedId: "agent", expected: "host" },
    { agentDefaultEnvironmentId: null, lowTrustIssueEnvironmentId: null, executionMode: "any", expectedId: "instance", expected: "host" },
    { agentDefaultEnvironmentId: "agent", lowTrustIssueEnvironmentId: "sandbox", executionMode: "any", expectedId: "sandbox", expected: null },
    { agentDefaultEnvironmentId: "agent", lowTrustIssueEnvironmentId: null, executionMode: "kubernetes", expectedId: null, expected: null },
  ] as const)("honors environment precedence and forced execution policy: %j", async value => {
    const get = vi.fn(async () => ({ defaultEnvironmentId: "instance", general: { executionMode: value.executionMode } }));
    const getById = vi.fn(async (id: string) => ({ id, status: "active", driver: id === "sandbox" ? "sandbox" : "ssh", config: {} } as Environment));
    expect(await resolveSshAuthenticationBeforeRouting({ ...value, instanceSettings: { get }, environmentsSvc: { getById } })).toBe(value.expected);
    if (value.expectedId) expect(getById).toHaveBeenCalledWith(value.expectedId);
    else expect(getById).not.toHaveBeenCalled();
  });

  it("skips archived environments when resolving SSH authentication before routing", async () => {
    const get = vi.fn(async () => ({ defaultEnvironmentId: "instance-active", general: { executionMode: "any" as const } }));
    const getById = vi.fn(async (id: string) => {
      if (id === "agent-archived") {
        return { id, status: "archived", driver: "ssh", config: {} } as unknown as Environment;
      }
      return { id, status: "active", driver: "ssh", config: { useHostAuth: false } } as unknown as Environment;
    });
    const result = await resolveSshAuthenticationBeforeRouting({
      agentDefaultEnvironmentId: "agent-archived",
      lowTrustIssueEnvironmentId: null,
      environmentsSvc: { getById },
      instanceSettings: { get },
    });
    expect(result).toBe("managed");
    expect(getById).toHaveBeenCalledWith("agent-archived");
    expect(getById).toHaveBeenCalledWith("instance-active");
  });
});

describe("Runner home mode during recovery preparation", () => {
  const fingerprint = (effectiveAdapterConfig: Record<string, unknown>) => buildEffectiveRunSessionConfigMetadata({
    adapterType: "paperclip_runner", effectiveAdapterConfig, agentRuntimeConfig: {}, issueOverrides: null,
    workspaceConfig: {}, environment: null, environmentEnv: null, projectEnv: null, routineEnv: null, runtimeSkills: [],
  });
  it.each([
    { schema: "paperclip.native-execution-input.v5" },
    { schema: "paperclip.native-execution-input.v7", homeMode: "isolated" },
  ])("preserves the implicit isolated fingerprint through recovery and the next run: %j", async saved => {
    const config = { provider: "codex", model: "fixture-model" };
    // This is the effective configuration shape built by preparation, including
    // its optional property when no explicit home mode was configured.
    const prepare = (input: unknown) => ({ ...config, homeMode: bindHeartbeatRunnerHomeMode(config, input).homeMode });
    const fresh = await fingerprint(prepare(null));
    const recovered = await fingerprint(prepare(saved));
    const next = await fingerprint(prepare(null));
    expect(recovered.fingerprint).toBe(fresh.fingerprint);
    expect(next.fingerprint).toBe(recovered.fingerprint);
    expect(resolveTaskSessionConfigFreshness({ hasTaskSession: true, configuredModel: config.model,
      taskSessionParams: { __paperclipConfiguredModel: config.model, __paperclipConfigFingerprint: recovered.fingerprint,
        __paperclipConfigFingerprintVersion: recovered.version, __paperclipConfigCategoryFingerprints: recovered.categoryFingerprints },
      configMetadata: next })).toMatchObject({ reset: false, changedCategories: [] });
    expect(config).not.toHaveProperty("homeMode");
  });

  it("pins the admitted isolated mode but invalidates a genuinely preconfigured next run", async () => {
    const config = { provider: "codex", model: "fixture-model", homeMode: "preconfigured" };
    const recoveredConfig = bindHeartbeatRunnerHomeMode(config, { schema: "paperclip.native-execution-input.v5" });
    expect(recoveredConfig.homeMode).toBe("isolated");
    expect(bindHeartbeatRunnerHomeMode(config, null).homeMode).toBe("preconfigured");
    const recovered = await fingerprint(recoveredConfig);
    const next = await fingerprint(config);
    expect(next.fingerprint).not.toBe(recovered.fingerprint);
    expect(resolveTaskSessionConfigFreshness({ hasTaskSession: true, configuredModel: config.model,
      taskSessionParams: { __paperclipConfiguredModel: config.model, __paperclipConfigFingerprint: recovered.fingerprint,
        __paperclipConfigFingerprintVersion: recovered.version, __paperclipConfigCategoryFingerprints: recovered.categoryFingerprints },
      configMetadata: next })).toMatchObject({ reset: true, changedCategories: ["adapterConfig"] });
  });

  it.each([
    ["preconfigured", { schema: "paperclip.native-execution-input.v5" }, "isolated"],
    ["preconfigured", { schema: "paperclip.native-execution-input.v7", homeMode: "isolated" }, "isolated"],
    ["isolated", { schema: "paperclip.native-execution-input.v7", homeMode: "preconfigured" }, "preconfigured"],
  ])("prepares the saved mode after current configuration changes to %s", (current, saved, expected) => {
    const config = { homeMode: current, model: "current-model", env: { TASK_VALUE: "kept" } };
    // Called before router selection and again after mutable task overrides.
    const routed = bindHeartbeatRunnerHomeMode(config, saved);
    const prepared = bindHeartbeatRunnerHomeMode({ ...routed, homeMode: current }, saved);
    expect(prepared).toEqual({ ...config, homeMode: expected });
    expect(config.homeMode).toBe(current);
  });

  it.each(["isolated", "preconfigured", undefined])("uses current mode %s for a new run", homeMode => {
    const config = { homeMode };
    expect(bindHeartbeatRunnerHomeMode(config, null)).toBe(config);
    expect(bindHeartbeatRunnerHomeMode(config, {})).toBe(config);
  });
});
vi.mock("../services/company-skills.js", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/company-skills.js")>();
  return { ...actual, companySkillService: (...args: Parameters<typeof actual.companySkillService>) => {
    const service = actual.companySkillService(...args);
    return { ...service, withRuntimeSkillEntries: async <T>(companyId: string,
      options: Parameters<typeof service.withRuntimeSkillEntries>[1],
      consume: (entries: Awaited<ReturnType<typeof service.listRuntimeSkillEntries>>) => T | Promise<T>) => {
      await skillWaits.get(companyId)?.();
      const failure = skillFailures.get(companyId);
      if (failure) throw new Error(failure);
      return service.withRuntimeSkillEntries(companyId, options, consume);
    } };
  } };
});

const support = recoveryPostgresSupport;
const describePostgres = support.supported ? describe : describe.skip;
if (!support.supported) console.warn(`Skipping execution configuration tests: ${support.reason}`);

describePostgres("heartbeat execution configuration through adapter dispatch", () => {
  let temporary: Awaited<ReturnType<typeof startRecoveryPostgres>>;
  let db: ReturnType<typeof createDb>;
  let heartbeat: ReturnType<typeof heartbeatService>;
  const captured = new Map<string, AdapterExecutionContext>();
  const inspect = new Map<string, (input: AdapterExecutionContext) => Promise<void>>();
  const adapterType = "codex_local";
  const oldHome = process.env.PAPERCLIP_HOME;
  let home: string;

  beforeAll(async () => {
    temporary = await startRecoveryPostgres("heartbeat-execution-config-");
    db = createDb(temporary.connectionString);
    home = await mkdtemp(path.join(tmpdir(), "paperclip-execution-skills-"));
    process.env.PAPERCLIP_HOME = home;
    heartbeat = heartbeatService(db);
    // Exercise real preparation for a managed-capable adapter without calling a provider.
    registerServerAdapter({
      type: adapterType, supportsLocalAgentJwt: false,
      execute: async input => {
        captured.set(input.runId, input);
        await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, String(input.context.issueId)));
        await inspect.get(input.agent.id)?.(input);
        return { exitCode: 0, signal: null, timedOut: false, resultJson: {} };
      },
      testEnvironment: async () => ({ adapterType, status: "pass", checks: [], testedAt: new Date().toISOString() }),
    });
  }, 60_000);
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); skillFailures.clear(); skillWaits.clear(); });
  afterAll(async () => {
    await heartbeat?.drainActiveRunExecutions();
    unregisterServerAdapter(adapterType);
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
    if (oldHome === undefined) delete process.env.PAPERCLIP_HOME; else process.env.PAPERCLIP_HOME = oldHome;
    if (home) await removeRuntimeAssetTree(home);
  });

  async function seed(managed = false) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), projectId = randomUUID();
    const userId = `configuration-user-${companyId}`;
    const credential = `fixture-api-key-${companyId}`;
    await db.insert(authUsers).values({ id: userId, name: "Configuration user", email: `${userId}@example.test`,
      createdAt: new Date(), updatedAt: new Date() });
    await db.insert(companies).values({ id: companyId, name: "Execution configuration fixture", issuePrefix: `C${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalId: userId, principalType: "user", status: "active", membershipRole: "member" });
    const account = managed ? await aiConnectionService(db).save(companyId, userId, {
      provider: "openai", method: "api_key", ownership: "personal", name: "Fixture account", apiKey: credential, agentIds: [], allAgents: true,
    }, credential) : null;
    await db.insert(projects).values({ id: projectId, companyId, name: "Config project", env: { SHARED_VALUE: "project", PROJECT_ONLY: "project-only" } });
    await db.insert(agents).values({ id: agentId, companyId, name: "Configuration reader", adapterType, status: "idle",
      adapterConfig: { model: "agent-model", env: { SHARED_VALUE: "agent", AGENT_ONLY: "agent-only", ...(managed ? { OPENAI_API_KEY: "stale-agent-key" } : {}) } },
      runtimeConfig: account ? { aiConnection: { provider: "openai", method: "api_key", mode: "delegated", connectionId: account.connectionId, grantId: account.grantId } } : {},
    });
    await db.insert(issues).values({ id: issueId, companyId, projectId, title: "Configuration fixture", status: "todo", assigneeAgentId: agentId, responsibleUserId: userId, issueNumber: 1, assigneeAdapterOverrides: { adapterConfig: { model: "issue-model" } } });
    return { companyId, agentId, issueId, userId, credential };
  }

  async function execute(f: Awaited<ReturnType<typeof seed>>) {
    const run = await heartbeat.wakeup(f.agentId, { source: "on_demand", triggerDetail: "manual", reason: "manual", payload: { issueId: f.issueId }, contextSnapshot: {
      issueId: f.issueId, paperclipSecrets: { manifest: [{ secretKey: "untrusted-wake-value" }] },
      paperclipWake: { connectorSkillInstructions: "untrusted wake instructions" },
    } });
    expect(run).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run!.id));
    expect(finished).toBeDefined();
    return { finished, input: captured.get(run!.id) };
  }

  it("ends a direct adapter's startup stage when the adapter takes over", async () => {
    const f = await seed();
    const stagesByRun = new Map<unknown, unknown[]>();
    const unsubscribe = subscribeCompanyLiveEvents(f.companyId, event => {
      if (event.type !== "heartbeat.run.startup_stage") return;
      stagesByRun.set(event.payload.runId, [...stagesByRun.get(event.payload.runId) ?? [], event.payload.stage]);
    });
    let duringExecution: ReturnType<typeof getRunStartupStage> | undefined;
    inspect.set(f.agentId, async input => { duringExecution = getRunStartupStage(input.runId); });
    try {
      await execute(f);
    } finally {
      unsubscribe();
      inspect.delete(f.agentId);
    }
    // The adapter reports its own progress, so no startup stage covers its work.
    expect(duringExecution).toEqual({ stage: null, sessionResumed: false });
    // Each run (the wake and any follow-up it starts) moves forward once.
    expect(stagesByRun.size).toBeGreaterThan(0);
    for (const stages of stagesByRun.values()) {
      expect(stages).toEqual(["getting_ready", "starting_environment", "preparing_workspace", null]);
    }
  });

  it.each([
    { saved: "isolated", managed: true, failure: "saved managed login required" },
    { saved: "isolated", managed: false, failure: "saved isolated skills required" },
    { saved: "preconfigured", managed: true, failure: null },
    { saved: null, managed: true, failure: "saved managed login required" },
  ] as const)("retains $saved preparation after configuration changes (managed: $managed)", async ({ saved, managed, failure }) => {
    const f = await seed(managed);
    const [agent] = await db.update(agents).set({ adapterType: "paperclip_runner", adapterConfig: {
      provider: "codex", model: "gpt-6.1-sol", homeMode: saved === "isolated" ? "preconfigured" : "isolated",
    } }).where(eq(agents.id, f.agentId)).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      status: "running", runtimeMode: "native", contextSnapshot: { issueId: f.issueId },
    }).returning();
    const prepare = vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockRejectedValue(new Error("saved managed login required"));
    skillFailures.set(f.companyId, "saved isolated skills required");
    // Preparation only reads the persisted mode and whether recovery is active.
    const persisted = saved === null ? null : { schema: saved === "isolated" ? "paperclip.native-execution-input.v5" : "paperclip.native-execution-input.v7",
      ...(saved === "preconfigured" ? { homeMode: saved } : {}),
    } as unknown as HeartbeatExecutionConfigurationInput["environment"]["persistedNativeExecutionInput"];
    const localEnvironment = await environmentService(db).ensureLocalEnvironment();
    const opening = prepareHeartbeatExecutionConfiguration(db, {
      run, agent, task: { issueId: f.issueId, context: {}, responsibleUserId: f.userId,
        acceptedPlanContinuationWake: false, acceptedPlanWakeRoutingDecision: null, taskProjectContext: null,
        routineEnvContext: { routineId: null, env: null, responsibleUserId: null } },
      config: { sourceWorkspaceConfig: { ...agent.adapterConfig, homeMode: "preconfigured" }, aiBinding: managed
        ? aiConnectionBindingSchema.parse(agent.runtimeConfig!.aiConnection) : undefined },
      policy: { trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false, explicitTaskDirectory: false, requestedExecutionWorkspaceMode: "shared_workspace" },
      environment: { selectedEnvironmentId: localEnvironment.id, selectedEnvironmentForConfig: localEnvironment,
        resolvedInstanceSettings: await instanceSettingsService(db).get(), persistedNativeExecutionInput: persisted },
      services: { secretsSvc: secretService(db), companySkills: companySkillService(db), appendRunEvent: vi.fn(), finalizeAiConnectionBusyDeferral: vi.fn() },
      onFailureSecretsResolved: vi.fn(), onManagedAiRuntimeAcquired: vi.fn(), onIdentityRedactorPrepared: vi.fn(),
    });
    if (failure) await expect(opening).rejects.toThrow(failure);
    else {
      expect(await opening).toMatchObject({ prepared: true, runtimeConfig: { homeMode: "preconfigured" }, runtimeSkillEntries: [] });
      expect(prepare).not.toHaveBeenCalled();
    }
    if (managed && saved === "isolated") expect(prepare).toHaveBeenCalledOnce();
  });

  it.each(["agent", "stored task override"] as const)("uses operator preconfigured mode despite %s configuration", async source => {
    const f = await seed(true);
    const nativeHome = await mkdtemp(path.join(tmpdir(), "paperclip-preconfigured-preparation-"));
    const workspace = path.join(nativeHome, "workspace");
    await mkdir(workspace);
    process.env.PAPERCLIP_HOME = nativeHome;
    await db.update(agents).set({ adapterType: "paperclip_runner", adapterConfig: {
      provider: "codex", model: "gpt-6.1-sol", homeMode: "preconfigured", cwd: workspace,
    } }).where(eq(agents.id, f.agentId));
    if (source === "stored task override") {
      await db.update(issues).set({ assigneeAdapterOverrides: { adapterConfig: { homeMode: "isolated" } } }).where(eq(issues.id, f.issueId));
      // Old task data cannot change the operator's mode before AI routing.
      await db.update(agents).set({ runtimeConfig: { aiConnection: { mode: "router", connectionId: "unconfigured-pool" } } }).where(eq(agents.id, f.agentId));
    }
    skillFailures.set(f.companyId, "Preconfigured mode must not resolve assigned skills");
    const prepare = vi.spyOn(aiRuntime, "prepareManagedAiRuntime");
    const beforeNative = vi.fn(async () => {
      // The fixture intentionally stops preparation; do not schedule a retry.
      await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.agentId));
      throw new Error("fixture stopped before provider start");
    });
    const nativeHeartbeat = heartbeatService(db, { beforeNativeRuntimeSelection: beforeNative });
    try {
      const run = await nativeHeartbeat.wakeup(f.agentId, { source: "on_demand", triggerDetail: "manual", reason: "manual",
        payload: { issueId: f.issueId }, contextSnapshot: { issueId: f.issueId } });
      expect(run).not.toBeNull();
      await nativeHeartbeat.drainActiveRunExecutions();
      const saved = await nativeHeartbeat.getRun(run!.id);
      expect(saved?.error).toContain("fixture stopped before provider start");
      expect(beforeNative).toHaveBeenCalledOnce();
      expect(prepare).not.toHaveBeenCalled();
      expect(saved?.contextSnapshot?.aiConnection).toBeUndefined();
    } finally {
      await nativeHeartbeat.drainActiveRunExecutions();
      process.env.PAPERCLIP_HOME = home;
      // Native preparation seals context bundles; release only this test's tree.
      const release = async (directory: string): Promise<void> => {
        await chmod(directory, 0o700);
        for (const entry of await readdir(directory, { withFileTypes: true })) {
          if (entry.isDirectory()) await release(path.join(directory, entry.name));
        }
      };
      await release(nativeHome);
      await rm(nativeHome, { recursive: true, force: true });
    }
  });

  async function runnerTaskEnvironment(supportsTasks = true, runtimeSkillPackagesVersion?: 1 | 2): Promise<Environment> {
    const pluginId = randomUUID(), pluginKey = `test.runner-tasks.${pluginId}`;
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "@test/runner-tasks", version: "1.0.0", apiVersion: 1,
      categories: ["automation"], status: "ready", manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0",
        displayName: "Runner tasks", description: "Runner task fixture", author: "Paperclip", categories: ["automation"],
        capabilities: ["environment.drivers.register"], entrypoints: { worker: "worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", kind: "environment_driver", supportsTasks, runtimeSkillPackagesVersion, configSchema: { type: "object" } }] } });
    const [environment] = await db.insert(environments).values({ name: `Runner tasks ${pluginId}`, driver: "plugin", status: "active",
      config: { pluginKey, driverKey: "tasks", driverConfig: {} } }).returning();
    return environment as unknown as Environment;
  }

  it.each([
    { name: "a run without a managed AI connection", managed: false, homeMode: undefined, persisted: false, supportsTasks: true, refused: true },
    { name: "workspace configuration that disagrees with the saved provider", workspaceProvider: "openai_dot",
      managed: false, homeMode: undefined, persisted: false, supportsTasks: true, refused: true },
    { name: "a preconfigured home that drops the managed AI connection", managed: true, homeMode: "preconfigured", persisted: false, supportsTasks: true, refused: true },
    { name: "a run with a managed AI connection", managed: true, homeMode: undefined, persisted: false, supportsTasks: true, refused: false },
    { name: "resumed native input admitted before the rule", managed: false, homeMode: undefined, persisted: true, supportsTasks: true, refused: false },
    { name: "a plugin environment without Runner tasks", managed: false, homeMode: undefined, persisted: false, supportsTasks: false, refused: false },
  ] as const)("plugin Runner-task environments require a managed AI connection: $name", async scenario => {
    const { managed, homeMode, persisted, supportsTasks, refused } = scenario;
    const f = await seed(managed);
    const environment = await runnerTaskEnvironment(supportsTasks);
    const config = { provider: "codex", model: "gpt-6.1-sol", ...(homeMode ? { homeMode } : {}) };
    const [agent] = await db.update(agents).set({ adapterType: "paperclip_runner", adapterConfig: config }).where(eq(agents.id, f.agentId)).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, scopeKind: "issue",
      status: "running", runtimeMode: "native", contextSnapshot: { issueId: f.issueId } }).returning();
    const reached = "fixture passed managed AI admission";
    const prepare = vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockRejectedValue(new Error(reached));
    skillFailures.set(f.companyId, reached);
    const secretsResolved = vi.fn(), redactorPrepared = vi.fn();
    const opening = prepareHeartbeatExecutionConfiguration(db, {
      run, agent, task: { issueId: f.issueId, context: {}, responsibleUserId: f.userId,
        acceptedPlanContinuationWake: false, acceptedPlanWakeRoutingDecision: null, taskProjectContext: null,
        routineEnvContext: { routineId: null, env: null, responsibleUserId: null } },
      config: {
        sourceWorkspaceConfig: "workspaceProvider" in scenario ? { ...config, provider: scenario.workspaceProvider } : config,
        aiBinding: managed ? aiConnectionBindingSchema.parse(agent.runtimeConfig!.aiConnection) : undefined,
      },
      policy: { trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        useIsolatedTaskDirectory: false, explicitTaskDirectory: false, requestedExecutionWorkspaceMode: "shared_workspace" },
      environment: { selectedEnvironmentId: environment.id, selectedEnvironmentForConfig: environment,
        resolvedInstanceSettings: await instanceSettingsService(db).get(),
        persistedNativeExecutionInput: persisted ? { schema: "paperclip.native-execution-input.v5" } as unknown as HeartbeatExecutionConfigurationInput["environment"]["persistedNativeExecutionInput"] : null },
      services: { secretsSvc: secretService(db), companySkills: companySkillService(db), appendRunEvent: vi.fn(), finalizeAiConnectionBusyDeferral: vi.fn() },
      onFailureSecretsResolved: secretsResolved, onManagedAiRuntimeAcquired: vi.fn(), onIdentityRedactorPrepared: redactorPrepared,
    });
    if (refused) {
      await expect(opening).rejects.toMatchObject({ name: "ConfigurationIncompleteFailure", code: "configuration_incomplete",
        message: expect.stringContaining(homeMode ? "isolated Runner home" : "Choose an AI connection"),
        resultJson: { configurationIncomplete: { reason: "ai_connection_required", actionUrl: `/agents/${f.agentId}/runtime`,
          ...(homeMode ? { homeMode: "preconfigured" } : {}) } } });
      // Refused before observability, secrets, or the managed runtime.
      expect(redactorPrepared).not.toHaveBeenCalled();
      expect(secretsResolved).not.toHaveBeenCalled();
      expect(prepare).not.toHaveBeenCalled();
    } else {
      await expect(opening).rejects.toThrow(reached);
      expect(redactorPrepared).toHaveBeenCalledOnce();
    }
  });

  async function configuration(f: Awaited<ReturnType<typeof seed>>, config: Record<string, unknown>, snapshot: Record<string, unknown> = {}, type = "paperclip_runner", explicitTaskDirectory = false, requestedExecutionWorkspaceMode: HeartbeatExecutionConfigurationInput["policy"]["requestedExecutionWorkspaceMode"] = "shared_workspace", selectedEnvironmentForConfig: HeartbeatExecutionConfigurationInput["environment"]["selectedEnvironmentForConfig"] = null, pinnedSkillTest?: HeartbeatExecutionConfigurationInput["task"]["pinnedSkillTest"], adoptingLiveRunner = false, aiBinding?: HeartbeatExecutionConfigurationInput["config"]["aiBinding"]) {
    const [agent] = await db.update(agents).set({ adapterType: type, adapterConfig: config }).where(eq(agents.id, f.agentId)).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId, issueId: f.issueId, scopeKind: "issue", status: "running", contextSnapshot: snapshot }).returning();
    const resolvedInstanceSettings = await instanceSettingsService(db).get();
    const appendRunEvent = vi.fn();
    const environment = selectedEnvironmentForConfig ?? await environmentService(db).ensureLocalEnvironment();
    const input: HeartbeatExecutionConfigurationInput = {
      run, agent,
      task: { issueId: f.issueId, context: { ...snapshot, issueId: f.issueId }, responsibleUserId: aiBinding ? f.userId : null, pinnedSkillTest, adoptingLiveRunner,
        acceptedPlanContinuationWake: false, acceptedPlanWakeRoutingDecision: null,
        taskProjectContext: null, routineEnvContext: { routineId: null, env: null, responsibleUserId: null } },
      config: { sourceWorkspaceConfig: config, aiBinding },
      policy: { trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} }, useIsolatedTaskDirectory: false, explicitTaskDirectory, requestedExecutionWorkspaceMode },
      environment: { selectedEnvironmentId: environment.id, selectedEnvironmentForConfig: environment,
        resolvedInstanceSettings, persistedNativeExecutionInput: adoptingLiveRunner
          // Preparation reads only whether the admitted input carries its runtime context.
          ? { schema: "paperclip.native-execution-input.v7", runtimeContext: {} } as unknown as HeartbeatExecutionConfigurationInput["environment"]["persistedNativeExecutionInput"]
          : null },
      services: { secretsSvc: secretService(db), companySkills: companySkillService(db), appendRunEvent, finalizeAiConnectionBusyDeferral: vi.fn() },
      onFailureSecretsResolved: () => {}, onManagedAiRuntimeAcquired: () => {}, onIdentityRedactorPrepared: () => {},
    };
    return { run, agent, appendRunEvent, input, prepare: (admittedInput?: HeartbeatExecutionConfigurationInput["environment"]["persistedNativeExecutionInput"]) =>
      prepareHeartbeatExecutionConfiguration(db, { ...input, environment: { ...input.environment,
        persistedNativeExecutionInput: admittedInput ?? input.environment.persistedNativeExecutionInput } }) };
  }

  it("stops the run when instructions are saved on the host outside managed storage", async () => {
    const f = await seed();
    const outsideDir = await mkdtemp(path.join(tmpdir(), "paperclip-ext-instr-"));
    const outside = path.join(outsideDir, "AGENTS.md");
    await writeFile(outside, "host-only instructions the sandbox cannot load");
    const restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try {
      const opening = await configuration(f, { model: "m", instructionsBundleMode: "external",
        instructionsRootPath: outsideDir, instructionsEntryFile: "AGENTS.md", instructionsFilePath: outside }, {}, "codex_local");
      await expect(opening.prepare()).rejects.toMatchObject({ name: "ConfigurationIncompleteFailure",
        resultJson: { code: "INSTRUCTIONS_OUTSIDE_MANAGED_STORAGE" } });
      expect(opening.appendRunEvent).not.toHaveBeenCalled();
    } finally { restore(); await rm(outsideDir, { recursive: true, force: true }); }
  });

  it.each([true, false])("passes on a saved working folder outside managed storage only when the managed sandbox is not required (required=%s)", async required => {
    const f = await seed();
    const outside = await mkdtemp(path.join(tmpdir(), "paperclip-saved-folder-"));
    const restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: required }) });
    try {
      const prepared = await (await configuration(f, { model: "m", cwd: outside }, {}, "codex_local")).prepare();
      const configs = [prepared.mergedConfig, prepared.resolvedConfig, prepared.runtimeConfig];
      expect(configs.map((config) => config?.cwd)).toEqual(configs.map(() => required ? undefined : outside));
    } finally { restore(); await rm(outside, { recursive: true, force: true }); }
  });

  it("carries on with a warning when an outside instructions path has nothing to load", async () => {
    const f = await seed();
    const outsideDir = await mkdtemp(path.join(tmpdir(), "paperclip-ext-instr-"));
    const restore = setManagedSandboxFloorSettings({ getExperimental: async () => ({ enableManagedSandboxOnly: true }) });
    try {
      const opening = await configuration(f, { model: "m", instructionsBundleMode: "external",
        instructionsFilePath: path.join(outsideDir, "missing.md") }, {}, "codex_local");
      await opening.prepare().catch(() => {});
      expect(opening.appendRunEvent).toHaveBeenCalledWith(opening.run, expect.objectContaining({
        level: "warn", message: expect.stringContaining("did not load them"),
        payload: { code: "INSTRUCTIONS_OUTSIDE_MANAGED_STORAGE" } }));
    } finally { restore(); await rm(outsideDir, { recursive: true, force: true }); }
  });

  it.each([undefined, true, false])("defaults existing SSH environments to remote authentication and honors the saved choice (saved=%s)", async useHostAuth => {
    const f = await seed(true);
    const environment = { ...await environmentService(db).ensureLocalEnvironment(), driver: "ssh", config: { ...(useHostAuth !== undefined ? { useHostAuth } : {}), host: "fixture.invalid", username: "fixture", remoteWorkspacePath: "/workspace" } } as Environment;
    const binding = aiConnectionBindingSchema.parse((await db.select().from(agents).where(eq(agents.id, f.agentId)))[0]!.runtimeConfig!.aiConnection);
    const prepare = vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockRejectedValue(new Error("fixture managed account reached"));
    const opening = await configuration(f, { provider: "codex" }, {}, "paperclip_runner", false, "shared_workspace", environment, undefined, false, binding);
    if (useHostAuth !== false) {
      const result = await opening.prepare();
      expect(result.prepared).toBe(true);
      if (!result.prepared) throw new Error("SSH configuration failed");
      expect(result.runtimeConfig.homeMode).toBe("preconfigured");
      expect(prepare).not.toHaveBeenCalled();
    } else {
      await expect(opening.prepare()).rejects.toThrow("fixture managed account reached");
      expect(prepare).toHaveBeenCalledOnce();
    }
  });

  it.each([
    { provider: "opencode", model: "openai/gpt-5" },
    { provider: "acpx", acpxAgent: "copilot", model: "gpt-5.6-luna" },
    { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-4-6", acpxPermissionMode: "approve-reads" },
  ])("keeps native SSH provider home support during preparation: $provider $acpxAgent", async config => {
    const f = await seed();
    const environment = { ...await environmentService(db).ensureLocalEnvironment(), driver: "ssh", config: {
      host: "fixture.invalid", username: "fixture", remoteWorkspacePath: "/workspace",
    } } as Environment;
    const opening = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", environment);
    const result = await opening.prepare();
    if (!result.prepared) throw new Error("SSH preparation failed");
    expect(result.runtimeConfig.homeMode).toBe("isolated");
  });

  it("requires an agent AI account for a new SSH environment when remote authentication is off", async () => {
    const f = await seed();
    const environment = { ...await environmentService(db).ensureLocalEnvironment(), driver: "ssh", config: { useHostAuth: false } } as Environment;
    const opening = await configuration(f, { provider: "codex" }, {}, "paperclip_runner", false, "shared_workspace", environment);
    await expect(opening.prepare()).rejects.toMatchObject({ resultJson: { configurationIncomplete: { reason: "ssh_ai_connection_required" } } });
  });

  it("offers compact entrypoints and delivers one whole archive per missing digest", async () => {
    const f = await seed(true);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const binding = aiConnectionBindingSchema.parse(agent.runtimeConfig!.aiConnection);
    const storage = createStorageService(createLocalDiskStorageProvider(path.join(home, f.companyId, "objects")));
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const skills = companySkillService(db);
    vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", "true");
    const { githubFixture } = await import("./helpers/github-skills.js");
    const { skillSourceService } = await import("../services/skill-sources.js");
    const paths = ["one/SKILL.md", "two/SKILL.md"];
    const files = { "one/SKILL.md": "---\nname: one\ndescription: First\n---\nOne",
      "two/SKILL.md": "---\nname: two\ndescription: Second\n---\nTwo", "shared/run.sh": "echo ok" };
    const { imported } = await skillSourceService(db).create(f.companyId, {
      repositoryUrl: "https://github.com/acme/skills", trackingRef: "main", packageMode: "repository",
      commitSha: "a".repeat(40), selectedPaths: paths,
    }, { actor: { type: "user", userId: "board" }, read: () => githubFixture(files, { "shared/run.sh": "100755" }),
      authorize: async () => {}, audit: async () => {} });
    const extra = await skills.createLocalSkill(f.companyId, { name: "Independent" });
    const env = await runnerTaskEnvironment(true, 2);
    const config = { provider: "codex", paperclipSkillSync: { desiredSkills: [...imported, extra].map(skill => skill.key) } };
    const reads = vi.spyOn(storage, "getObject");
    const opening = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", env, undefined, false, binding);
    const result = await opening.prepare();
    if (!result.prepared) throw new Error("Configuration did not finish");
    const context = await buildNativeRuntimeContext({ db, agent: opening.agent, runId: opening.run.id, appTools: "disabled",
      runtimeConfig: result.runtimeConfig, runtimeSkillEntries: result.runtimeSkillEntries });
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, String(env.config.pluginKey)));
    const taskId = "task";
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, issueId: f.issueId, environmentId: env.id,
      heartbeatRunId: opening.run.id, provider: "plugin:test:tasks", providerLeaseId: taskId, leasePolicy: "ephemeral",
      status: "active", metadata: { driver: "plugin", pluginId: plugin!.id, driverKey: "tasks" } }).returning();
    const requirements = environmentRunnerLaunchRequirementsSchema.parse(runnerProviderLaunchRequirements({ provider: "codex" }, {
      runnerInstanceId: "runner", environmentLeaseId: lease!.id, runId: opening.run.id,
      normalizedSessionId: "session", turnId: "turn", itemId: "item",
    }, {}, context, "Core instructions"));
    const launch = { kind: "prepared", taskId, launch: { configurationId: "config",
      requirementsDigest: `sha256:${"a".repeat(64)}`, provider: { kind: "codex" } } };
    const worker = { processToken: Symbol(), supportedMethods: ["environmentTask"] };
    const held = new Set<string>();
    const deliveries: number[] = [];
    const call = vi.fn(async (_id: string, _method: string, params: PluginEnvironmentTaskParams) => {
      const operation = environmentTaskOperationSchema.parse(params.operation);
      if (operation.kind !== "prepare" || operation.assets?.version !== 2) throw new Error("Missing compact offer");
      const { skills, archives } = operation.assets;
      expect(skills).toHaveLength(3);
      const refs = skills.map(item => {
        if (!("package" in item)) throw new Error("Missing package");
        expect(item).not.toHaveProperty("files");
        return item.package;
      });
      expect(new Set(refs.map(ref => ref.digest)).size).toBe(3);
      expect(new Set(refs.map(ref => ref.archiveSha256)).size).toBe(2);
      if (!archives) {
        const missing = refs.filter(ref => !held.has(ref.archiveSha256)).map(ref => ref.index);
        if (missing.length) return { kind: "missing_skill_packages", taskId, missing };
      } else {
        deliveries.push(archives.length);
        for (const archive of archives) {
          expect(createHash("sha256").update(await readFile(archive.path)).digest("hex")).toBe(archive.archiveSha256);
          if (archive.files.length > 1) {
            expect(archive.files).toHaveLength(3);
            expect(archive.files).toContainEqual(expect.objectContaining({ path: "shared/run.sh", mode: 0o555 }));
          }
          held.add(archive.archiveSha256);
        }
      }
      return launch;
    });
    const prepare = () => executeEnvironmentTask(db, { getWorker: () => worker, call } as never,
      { companyId: f.companyId, leaseId: lease!.id, operation: { kind: "prepare", requirements, projectIds: [] } });
    expect(reads).not.toHaveBeenCalled();
    await expect(prepare()).resolves.toEqual(launch);
    expect(deliveries).toEqual([2]);
    reads.mockClear();
    call.mockClear();
    await expect(prepare()).resolves.toEqual(launch);
    expect(call).toHaveBeenCalledOnce();
    expect(reads).not.toHaveBeenCalled();
    held.delete(held.values().next().value!);
    await expect(prepare()).resolves.toEqual(launch);
    expect(reads.mock.calls.filter(([, key]) => key.endsWith("files.tar.gz"))).toHaveLength(1);
    held.clear();
    await expect(prepare()).resolves.toEqual(launch);
    expect(deliveries).toEqual([2, 1, 2]);
    for (const { bundle } of context.skills) await expect(access(bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("offers only pinned packages to a task plugin, scopes misses to prepare and keeps inline skills readable", async () => {
    const f = await seed(true);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const binding = aiConnectionBindingSchema.parse(agent.runtimeConfig!.aiConnection);
    const storage = createStorageService(createLocalDiskStorageProvider(path.join(home, f.companyId, "objects")));
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(storage);
    const skills = companySkillService(db);
    vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", "false");
    const inline = await skills.createLocalSkill(f.companyId, { name: "Directory input" });
    vi.stubEnv("PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", "true");
    const skill = await skills.createLocalSkill(f.companyId, { name: "Archive input" });
    const script = `#!/bin/sh\necho ${randomUUID()}\n`;
    const pin = await skills.updateFile(f.companyId, skill.id, "scripts/run.sh", script, null, { executable: true });
    const env = await runnerTaskEnvironment(true, 1);
    const config = { provider: "codex", paperclipSkillSync: { desiredSkills: [skill.key, inline.key] } };
    const getObject = storage.getObject.bind(storage);
    const reads = vi.spyOn(storage, "getObject");
    const opening = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", env, undefined, false, binding);
    const result = await opening.prepare();
    if (!result.prepared) throw new Error("Configuration did not finish");
    const context = await buildNativeRuntimeContext({ db, agent: opening.agent, runId: opening.run.id, appTools: "disabled",
      runtimeConfig: result.runtimeConfig, runtimeSkillEntries: result.runtimeSkillEntries });
    const slot = context.skills.findIndex(item => item.key === skill.key);
    const legacy = context.skills.findIndex(item => item.key === inline.key);
    const { bundle } = context.skills[slot]!;
    await expect(access(bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
    const [plugin] = await db.select().from(plugins).where(eq(plugins.pluginKey, String(env.config.pluginKey)));
    const taskId = "task";
    const [lease] = await db.insert(environmentLeases).values({ companyId: f.companyId, issueId: f.issueId, environmentId: env.id,
      heartbeatRunId: opening.run.id, provider: "plugin:test:tasks", providerLeaseId: taskId, leasePolicy: "ephemeral",
      status: "active", metadata: { driver: "plugin", pluginId: plugin!.id, driverKey: "tasks" } }).returning();
    const requirements = environmentRunnerLaunchRequirementsSchema.parse(runnerProviderLaunchRequirements({ provider: "codex" }, {
      runnerInstanceId: "runner", environmentLeaseId: lease!.id, runId: opening.run.id,
      normalizedSessionId: "session", turnId: "turn", itemId: "item",
    }, {}, context, "Core instructions"));
    const launch = { kind: "prepared", taskId, launch: { configurationId: "config",
      requirementsDigest: `sha256:${"a".repeat(64)}`, provider: { kind: "codex" } } };
    let cached = false;
    let borrowed = "";
    const call = vi.fn(async (_id: string, _method: string, params: PluginEnvironmentTaskParams,
      _timeout?: number, _options?: unknown, settled?: () => void) => {
      settled?.();
      const operation = environmentTaskOperationSchema.parse(params.operation);
      if (operation.kind !== "prepare" || operation.assets?.version !== 1) throw new Error("Expected asset offer");
      expect(operation.requirements).toEqual(requirements);
      const { instructions, skills, archives } = operation.assets;
      expect(instructions.files.map(file => file.path)).toContain(context.instructions.entryPath);
      const offer = skills[slot]!, local = skills[legacy]!;
      if (!("package" in offer) || !("rootPath" in local)) throw new Error("Expected mixed delivery");
      expect(await readFile(path.join(local.rootPath, "SKILL.md"), "utf8")).toContain("Directory input");
      expect(offer.package).toMatchObject({ index: slot, versionId: pin.versionId, digest: bundle.digest });
      expect(offer.files).toContainEqual(expect.objectContaining({ path: "scripts/run.sh", mode: 0o555,
        sha256: createHash("sha256").update(script).digest("hex") }));
      if (cached) return launch;
      if (!archives) return { kind: "missing_skill_packages", taskId, missing: [slot] };
      expect(archives).toHaveLength(1);
      borrowed = archives[0]!.path;
      const bytes = await readFile(borrowed);
      expect(bytes.length).toBe(offer.package.archiveBytes);
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(offer.package.archiveSha256);
      expect(execFileSync("tar", ["-xOzf", borrowed, "files/scripts/run.sh"], { encoding: "utf8" })).toBe(script);
      // The worker retained verified bytes before its reply was lost.
      cached = true;
      throw new Error("lost reply");
    });
    const worker = { processToken: Symbol(), supportedMethods: ["environmentTask"] };
    const prepare = (executionContext?: NativeExecutionContext) => executeEnvironmentTask(db, {
      getWorker: () => worker,
      call,
    } as never, { companyId: f.companyId, leaseId: lease!.id, executionContext,
      operation: { kind: "prepare", requirements, projectIds: [] } });
    const downloads = () => reads.mock.calls.filter(([, key]) => key.endsWith("files.tar.gz"));
    expect(downloads()).toHaveLength(0);

    // Selection no longer opens the manifest. A v1 worker needs it on the
    // first call. Both a stalled inventory and a stalled archive must cancel.
    expect(reads).not.toHaveBeenCalled();
    for (const archive of [false, true]) {
      const execution = new NativeExecutionContext({ binding: {
        companyId: f.companyId, agentId: f.agentId, runId: opening.run.id,
      } } as never, 10_000);
      const blocked = new Readable({ read() { execution.abort(new Error("Stopped")); } });
      reads.mockImplementation(async (...args) =>
        args[1].endsWith("files.tar.gz") === archive ? { stream: blocked } : getObject(...args));
      try {
        await expect(prepare(execution)).rejects.toThrow();
        expect(blocked.destroyed).toBe(true);
        expect(downloads()).toHaveLength(archive ? 1 : 0);
        expect(reads.mock.calls.at(-1)![2]?.signal?.aborted).toBe(true);
        expect(call).toHaveBeenCalledTimes(archive ? 1 : 0);
        await expect(access(bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        execution.finish();
        blocked.destroy();
      }
      reads.mockReset();
      call.mockClear();
    }

    // Crash recovery can restart the process without changing the handle.
    call.mockImplementationOnce(async () => {
      worker.processToken = Symbol();
      return { kind: "missing_skill_packages", taskId, missing: [slot] };
    });
    await expect(prepare()).rejects.toThrow();
    expect(call).toHaveBeenCalledTimes(1);
    expect(downloads()).toHaveLength(1);
    reads.mockClear();
    call.mockClear();

    await expect(prepare()).rejects.toThrow("reconcile the same task");
    expect(cached).toBe(true);
    await expect(access(borrowed)).rejects.toMatchObject({ code: "ENOENT" });
    await expect(prepare()).resolves.toEqual(launch);
    expect(call).toHaveBeenCalledTimes(3);
    expect(downloads()).toHaveLength(1);
    await expect(access(bundle.rootPath)).rejects.toMatchObject({ code: "ENOENT" });
    // Roll the plugin back after selection. The old worker receives only
    // readable directories, even though a newer version is now current.
    await skills.updateFile(f.companyId, skill.id, "scripts/run.sh", "#!/bin/sh\necho newer\n");
    const manifest = plugin!.manifestJson;
    delete manifest.environmentDrivers![0]!.runtimeSkillPackagesVersion;
    await db.update(plugins).set({ manifestJson: manifest }).where(eq(plugins.id, plugin!.id));
    call.mockImplementationOnce(async (_id, _method, params) => {
      expect(params.operation).toEqual({ kind: "prepare", requirements, projectIds: [] });
      const scriptPath = path.join(bundle.rootPath, "scripts/run.sh");
      expect(await readFile(scriptPath, "utf8")).toBe(script);
      expect((await stat(scriptPath)).mode & 0o111).not.toBe(0);
      return launch;
    });
    await expect(prepare()).resolves.toEqual(launch);
    call.mockClear();
    await db.update(heartbeatRuns).set({ contextSnapshot: { skillVersions: {}, deferredPluginSkills: true } }).where(eq(heartbeatRuns.id, opening.run.id));
    await expect(prepare()).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
  });

  it("gives a task plugin readable pinned skill files on a cold launch", async () => {
    const f = await seed(true);
    const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    const binding = aiConnectionBindingSchema.parse(agent.runtimeConfig!.aiConnection);
    const skills = companySkillService(db);
    const skill = await skills.createLocalSkill(f.companyId, { name: "Launch resource" });
    const script = `#!/bin/sh\necho ${randomUUID()}\n`;
    const pin = await skills.updateFile(f.companyId, skill.id, "scripts/run.sh", script, null, { executable: true });
    await skills.updateFile(f.companyId, skill.id, "scripts/run.sh", "#!/bin/sh\necho newer\n");
    const config = { provider: "codex", paperclipSkillSync: { desiredSkills: [skill.key] } };
    const opening = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace",
      await runnerTaskEnvironment(), { key: skill.key, versionId: pin.versionId! }, false, binding);
    const result = await opening.prepare();
    if (!result.prepared) throw new Error("Configuration did not finish");

    const context = await buildNativeRuntimeContext({ db, agent: opening.agent, runId: opening.run.id, appTools: "disabled",
      runtimeConfig: result.runtimeConfig, runtimeSkillEntries: result.runtimeSkillEntries });
    const requirements = runnerProviderLaunchRequirements({ provider: "codex" }, {
      runnerInstanceId: "runner", environmentLeaseId: "lease", runId: opening.run.id,
      normalizedSessionId: "session", turnId: "turn", itemId: "item",
    }, {}, context, "Core instructions");
    const request = environmentRunnerLaunchRequirementsSchema.parse(requirements);
    const [assigned] = parseNativeRuntimeContext(request.runtimeContext).skills;
    expect(assigned).toMatchObject({ key: skill.key, versionId: pin.versionId });
    const source = path.join(assigned!.bundle.rootPath, "scripts/run.sh");
    expect(await readFile(source, "utf8")).toBe(script);
    expect((await stat(source)).mode & 0o111).not.toBe(0);
  });

  it("delivers the Studio pin instead of ordinary assignments and recovers that exact native selection", async () => {
    const f = await seed(), skills = companySkillService(db);
    const selected = await skills.createLocalSkill(f.companyId, { name: "Unassigned Studio skill", markdown: "# Studio\nOriginal selected bytes.\n" });
    const other = await skills.createLocalSkill(f.companyId, { name: "Ordinary assignment" });
    const pin = { key: selected.key, versionId: selected.currentVersionId! };
    await skills.updateFile(f.companyId, selected.id, "SKILL.md", "# Studio\nNewer head.\n");
    const config = { paperclipSkillSync: { desiredSkills: [other.key] } };
    await instanceSettingsService(db).updateExperimental({ enableBetaSkills: false });
    const opening = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", null, pin);
    const result = await opening.prepare();
    expect(result.prepared).toBe(true);
    if (!result.prepared) throw new Error("Configuration did not finish");
    expect(result.runtimeSkillEntries).toEqual([expect.objectContaining({ key: selected.key, versionId: pin.versionId })]);
    expect(await readFile(path.join(result.runtimeSkillEntries[0]!.source, "SKILL.md"), "utf8")).toContain("Original selected bytes.");
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, opening.run.id));
    expect(saved.contextSnapshot!.skillVersions).toEqual({ [selected.key]: pin.versionId });
    const restoring = await configuration(f, { paperclipSkillSync: { desiredSkills: [] } }, saved.contextSnapshot!, "paperclip_runner");
    expect(await restoring.prepare()).toMatchObject({ runtimeSkillEntries: [expect.objectContaining({ key: selected.key, versionId: pin.versionId })] });
    const preconfigured = await configuration(f, { ...config, homeMode: "preconfigured" }, {}, "paperclip_runner", false, "shared_workspace", null, pin);
    await expect(preconfigured.prepare()).rejects.toThrow("isolated Runner home");
    await db.update(companySkills).set({ accessSourceId: randomUUID() }).where(eq(companySkills.id, selected.id));
    const denied = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", null, pin);
    await expect(denied.prepare()).rejects.toThrow("pinned skill is unavailable or no longer permitted");
  }, 60_000);

  it("dispatches an unassigned Studio revision from its durable harness row", async () => {
    const f = await seed(), skills = companySkillService(db);
    const selected = await skills.createLocalSkill(f.companyId, { name: "Studio delivery", markdown: "# Studio\nRead scripts/prove.sh.\n" });
    const script = "#!/bin/sh\nprintf 'studio-pinned-proof\\n'\n";
    const saved = await skills.updateFile(f.companyId, selected.id, "scripts/prove.sh", script, null, { executable: true });
    const other = await skills.createLocalSkill(f.companyId, { name: "Assigned instead" });
    await db.update(agents).set({ adapterConfig: { paperclipSkillSync: { desiredSkills: [other.key] } } }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ workMode: "skill_test", harnessKind: "skill_test" }).where(eq(issues.id, f.issueId));
    await db.insert(companySkillTestRuns).values({ companyId: f.companyId, skillId: selected.id, skillVersionId: saved.versionId!,
      agentId: f.agentId, issueId: f.issueId, inputSnapshot: "Run the saved script." });
    await skills.updateFile(f.companyId, selected.id, "scripts/prove.sh", "#!/bin/sh\necho newer\n", null, { executable: true });
    const { finished, input } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    const delivered = input?.config.paperclipRuntimeSkills as Array<{ key: string; source: string; versionId: string }>;
    const testSkill = delivered.find(entry => entry.key === selected.key)!;
    expect(testSkill).toMatchObject({ versionId: saved.versionId });
    expect(delivered.some(entry => entry.key === other.key)).toBe(false);
    expect(await readFile(path.join(testSkill.source, "scripts/prove.sh"), "utf8")).toBe(script);
    expect((await stat(path.join(testSkill.source, "scripts/prove.sh"))).mode & 0o111).not.toBe(0);
    expect(finished.contextSnapshot).toMatchObject({ skillVersions: { [selected.key]: saved.versionId },
      paperclipSkillTest: { skillKey: selected.key, skillVersionId: saved.versionId } });
    const [unchangedAgent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
    expect(unchangedAgent.adapterConfig).toMatchObject({ paperclipSkillSync: { desiredSkills: [other.key] } });
  }, 60_000);
  it("overlaps skills with assignments and dependent connection instructions before composition", async () => {
    const f = await seed();
    const skillGate = deferred<void>();
    skillWaits.set(f.companyId, () => skillGate.promise);
    const assignments = vi.spyOn(connectorRuntime, "resolveConnectorAssignments");
    const instructions = vi.spyOn(assignedMcp, "resolveAssignedConnectionInstructionsForRun");
    const configured = await configuration(f, { provider: "codex", model: "gpt-6.1-sol", homeMode: "isolated" });
    const opening = configured.prepare();
    try {
      await vi.waitFor(() => {
        expect(assignments).toHaveBeenCalledOnce();
        expect(instructions).toHaveBeenCalledOnce();
      });
    } finally {
      skillGate.resolve();
    }
    expect(await opening).toMatchObject({ prepared: true, runtimeConfig: { homeMode: "isolated", model: "gpt-6.1-sol" } });
  });

  it("omits standing connection instructions only for fresh Muse runs", async () => {
    const text = "Use this authorized connection for project work.";
    const standing = { text, digest: createHash("sha256").update(text).digest("hex") };
    const instructions = vi.spyOn(assignedMcp, "resolveAssignedConnectionInstructionsForRun").mockResolvedValue(standing);
    const f = await seed();
    const ordinary = await configuration(f, { provider: "codex", homeMode: "isolated" });
    expect(await ordinary.prepare()).toMatchObject({ prepared: true, runtimeConfig: { paperclipConnectionInstructions: standing } });
    expect(instructions).toHaveBeenCalledExactlyOnceWith(db, { companyId: f.companyId, agentId: f.agentId, runId: ordinary.run.id });
    instructions.mockClear();

    const bindingId = randomUUID();
    const entry = "Follow the project's component naming conventions.\n";
    const instructionsRootPath = path.join(home, f.companyId);
    const instructionsFilePath = path.join(instructionsRootPath, "AGENTS.md");
    await mkdir(instructionsRootPath, { recursive: true });
    await writeFile(instructionsFilePath, entry);
    const museConfig = { provider: "muse", museBindingId: bindingId, allowUnmeteredProvider: true,
      instructionsBundleMode: "managed", instructionsRootPath, instructionsFilePath, instructionsEntryFile: "AGENTS.md" };
    const settings = instanceSettingsService(db);
    const previousSettings = await settings.get();
    const disabled = await configuration(f, museConfig);
    expect(await disabled.prepare()).toMatchObject({ prepared: true, runtimeConfig: { paperclipConnectionInstructions: standing } });
    expect(instructions).toHaveBeenCalledExactlyOnceWith(db, { companyId: f.companyId, agentId: f.agentId, runId: disabled.run.id });
    instructions.mockClear();

    await settings.updateExperimental({ enableMuse: true });
    const muse = await configuration(f, museConfig, {
      connectionInstructions: { text: "Untrusted wake instructions" },
    }).finally(() => settings.updateExperimental({ enableMuse: previousSettings.experimental.enableMuse }));
    expect(muse.run.runtimeModeResolvedAt).toBeNull();
    const fresh = await muse.prepare();
    expect(fresh).toMatchObject({ prepared: true, runtimeConfig: { paperclipConnectionInstructions: null } });
    expect(instructions).not.toHaveBeenCalled();
    if (!fresh.prepared) throw new Error("Muse configuration did not finish");
    const freshContext = await buildNativeRuntimeContext({ db, agent: muse.agent, runId: muse.run.id, appTools: "disabled",
      runtimeConfig: fresh.runtimeConfig, runtimeSkillEntries: fresh.runtimeSkillEntries });
    expect(await readFile(path.join(freshContext.instructions.bundle.rootPath, freshContext.instructions.entryPath), "utf8")).toBe(entry);

    const existing = { text: "Originally admitted instructions", digest: createHash("sha256").update("Originally admitted instructions").digest("hex") };
    const savedContext = { ...nativeRuntimeContextFixture(), connectionInstructions: existing };
    savedContext.aggregateDigest = canonicalNativeRuntimeContextDigest(savedContext);
    const admitted = buildNativeExecutionInput({
      companyId: f.companyId, agentId: f.agentId, runId: muse.run.id, normalizedSessionId: muse.run.id, provider: "muse",
      museBinding: { companyId: f.companyId, agentId: f.agentId, bindingId, bindingGeneration: 1,
        acceptByUnixMs: Date.now() + 60_000, expiresAtUnixMs: Date.now() + 600_000 },
      issue: { id: f.issueId, identifier: null, title: "Admitted task", description: null, workMode: "standard" },
      taskPrompt: "Continue the admitted task",
      workspace: { id: muse.run.id, cwd: home, repoUrl: null, repoRef: null, branchName: null },
      completionContract: { id: muse.run.id, sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Continue the admitted task", criteria: [{ id: "done", requirement: "Finish the existing task" }] } },
      runtimeContext: savedContext,
    });
    muse.run.runtimeMode = "native";
    muse.run.runtimeModeResolvedAt = new Date();
    muse.run.driverKind = "muse_external";
    muse.run.runnerProfileJson = { nativeExecutionInput: admitted };
    await db.update(heartbeatRuns).set({ runtimeMode: muse.run.runtimeMode, runtimeModeResolvedAt: muse.run.runtimeModeResolvedAt,
      driverKind: muse.run.driverKind, runnerProfileJson: muse.run.runnerProfileJson }).where(eq(heartbeatRuns.id, muse.run.id));
    expect(await muse.prepare(admitted)).toMatchObject({ prepared: true, runtimeConfig: { paperclipConnectionInstructions: standing } });
    expect(instructions).toHaveBeenCalledExactlyOnceWith(db, { companyId: f.companyId, agentId: f.agentId, runId: muse.run.id });
    const [retained] = await db.select({ profile: heartbeatRuns.runnerProfileJson }).from(heartbeatRuns).where(eq(heartbeatRuns.id, muse.run.id));
    expect(retained?.profile?.nativeExecutionInput).toEqual(admitted);
    expect(admitted.runtimeContext.connectionInstructions).toEqual(existing);
  });

  it("reuses synthetic Muse configuration for a fresh run through warm prefetch", async () => {
    const f = await seed();
    const warmPrepareCache = new WarmTurnPrepareCache();
    const instructions = vi.spyOn(assignedMcp, "resolveAssignedConnectionInstructionsForRun");
    const settings = instanceSettingsService(db);
    const previous = await settings.get();
    await settings.updateExperimental({ enableMuse: true });
    try {
      const { input, agent } = await configuration(f, { provider: "muse", museBindingId: randomUUID(), allowUnmeteredProvider: true });
      await db.update(agents).set({ defaultEnvironmentId: input.environment.selectedEnvironmentId }).where(eq(agents.id, agent.id));
      await db.update(issues).set({ projectId: null, assigneeAdapterOverrides: null }).where(eq(issues.id, f.issueId));
      await runAgentPrewarmWork(db, { warmPrepareCache }, { companyId: f.companyId, userId: f.userId, agentId: agent.id,
        source: "composer", projectId: null, issueId: null, mentionedSkillKeys: [], signal: new AbortController().signal });
      expect(warmPrepareCache.hasAgent(f.companyId, agent.id)).toBe(true);

      input.task.responsibleUserId = f.userId;
      input.services.warmPrepareCache = warmPrepareCache;
      const prefetchedWarm = prefetchHeartbeatWarmExecutionConfiguration(db, {
        ...input.task, ...input.config, run: input.run, agent, policy: input.policy, environment: input.environment,
        warmPrepareCache, bindHomeMode: bindHeartbeatRunnerHomeMode,
      });
      if (!prefetchedWarm) throw new Error("Expected synthetic Muse configuration to be eligible for warm prefetch");
      const consume = vi.spyOn(prefetchedWarm, "consume");
      expect(await prepareHeartbeatExecutionConfiguration(db, { ...input, prefetchedWarm })).toMatchObject({ prepared: true,
        runtimeConfig: { paperclipConnectionInstructions: null }, nativeRunnerPreparationSpans: expect.arrayContaining([
          expect.objectContaining({ name: "warm_prepare_cache", attributes: { outcome: "hit", reason: "hit_agent_snapshot" } }),
        ]) });
      expect(consume).toHaveBeenCalledOnce();
      expect(instructions).not.toHaveBeenCalled();
    } finally {
      await settings.updateExperimental({ enableMuse: previous.experimental.enableMuse });
    }
  });

  it("settles concurrent configuration reads before exposing the first preparation failure", async () => {
    const f = await seed();
    const assignmentGate = deferred<Awaited<ReturnType<typeof connectorRuntime.resolveConnectorAssignments>>>();
    const assignments = vi.spyOn(connectorRuntime, "resolveConnectorAssignments").mockReturnValue(assignmentGate.promise);
    const instructions = vi.spyOn(assignedMcp, "resolveAssignedConnectionInstructionsForRun").mockRejectedValue(new Error("later instruction failure"));
    skillFailures.set(f.companyId, "first skill failure");
    const configured = await configuration(f, { provider: "codex", homeMode: "isolated" });
    let settled = false;
    const opening = configured.prepare();
    void opening.then(() => { settled = true; }, () => { settled = true; });
    try {
      await vi.waitFor(() => expect(assignments).toHaveBeenCalledOnce());
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(instructions).not.toHaveBeenCalled();
    } finally {
      assignmentGate.resolve([]);
    }
    await expect(opening).rejects.toThrow("first skill failure");
  });

  it("does not install new environment declarations when recovering a saved skill selection", async () => {
    const f = await seed(), pluginId = randomUUID(), pluginKey = `fixture.${randomUUID()}`;
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "fixture", version: "1.0.0", status: "ready",
      manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Fixture", description: "Fixture", author: "Tests", categories: ["automation"],
        capabilities: ["environment.drivers.register", "skills.managed"], entrypoints: { worker: "worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", configSchema: {}, skillKeys: ["new-invalid"] }],
        skills: [{ skillKey: "new-invalid", displayName: "New invalid skill", markdown: "---\nname: new-invalid\nmetadata:\n  sources:\n    - kind: github-dir\n      repo: fixture/skills\n---\nUnpinned." }] } });
    const [environment] = await db.insert(environments).values({ name: "Fixture", driver: "plugin", config: { pluginKey, driverKey: "tasks", driverConfig: {} } }).returning();
    const config = { paperclipSkillSync: { desiredSkills: [] } };
    const restoring = await configuration(f, config, { skillVersions: {}, skillSelectionSnapshot: true }, "paperclip_runner", false, "shared_workspace", environment as Environment);
    expect(await restoring.prepare()).toMatchObject({ prepared: true, runtimeSkillEntries: [] });
    const fresh = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", environment as Environment);
    await expect(fresh.prepare()).rejects.toMatchObject({
      name: "ConfigurationIncompleteFailure", code: "configuration_incomplete",
      resultJson: { configurationIncomplete: { reason: "skill_unavailable", actionUrl: "/skills" } },
    });
    await expect(environmentSkillConfig(db, f.companyId, environment, config)).rejects.toThrow(/pinned Git commit/);
  });

  it("reports a shadowed assignment and captures only the required plugin skill", async () => {
    const f = await seed(), pluginId = randomUUID(), pluginKey = `fixture.${randomUUID()}`;
    const name = `plugin-${pluginKey.split(".").at(-1)}-desktop`;
    const existing = await companySkillService(db).createLocalSkill(f.companyId, { name, markdown: `---\nname: ${name}\n---\nCompany skill.` });
    await db.insert(plugins).values({ id: pluginId, pluginKey, packageName: "fixture", version: "1.0.0", status: "ready",
      manifestJson: { id: pluginKey, apiVersion: 1, version: "1.0.0", displayName: "Fixture", description: "Fixture", author: "Tests", categories: ["automation"],
        capabilities: ["environment.drivers.register", "skills.managed"], entrypoints: { worker: "worker.js" },
        environmentDrivers: [{ driverKey: "tasks", displayName: "Tasks", configSchema: {}, skillKeys: ["desktop"] }],
        skills: [{ skillKey: "desktop", displayName: "Desktop" }] } });
    const [environment] = await db.insert(environments).values({ name: randomUUID(), driver: "plugin", config: { pluginKey, driverKey: "tasks" } }).returning();
    await db.update(issues).set({ description: `Use [company skill](skill://${existing.id}).` }).where(eq(issues.id, f.issueId));
    await environmentSkillConfig(db, f.companyId, environment, {});
    const config = { paperclipSkillSync: { desiredSkills: [existing.key] } };
    const run = await configuration(f, config, {}, "paperclip_runner", false, "shared_workspace", environment as Environment);
    const result = await run.prepare();
    expect(result.prepared).toBe(true);
    if (!result.prepared) throw new Error("Configuration did not finish");
    const key = `plugin/${pluginKey.replaceAll(".", "-")}/desktop`;
    expect(result.runtimeSkillEntries.map(skill => skill.key)).toEqual([key]);
    expect(run.appendRunEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ eventType: "skills.shadowed", level: "warn",
      message: expect.stringContaining(existing.key), payload: { shadowedSkills: [{ key: existing.key, shadowedBy: key }] } }));
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.run.id));
    expect(saved.contextSnapshot!.shadowedSkills).toEqual([{ key: existing.key, shadowedBy: key }]);
    expect(Object.keys(saved.contextSnapshot!.skillVersions as object)).toEqual([key]);
    const recovery = await configuration(f, config, saved.contextSnapshot!, "paperclip_runner", false, "shared_workspace", environment as Environment);
    const resumed = await recovery.prepare();
    expect(resumed.prepared).toBe(true);
    if (!resumed.prepared) throw new Error("Recovery did not finish");
    expect(resumed.runtimeSkillEntries.map(skill => skill.key)).toEqual([key]);
    expect(recovery.appendRunEvent.mock.calls.some(([, event]) => event.eventType === "skills.shadowed")).toBe(false);
  });
  it("keeps default task-directory configuration stable when the directory is reused", async () => {
    const f = await seed();
    const initial = await (await configuration(f, {}, {}, "paperclip_runner", true)).prepare();
    const reused = await (await configuration(f, {})).prepare();
    expect(initial.prepared).toBe(true);
    expect(reused.prepared).toBe(true);
    if (!initial.prepared || !reused.prepared) throw new Error("Configuration was not prepared");
    expect(initial.mergedConfig).toEqual(reused.mergedConfig);
    expect(initial.configSnapshot).toEqual(reused.configSnapshot);
  });

  it("keeps shared provider workspace configuration across native recovery and the next turn", async () => {
    const f = await seed();
    const selectedSkills = [];
    for (const name of ["Alphabetically first long skill", "B longer selected skill", "C", "D small"]) {
      selectedSkills.push(await companySkillService(db).createLocalSkill(f.companyId, { name, markdown: "# Keep the saved result\n" }));
    }
    const instructionsRootPath = path.join(home, f.companyId);
    await mkdir(instructionsRootPath);
    await writeFile(path.join(instructionsRootPath, "AGENTS.md"), "Preserve the workspace across controller replacement.\n");
    const config = { provider: "codex", model: "fixture-model", lifecycleMode: "warm", idleTimeoutMs: 300_000,
      codexPermissionMode: "full", paperclipSkillSync: { desiredSkills: selectedSkills.map(skill => skill.key) },
      instructionsRootPath, instructionsFilePath: path.join(instructionsRootPath, "AGENTS.md"),
      instructionsEntryFile: "AGENTS.md", instructionsBundleMode: "managed", env: { OPENAI_API_KEY: "fixture-direct-key" } };
    const [environment] = await db.insert(environments).values({ name: `Directory ${f.companyId}`, driver: "plugin",
      config: { pluginKey: "test.directory", driverKey: "tasks" } }).returning();
    const [agent] = await db.update(agents).set({ adapterType: "paperclip_runner", adapterConfig: config,
      defaultEnvironmentId: environment.id }).where(eq(agents.id, f.agentId)).returning();
    const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    const [run] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agentId,
      issueId: f.issueId, scopeKind: "issue", status: "running", runtimeMode: "native", responsibleUserId: f.userId, contextSnapshot: {} }).returning();
    const workspaceId = run.id;
    const [workspace] = await db.insert(executionWorkspaces).values({ id: workspaceId, companyId: f.companyId,
      projectId: issue.projectId, sourceIssueId: issue.id, name: "Shared task workspace", mode: "shared_workspace",
      strategyType: "project_primary", providerType: "adapter_managed", cwd: `/workspaces/${workspaceId}` }).returning();
    const issueSettings = { mode: "shared_workspace" as const };
    const sourceConfig = (current: Record<string, unknown>) => buildExecutionWorkspaceAdapterConfig({ agentConfig: current,
      projectPolicy: null, issueSettings, mode: "shared_workspace", legacyUseProjectWorkspace: null });
    const selectionInput: HeartbeatEnvironmentSelectionInput = {
      run, agent, task: { issueRef: { ...issue, executionWorkspaceId: null }, issueContext: issue, issueId: issue.id,
        executionProjectId: issue.projectId, workspaceProjectContext: { hasWorkspace: false }, boundSourceWorkspace: null,
        hasSelectedWorkspaceSource: false, taskWorkspaceIntent: null, responsibleUserId: f.userId, context: {},
        freshWorkspace: null },
      policy: { trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
        requestedExecutionWorkspaceMode: "shared_workspace", isolatedWorkspacesEnabled: true,
        projectExecutionWorkspacePolicy: null, issueExecutionWorkspaceSettings: issueSettings },
      config: { config, sourceWorkspaceConfig: sourceConfig(config), issueAssigneeOverrides: null },
      services: { environmentsSvc: environmentService(db), executionWorkspacesSvc: executionWorkspaceService(db),
        instanceSettings: instanceSettingsService(db), findSharedWorkspaceHolder: vi.fn(async () => null),
        findExecutionWorkspaceHolder: vi.fn(async () => null) },
    };
    const prepare = async () => {
      const selected = await selectHeartbeatEnvironment(db, selectionInput);
      const result = await prepareHeartbeatExecutionConfiguration(db, { run, agent,
        task: { issueId: issue.id, context: {}, responsibleUserId: f.userId, acceptedPlanContinuationWake: false,
          acceptedPlanWakeRoutingDecision: null, taskProjectContext: null,
          routineEnvContext: { routineId: null, env: null, responsibleUserId: null } },
        config: { sourceWorkspaceConfig: selectionInput.config.sourceWorkspaceConfig, aiBinding: undefined },
        policy: { trustPreset: selectionInput.policy.trustPreset, useIsolatedTaskDirectory: selected.useIsolatedTaskDirectory,
          explicitTaskDirectory: selected.explicitTaskDirectory, requestedExecutionWorkspaceMode: selectionInput.policy.requestedExecutionWorkspaceMode },
        environment: selected, services: { secretsSvc: secretService(db), companySkills: companySkillService(db),
          appendRunEvent: vi.fn(), finalizeAiConnectionBusyDeferral: vi.fn() },
        onFailureSecretsResolved: () => {}, onManagedAiRuntimeAcquired: () => {}, onIdentityRedactorPrepared: () => {} });
      if (!result.prepared) throw new Error("Configuration was not prepared");
      const metadata = await buildEffectiveRunSessionConfigMetadata({ adapterType: "paperclip_runner",
        effectiveAdapterConfig: result.runtimeConfig, agentRuntimeConfig: {}, issueOverrides: null, workspaceConfig: {},
        environment: null, environmentEnv: null, projectEnv: null, routineEnv: null, runtimeSkills: result.runtimeSkillEntries });
      return { selected, result, metadata };
    };
    const first = await prepare();
    expect(first.selected.useIsolatedTaskDirectory).toBe(false);
    expect(first.result.runtimeConfig.workspaceStrategy).toBeUndefined();
    // Preserve the pre-fix fresh name/key query order, including exact versions.
    expect(first.result.runtimeConfig.paperclipSkillSync).toEqual({ desiredSkills: selectedSkills.map(skill => ({
      key: skill.key, versionId: skill.currentVersionId,
    })) });
    // Read the actual JSONB snapshot rather than reusing the pre-persistence
    // JavaScript map: PostgreSQL key order differs for these four real keys.
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, run.id));
    run.contextSnapshot = saved.contextSnapshot;
    selectionInput.task.freshWorkspace = null;
    selectionInput.task.issueRef!.executionWorkspaceId = workspaceId;
    selectionInput.task.issueRef!.executionWorkspacePreference = "reuse_existing";
    await db.update(issues).set({ executionWorkspaceId: workspaceId, executionWorkspacePreference: "reuse_existing" }).where(eq(issues.id, issue.id));
    selectionInput.run.runnerProfileJson = { nativeExecutionInput: buildNativeExecutionInput({
      companyId: f.companyId, agentId: agent.id, runId: run.id, normalizedSessionId: randomUUID(), provider: "codex",
      issue: { id: issue.id, identifier: "CFG-1", title: issue.title, description: null, workMode: "standard" },
      taskPrompt: "Continue the admitted work", workspace: { id: workspaceId, cwd: workspace.cwd!, repoUrl: null, repoRef: null, branchName: null },
      completionContract: { id: randomUUID(), sha256: `sha256:${"a".repeat(64)}`, schemaVersion: "paperclip.run-result.v1",
        contract: { revision: "1", objective: "Retain the directory", criteria: [{ id: "objective", requirement: "Preserve the workspace" }] } },
      runtimeContext: nativeRuntimeContextFixture(),
    }) };
    const recovered = await prepare();
    expect(recovered.selected.nativeRecoveryExecutionWorkspaceId).toBe(workspaceId);
    expect(recovered.selected.useIsolatedTaskDirectory).toBe(false);
    expect(recovered.result.runtimeSkillEntries).toEqual(first.result.runtimeSkillEntries);
    expect(resolveTaskSessionConfigFreshness({ hasTaskSession: true, configuredModel: config.model,
      taskSessionParams: { __paperclipConfiguredModel: config.model, __paperclipConfigFingerprint: first.metadata.fingerprint,
        __paperclipConfigFingerprintVersion: first.metadata.version, __paperclipConfigCategoryFingerprints: first.metadata.categoryFingerprints },
      configMetadata: recovered.metadata })).toMatchObject({ reset: false, changedCategories: [] });
    expect(recovered.result.runtimeConfig).toEqual(first.result.runtimeConfig);
    expect(recovered.metadata.fingerprint).toBe(first.metadata.fingerprint);
    selectionInput.run.runnerProfileJson = {};
    run.contextSnapshot = {};
    const next = await prepare();
    expect(next.result.runtimeConfig).toEqual(first.result.runtimeConfig);
    expect(next.metadata.fingerprint).toBe(first.metadata.fingerprint);

    selectionInput.config.sourceWorkspaceConfig = sourceConfig({ ...config,
      paperclipSkillSync: { desiredSkills: selectedSkills.slice(1).map(skill => skill.key) } });
    const fewerSkills = await prepare();
    expect(fewerSkills.result.runtimeSkillEntries).toHaveLength(3);
    expect(fewerSkills.metadata.fingerprint).not.toBe(first.metadata.fingerprint);

    // A real model change must still invalidate the next admission.
    selectionInput.config.config = { ...config, model: "changed-model" };
    selectionInput.config.sourceWorkspaceConfig = sourceConfig(selectionInput.config.config);
    const changed = await prepare();
    expect(changed.selected.useIsolatedTaskDirectory).toBe(false);
    expect(changed.result.runtimeConfig.model).toBe("changed-model");
    expect(changed.metadata.fingerprint).not.toBe(first.metadata.fingerprint);
  }, 30_000);

  it.each([
    { mode: "shared_workspace" as const, config: { workspaceStrategy: { type: "git_worktree", baseRef: "main" } } },
    { mode: "agent_default" as const, config: {} },
  ])("still selects directory transport instead of a $mode strategy", async ({ mode, config }) => {
    const f = await seed();
    const prepared = await (await configuration(f, config, {}, "paperclip_runner", true, mode)).prepare();
    expect(prepared.prepared).toBe(true);
    if (!prepared.prepared) throw new Error("Configuration was not prepared");
    expect(prepared.mergedConfig.workspaceStrategy).toEqual({ type: "project_primary" });
  });

  it("falls back to active default environment when instance default environment is archived", async () => {
    const f = await seed();
    const settings = instanceSettingsService(db);
    const [archived] = await db
      .insert(environments)
      .values({
        name: "Archived Sandbox",
        description: "Old sandbox",
        driver: "sandbox",
        status: "archived",
        config: {},
        metadata: {},
      })
      .returning();
    const previous = await settings.get();
    await settings.update({ defaultEnvironmentId: archived.id });
    try {
      const [agent] = await db.select().from(agents).where(eq(agents.id, f.agentId));
      const [issue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId,
        agentId: f.agentId,
        issueId: f.issueId,
        scopeKind: "issue",
        status: "running",
        runtimeMode: "native",
        responsibleUserId: f.userId,
        contextSnapshot: {},
      }).returning();
      const localEnv = await environmentService(db).ensureLocalEnvironment(f.companyId);
      const selectionInput: HeartbeatEnvironmentSelectionInput = {
        run,
        agent,
        task: {
          issueRef: { ...issue, executionWorkspaceId: null },
          issueContext: issue,
          issueId: issue.id,
          executionProjectId: issue.projectId,
          workspaceProjectContext: { hasWorkspace: false },
          boundSourceWorkspace: null,
          hasSelectedWorkspaceSource: false,
          taskWorkspaceIntent: null,
          responsibleUserId: f.userId,
          context: {},
          freshWorkspace: null,
        },
        policy: {
          trustPreset: { kind: "standard", preset: "standard", boundary: null, sourcePresets: {} },
          requestedExecutionWorkspaceMode: "shared_workspace",
          isolatedWorkspacesEnabled: true,
          projectExecutionWorkspacePolicy: null,
          issueExecutionWorkspaceSettings: null,
        },
        config: { config: {}, sourceWorkspaceConfig: {}, issueAssigneeOverrides: null },
        services: {
          environmentsSvc: environmentService(db),
          executionWorkspacesSvc: executionWorkspaceService(db),
          instanceSettings: settings,
          findSharedWorkspaceHolder: vi.fn(async () => null),
          findExecutionWorkspaceHolder: vi.fn(async () => null),
        },
      };
      const selected = await selectHeartbeatEnvironment(db, selectionInput);
      expect(selected.selectedEnvironmentId).toBe(localEnv.id);
    } finally {
      await settings.update({ defaultEnvironmentId: previous.defaultEnvironmentId ?? null });
    }
  });

  it.each(["fresh", "saved empty", "selected"])("prepares a %s native skill selection while another run holds the company cache lock", async kind => {
    const f = await seed();
    const selected = kind === "fresh" ? null : await companySkillService(db).createLocalSkill(f.companyId, { name: "Test assignment" });
    const input = await configuration(f, selected ? { paperclipSkillSync: { desiredSkills: [selected.key] } } : {},
      kind === "saved empty" ? { skillVersions: {}, skillSelectionSnapshot: true } : {});
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const holder = holdLegacySkillLock(db, f.companyId, async () => { acquired(); await barrier; });
    await ready;
    const pending = input.prepare();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([pending, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 2000); })]);
      if (!result?.prepared) throw new Error("Native preparation did not finish while the cache was locked");
      const expected = kind === "selected" && selected ? { [selected.key]: selected.currentVersionId } : {};
      expect(result.runtimeSkillEntries.map(entry => entry.key)).toEqual(Object.keys(expected));
      const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.run.id));
      expect(saved.contextSnapshot?.skillVersions).toEqual(expected);
      expect(saved.contextSnapshot?.skillSelectionSnapshot).toBe(true);
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await holder;
      await pending;
    }
  });

  it("prepares legacy directory skills while an older server holds the company cache lock", async () => {
    const f = await seed();
    await companySkillService(db).syncBundledSkills(f.companyId);
    const input = await configuration(f, { paperclipSkillSync: { desiredSkills: [] } }, {}, "codex_local");
    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const holder = holdLegacySkillLock(db, f.companyId, async () => { acquired(); await barrier; });
    await ready;
    const pending = input.prepare();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([pending, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); })]);
      if (!result?.prepared) throw new Error("Directory preparation blocked on the retired cache lock");
      const entry = result.runtimeSkillEntries.find(skill => skill.key === "paperclipai/paperclip/paperclip");
      expect(entry?.sourceStatus).toBe("available");
      expect(entry?.source).toContain("runtime-context-assets");
      await access(path.join(entry!.source, "SKILL.md"));
      const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, input.run.id));
      expect(saved!.contextSnapshot?.skillAssetDigests).toContain(path.basename(entry!.source));
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await holder;
      await pending;
    }
  });

  it("reconnects to a live remote Runner with its admitted skills without re-downloading them or waiting on the cache", async () => {
    const f = await seed(), skills = companySkillService(db);
    const selected = await skills.createLocalSkill(f.companyId, { name: "Admitted skill", markdown: "# Admitted\nOriginal bytes.\n" });
    const config = { provider: "codex", model: "gpt-6.1-sol", homeMode: "isolated", paperclipSkillSync: { desiredSkills: [selected.key] } };
    const admitted = await configuration(f, config);
    const first = await admitted.prepare();
    if (!first.prepared) throw new Error("Admission did not finish");
    const [saved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, admitted.run.id));
    const versionId = (saved.contextSnapshot!.skillVersions as Record<string, string>)[selected.key]!;
    expect(versionId).toBeTruthy();
    // A newly deployed server starts with an empty skill cache.
    const cached = first.runtimeSkillEntries[0]!.source;
    await removeRuntimeAssetTree(cached);
    const fingerprint = (entries: typeof first.runtimeSkillEntries) => buildEffectiveRunSessionConfigMetadata({
      adapterType: "paperclip_runner", effectiveAdapterConfig: {}, agentRuntimeConfig: {}, issueOverrides: null,
      workspaceConfig: {}, environment: null, environmentEnv: null, projectEnv: null, routineEnv: null, runtimeSkills: entries,
    }).then(metadata => metadata.fingerprint);

    let release!: () => void;
    let acquired!: () => void;
    const ready = new Promise<void>(resolve => { acquired = resolve; });
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const holder = holdLegacySkillLock(db, f.companyId, async () => { acquired(); await barrier; });
    await ready;
    const adopting = await configuration(f, config, saved.contextSnapshot!, "paperclip_runner", false, "shared_workspace", null, undefined, true);
    const normal = await configuration(f, config, saved.contextSnapshot!, "paperclip_runner");
    const adoptingPending = adopting.prepare();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([adoptingPending, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 5000); })]);
      expect(result, "A live Runner reattach must not queue behind skill downloads").not.toBeNull();
      if (!result?.prepared) throw new Error("Reattach preparation did not finish");
      expect(result.runtimeSkillEntries).toEqual([expect.objectContaining({ key: selected.key, versionId, sourceStatus: "available",
        runtimeName: first.runtimeSkillEntries[0]!.runtimeName })]);
      expect(await fingerprint(result.runtimeSkillEntries)).toBe(await fingerprint(first.runtimeSkillEntries));
      expect(await access(cached).then(() => true, () => false)).toBe(false);
      expect(adopting.appendRunEvent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        payload: { skillPreparation: "reused_admitted", skills: 1 } }));
    } finally {
      if (timer) clearTimeout(timer);
      release();
      await holder;
      await adoptingPending.catch(() => undefined);
    }
    const restored = await normal.prepare();
    if (!restored.prepared) throw new Error("Normal preparation did not finish");
    expect(await readFile(path.join(restored.runtimeSkillEntries[0]!.source, "SKILL.md"), "utf8")).toContain("Original bytes.");
    expect(await fingerprint(restored.runtimeSkillEntries)).toBe(await fingerprint(first.runtimeSkillEntries));
    expect(normal.appendRunEvent).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      payload: expect.objectContaining({ skillPreparation: "reused_admitted" }) }));
  });

  it("applies project environment and issue overrides and replaces caller-supplied runtime fields", async () => {
    const f = await seed();
    const { finished, input } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    expect(input?.config).toMatchObject({ model: "issue-model", env: { SHARED_VALUE: "project", AGENT_ONLY: "agent-only", PROJECT_ONLY: "project-only" } });
    expect(input?.context.paperclipSecrets).toBeUndefined();
    expect(JSON.stringify(input?.context.paperclipWake)).not.toContain("untrusted wake instructions");
  });

  it("delivers the selected credential in an isolated home and removes it after completion", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const f = await seed(true);
    let providerHome: string | undefined;
    inspect.set(f.agentId, async input => {
      const env = input.config.env as Record<string, string>;
      providerHome = env.CODEX_HOME;
      expect(env.OPENAI_API_KEY).toBe(f.credential);
      expect(env.CODEX_API_KEY).toBe(f.credential);
      expect(JSON.parse(await readFile(path.join(providerHome, "auth.json"), "utf8"))).toEqual({ OPENAI_API_KEY: f.credential });
      await input.onMeta?.({ adapterType, command: "fixture", env, prompt: "fixture" });
    });
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    try {
      const { finished, input } = await execute(f);
      expect(finished.status, finished.error ?? undefined).toBe("succeeded");
      expect(input?.context.aiConnection).toMatchObject({ accountName: "Fixture account", provider: "openai" });
      expect(providerHome).toEqual(expect.any(String));
      await expect(access(providerHome!)).rejects.toMatchObject({ code: "ENOENT" });
      const events = await db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, finished.id));
      expect(events.some(event => event.eventType === "adapter.invoke")).toBe(true);
      expect(JSON.stringify(events)).not.toContain(f.credential);
      await provider.forceFlush();
      const runIdHash = createHash("sha256").update(finished.id).digest("hex").slice(0, 12);
      const steps = exporter.getFinishedSpans().filter(span => span.name.startsWith("heartbeat.prepare.configuration_")
        && span.attributes["paperclip.task.run.run_id"] === runIdHash);
      expect(steps.map(span => span.name).sort()).toEqual([
        "configuration_mentions", "configuration_github_identity", "configuration_secrets", "configuration_ai_runtime",
        "configuration_skills", "configuration_connector_assignments", "configuration_connector_skills",
        "configuration_connector_delivery", "configuration_connection_instructions", "configuration_agent_identity",
        "configuration_mcp_skills", "configuration_mcp_app_context",
      ].map(step => `heartbeat.prepare.${step}`).sort());
      for (const span of steps) {
        expect(span.status).toEqual({ code: 0 });
        expect(span.attributes).toEqual({ "paperclip.task.run.run_id": runIdHash });
        expect(span.events).toEqual([]);
      }
    } finally {
      trace.disable();
      await provider.shutdown();
    }
  });

  it("cleans acquired credentials and redacts diagnostics when later skill preparation fails", async () => {
    vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "http://collector.test");
    const f = await seed(true);
    skillFailures.set(f.companyId, `Invalid fixture skill configuration: ${f.credential}`);
    const capturedFailure = vi.spyOn(errorReporter, "reportServerRunFailure").mockImplementation(() => false);
    const prepare = aiRuntime.prepareManagedAiRuntime;
    let acquiredHome: string | undefined;
    vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockImplementation(async (...args) => {
      const runtime = await prepare(...args);
      acquiredHome = runtime.home;
      await access(acquiredHome!);
      return runtime;
    });
    const exporter = new InMemorySpanExporter();
    const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    expect(trace.setGlobalTracerProvider(provider)).toBe(true);
    try {
      const { finished, input } = await execute(f);
      expect(finished.status).toBe("failed");
      expect(input).toBeUndefined();
      expect(acquiredHome).toEqual(expect.any(String));
      await expect(access(acquiredHome!)).rejects.toMatchObject({ code: "ENOENT" });
      expect(finished.error).toContain("Invalid fixture skill configuration");
      await waitForPendingRunFailureReports();
      expect(capturedFailure).toHaveBeenCalled();
      expect(JSON.stringify(capturedFailure.mock.calls)).toContain("Invalid fixture skill configuration");
      expect(JSON.stringify(capturedFailure.mock.calls)).not.toContain(f.credential);
      await provider.forceFlush();
      const runIdHash = createHash("sha256").update(finished.id).digest("hex").slice(0, 12);
      const steps = exporter.getFinishedSpans().filter(span => span.name.startsWith("heartbeat.prepare.configuration_")
        && span.attributes["paperclip.task.run.run_id"] === runIdHash);
      expect(steps.find(span => span.name === "heartbeat.prepare.configuration_ai_runtime")?.status.code).toBe(0);
      expect(steps.find(span => span.name === "heartbeat.prepare.configuration_skills")?.status).toEqual({ code: 2 });
      expect(steps.some(span => span.name === "heartbeat.prepare.configuration_connector_assignments")).toBe(true);
      for (const span of steps) {
        expect(span.attributes).toEqual({ "paperclip.task.run.run_id": runIdHash });
        expect(span.events).toEqual([]);
      }
      expect(JSON.stringify(steps.map(span => ({ name: span.name, status: span.status, attributes: span.attributes, events: span.events })))).not.toContain(f.credential);
    } finally {
      trace.disable();
      await provider.shutdown();
    }
  });

  it("defers a busy account without dispatch and preserves its scheduled retry", async () => {
    const f = await seed(true);
    vi.spyOn(aiRuntime, "prepareManagedAiRuntime").mockRejectedValueOnce(new HttpError(422, "AI credentials are being updated. Retry shortly.", { code: "ai_connection_busy" }));
    const { finished, input } = await execute(f);
    expect(input).toBeUndefined();
    expect(finished).toMatchObject({ status: "cancelled", errorCode: "ai_connection_busy", resultJson: { executionRecovery: { kind: "ai_connection_wait", providerWorkStarted: false } }, contextSnapshot: { aiConnectionBusyDeferredWhileAssignee: true } });
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
    expect(runs.filter(run => run.id !== finished.id)).toEqual([expect.objectContaining({ status: "scheduled_retry", scheduledRetryReason: "ai_connection_busy" })]);
  });

  it("snapshots only selected immutable skills and omits inaccessible optional assignments", async () => {
    const f = await seed();
    const skills = companySkillService(db);
    const selected = await skills.createLocalSkill(f.companyId, { name: "Selected workflow", markdown: "# Selected\nUse the original workflow.\n" });
    const unused = await skills.createLocalSkill(f.companyId, { name: "Unused workflow" });
    const restricted = await skills.createLocalSkill(f.companyId, { name: "Restricted workflow" });
    await db.update(companySkills).set({ accessSourceId: randomUUID() }).where(eq(companySkills.id, restricted.id));
    await db.update(agents).set({ adapterConfig: { paperclipSkillSync: { desiredSkills: [restricted.key] } } }).where(eq(agents.id, f.agentId));
    await db.update(issues).set({ description: "Use [/selected](skill://" + selected.id + "?s=selected-workflow)." }).where(eq(issues.id, f.issueId));
    const { finished, input } = await execute(f);
    expect(finished.status, finished.error ?? undefined).toBe("succeeded");
    const inventory = input?.config.paperclipRuntimeSkills as Array<{ key: string; source: string; versionId: string }>;
    expect(inventory.some(entry => entry.key === unused.key || entry.key === restricted.key)).toBe(false);
    const delivered = inventory.find(entry => entry.key === selected.key)!;
    expect(delivered.versionId).toBe(selected.currentVersionId);
    expect(path.basename(delivered.source)).toMatch(/^[a-f0-9]{64}$/);
    expect(finished.contextSnapshot?.skillAssetDigests).toContain(path.basename(delivered.source));
    expect(await readFile(path.join(delivered.source, "SKILL.md"), "utf8")).toContain("Use the original workflow.");
    expect(finished.contextSnapshot).toMatchObject({ skillSelectionSnapshot: true, skillVersions: { [selected.key]: selected.currentVersionId } });
    expect(Object.keys(finished.contextSnapshot!.skillVersions as object)).not.toContain(unused.key);
    expect(Object.keys(finished.contextSnapshot!.skillVersions as object)).not.toContain(restricted.key);
  });

  it("rejects an inaccessible explicit skill reference before adapter dispatch", async () => {
    const f = await seed();
    const skill = await companySkillService(db).createLocalSkill(f.companyId, { name: "Private reference" });
    await db.update(companySkills).set({ accessSourceId: randomUUID() }).where(eq(companySkills.id, skill.id));
    await db.update(issues).set({ description: "Use [/private](skill://" + skill.id + "?s=private-reference)." }).where(eq(issues.id, f.issueId));
    const { finished, input } = await execute(f);
    expect(finished.status).toBe("failed");
    expect(finished.error).toContain("referenced skill is unavailable");
    expect(input).toBeUndefined();
  });

  it.each(["configuration", "storage"])("keeps %s skill preparation failures actionable and prepares the same version after repair", async kind => {
    const f = await seed(true);
    const skill = await companySkillService(db).createLocalSkill(f.companyId, { name: "Referenced workflow", markdown: "# Workflow\nSaved instructions.\n" });
    await db.update(issues).set({ description: `Use [workflow](skill://${skill.id}).` }).where(eq(issues.id, f.issueId));
    const publish = runtimeContext.publishSkillVersion;
    const error = Object.assign(new Error(`Fixture version installation failed: ${f.credential}`), {
      name: kind === "storage" ? "ServiceUnavailable" : "AccessDenied", $metadata: { httpStatusCode: kind === "storage" ? 503 : 403 } });
    recordS3Failure(error, "get_object");
    const failure = vi.spyOn(runtimeContext, "publishSkillVersion").mockImplementation(async (database, version) => {
      if (version.id === skill.currentVersionId) throw error;
      return publish(database, version);
    });
    const { finished, input } = await execute(f);
    failure.mockRestore();
    if (kind === "storage") {
      expect(finished).toMatchObject({ status: "failed", errorCode: "storage_unavailable" });
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, f.agentId));
      expect(runs).toContainEqual(expect.objectContaining({ status: "scheduled_retry", scheduledRetryReason: "storage_unavailable_wait" }));
    } else {
      expect(finished).toMatchObject({ status: "failed", errorCode: "configuration_incomplete", resultJson: {
        configurationIncomplete: { reason: "skill_unavailable", skillKey: skill.key,
          skillVersionId: skill.currentVersionId, detail: expect.stringContaining("Fixture version installation failed") },
      } });
      expect(finished.error).toContain("Fixture version installation failed");
    }
    expect(JSON.stringify({ error: finished.error, resultJson: finished.resultJson })).not.toContain(f.credential);
    expect(finished.contextSnapshot?.skillVersions).toMatchObject({ [skill.key]: skill.currentVersionId });
    expect(input).toBeUndefined();
    const retry = await configuration(f, { provider: "codex", homeMode: "isolated" }, finished.contextSnapshot!);
    const repaired = await retry.prepare();
    expect(repaired.prepared).toBe(true);
    if (!repaired.prepared) throw new Error("Skill repair did not finish");
    expect(repaired.runtimeSkillEntries).toContainEqual(expect.objectContaining({ key: skill.key,
      versionId: skill.currentVersionId, sourceStatus: "available" }));
  });

  it("reconciles stale contextSnapshot.projectId when an issue moves projects or becomes project-less before setup", async () => {
    vi.stubEnv("PAPERCLIP_API_URL", "http://127.0.0.1:3100");
    const f = await seed();
    const [projectB] = await db.insert(projects).values({ companyId: f.companyId, name: "Moved project" }).returning();
    const [initialIssue] = await db.select().from(issues).where(eq(issues.id, f.issueId));
    const originalProjectId = initialIssue!.projectId!;

    const [application] = await db.insert(toolApplications).values({
      companyId: f.companyId,
      applicationKey: `moved-project-app-${randomUUID().slice(0, 8)}`,
      name: "Moved project app",
      type: "mcp_http",
      status: "active",
    }).returning();
    const [connection] = await db.insert(toolConnections).values({
      companyId: f.companyId,
      applicationId: application!.id,
      name: "Moved project connection",
      uid: `test/${randomUUID()}`,
      transport: "mcp_remote",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      credentialPolicy: "shared",
      config: { url: "https://8.8.8.8/mcp" },
      agentInstructions: { enabled: true, text: "Check moved-project connection guidance." },
    }).returning();
    await db.insert(connectionGrants).values({
      companyId: f.companyId,
      connectionId: connection!.id,
      kind: "organization",
      credentialSecretRefs: [],
      status: "active",
      isDefault: true,
    });
    const [catalogEntry] = await db.insert(toolCatalogEntries).values({
      companyId: f.companyId,
      applicationId: application!.id,
      connectionId: connection!.id,
      entryKind: "tool",
      name: `read-status-${randomUUID()}`,
      toolName: "read_status",
      title: "Read status",
      description: "Read status",
      inputSchema: { type: "object", properties: {} },
      riskLevel: "read",
      isReadOnly: true,
      status: "active",
      versionHash: randomUUID(),
      schemaHash: randomUUID(),
    }).returning();
    await toolAccessService(db).finishGalleryAppConnection(f.companyId, connection!.id, {
      enabledCatalogEntryIds: [catalogEntry!.id],
      askFirstCatalogEntryIds: [],
      access: { agentIds: [f.agentId] },
    });
    assignedMcp.registerAssignedMcpGateway(db, createToolGatewayService(db));

    // Issue moved from originalProjectId (captured at enqueue) to projectB before setup.
    await db.update(issues).set({ projectId: projectB!.id }).where(eq(issues.id, f.issueId));
    const movedRun = await heartbeat.wakeup(f.agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, projectId: originalProjectId },
    });
    expect(movedRun).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finishedMoved] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, movedRun!.id));
    expect(finishedMoved?.status, finishedMoved?.error ?? undefined).toBe("succeeded");
    expect(finishedMoved?.contextSnapshot?.projectId).toBe(projectB!.id);
    expect(captured.get(movedRun!.id)?.config?.paperclipConnectionInstructions).toMatchObject({
      text: expect.stringContaining("Check moved-project connection guidance."),
    });

    // Issue cleared to project-less after a run was queued with projectB.
    await db.update(issues).set({ projectId: null, status: "todo" }).where(eq(issues.id, f.issueId));
    const clearedRun = await heartbeat.wakeup(f.agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "manual",
      payload: { issueId: f.issueId },
      contextSnapshot: { issueId: f.issueId, projectId: projectB!.id },
    });
    expect(clearedRun).not.toBeNull();
    await heartbeat.drainActiveRunExecutions();
    const [finishedCleared] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, clearedRun!.id));
    expect(finishedCleared?.status, finishedCleared?.error ?? undefined).toBe("succeeded");
    expect(finishedCleared?.contextSnapshot?.projectId).toBeUndefined();
    expect(captured.get(clearedRun!.id)?.config?.paperclipConnectionInstructions).toMatchObject({
      text: expect.stringContaining("Check moved-project connection guidance."),
    });

    // Recovery of an already-admitted run must preserve the admitted project pin
    // in Postgres and fail closed if the issue changed projects after admission.
    await db.update(issues).set({ projectId: projectB!.id }).where(eq(issues.id, f.issueId));
    const recovery = await configuration(
      f,
      { provider: "codex", homeMode: "isolated" },
      { issueId: f.issueId, projectId: projectB!.id },
      "paperclip_runner",
      false,
      "shared_workspace",
      null,
      undefined,
      true,
    );
    await db
      .update(heartbeatRuns)
      .set({ contextSnapshot: { issueId: f.issueId, projectId: originalProjectId } })
      .where(eq(heartbeatRuns.id, recovery.run.id));
    await expect(recovery.prepare()).rejects.toMatchObject({
      message: "Project context does not match issue context",
    });
    const [unchangedRecoveryRun] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, recovery.run.id));
    expect(unchangedRecoveryRun?.contextSnapshot?.projectId).toBe(originalProjectId);
  });
});

enableRunFailureReporting();
